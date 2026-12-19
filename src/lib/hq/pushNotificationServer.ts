// src/lib/hq/pushNotificationServer.ts
import type { SupabaseClient } from "@supabase/supabase-js";
import { google } from "googleapis";
import {
  mutateHqKvPayload,
  patchHqKvMapAtomic,
  readHqKvPayload,
  writeHqKvPayload,
} from "./hqKvStoreServer";
import { sendWebPushToMembers } from "./webPushServer";

export const PUSH_DEVICES_SETTING_KEY = "HQ_PUSH_DEVICES";
export const PUSH_DEVICES_STORAGE_PATH = "hq_system_config/push_devices.json";
export const HQ_ANDROID_NOTIFICATION_CHANNEL_ID = "hq_default_high";

export interface HqPushDeviceRecord {
  token: string;
  member_id: string;
  member_name: string;
  platform: "android";
  device_label: string;
  app_version?: string;
  updated_at: string;
}

interface StoredPushDevicesPayload {
  devices: HqPushDeviceRecord[];
}

interface FirebaseServiceCredentials {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

let cachedAccessToken: { token: string; expiresAtMs: number; cacheKey: string } | null =
  null;

export function resolveFirebaseCredentials(): FirebaseServiceCredentials | null {
  const rawJson = (process.env.FIREBASE_SERVICE_ACCOUNT_JSON || "").trim();
  if (rawJson) {
    try {
      const decoded = rawJson.startsWith("{")
        ? rawJson
        : Buffer.from(rawJson, "base64").toString("utf-8");
      const parsed = JSON.parse(decoded) as {
        project_id?: string;
        client_email?: string;
        private_key?: string;
      };
      const projectId = String(parsed.project_id || "").trim();
      const clientEmail = String(parsed.client_email || "").trim();
      const privateKey = String(parsed.private_key || "").replace(/\\n/g, "\n").trim();
      if (projectId && clientEmail && privateKey) {
        return { projectId, clientEmail, privateKey };
      }
    } catch {
      // fall through to individual env vars
    }
  }

  const projectId = (process.env.FIREBASE_PROJECT_ID || "").trim();
  const clientEmail = (
    process.env.FIREBASE_CLIENT_EMAIL ||
    process.env.GOOGLE_CLIENT_EMAIL ||
    ""
  ).trim();
  const privateKey = (
    process.env.FIREBASE_PRIVATE_KEY ||
    process.env.GOOGLE_PRIVATE_KEY ||
    ""
  )
    .replace(/\\n/g, "\n")
    .trim();

  if (projectId && clientEmail && privateKey) {
    return { projectId, clientEmail, privateKey };
  }
  return null;
}

async function getFcmAccessToken(creds: FirebaseServiceCredentials): Promise<string> {
  const cacheKey = `${creds.projectId}:${creds.clientEmail}`;
  const now = Date.now();
  if (
    cachedAccessToken &&
    cachedAccessToken.cacheKey === cacheKey &&
    cachedAccessToken.expiresAtMs - 120_000 > now
  ) {
    return cachedAccessToken.token;
  }

  const jwt = new google.auth.JWT({
    email: creds.clientEmail,
    key: creds.privateKey,
    scopes: ["https://www.googleapis.com/auth/firebase.messaging"],
  });
  const tokenRes = await jwt.getAccessToken();
  const accessToken =
    typeof tokenRes === "string" ? tokenRes : tokenRes?.token || "";
  if (!accessToken) {
    throw new Error("FCM OAuth2 액세스 토큰 발급에 실패했습니다.");
  }

  cachedAccessToken = {
    token: accessToken,
    expiresAtMs: now + 50 * 60 * 1000,
    cacheKey,
  };
  return accessToken;
}

function filterValidPushDevices(
  raw: { devices?: HqPushDeviceRecord[] } | null | undefined
): HqPushDeviceRecord[] {
  if (!raw || !Array.isArray(raw.devices)) return [];
  return raw.devices.filter(
    (d: HqPushDeviceRecord) =>
      Boolean(d) && typeof d.token === "string" && d.token.trim().length > 10
  );
}

export async function readPushDevicesPayload(
  supabaseAdmin: SupabaseClient
): Promise<StoredPushDevicesPayload> {
  const raw = await readHqKvPayload<{ devices?: HqPushDeviceRecord[] }>(
    supabaseAdmin,
    PUSH_DEVICES_SETTING_KEY,
    PUSH_DEVICES_STORAGE_PATH
  );
  return { devices: filterValidPushDevices(raw) };
}

export async function writePushDevicesPayload(
  supabaseAdmin: SupabaseClient,
  payload: StoredPushDevicesPayload
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    PUSH_DEVICES_SETTING_KEY,
    payload,
    PUSH_DEVICES_STORAGE_PATH
  );
}

export async function registerMemberPushDevice(
  supabaseAdmin: SupabaseClient,
  params: {
    memberId: string;
    memberName: string;
    token: string;
    deviceLabel?: string;
    appVersion?: string;
  }
): Promise<{ totalForMember: number }> {
  const cleanToken = params.token.trim();
  if (!cleanToken) return { totalForMember: 0 };

  return mutateHqKvPayload<
    { devices?: HqPushDeviceRecord[] },
    { totalForMember: number }
  >(
    supabaseAdmin,
    PUSH_DEVICES_SETTING_KEY,
    (raw) => {
      const devices = filterValidPushDevices(raw);
      const nowIso = new Date().toISOString();

      // 동일 토큰이 이전 계정으로 등록돼 있었다면 현재 로그인 계정으로 교체
      const withoutCurrent = devices.filter((d) => d.token !== cleanToken);
      withoutCurrent.unshift({
        token: cleanToken,
        member_id: params.memberId,
        member_name: params.memberName,
        platform: "android",
        device_label: (params.deviceLabel || "Android APK").slice(0, 140),
        app_version: params.appVersion || "1.0.0",
        updated_at: nowIso,
      });

      // 구성원당 최근 활성 기기 최대 5대 유지
      const perMemberCount = new Map<string, number>();
      const trimmed: HqPushDeviceRecord[] = [];
      for (const dev of withoutCurrent) {
        const cnt = perMemberCount.get(dev.member_id) || 0;
        if (cnt >= 5) continue;
        perMemberCount.set(dev.member_id, cnt + 1);
        trimmed.push(dev);
      }

      return {
        nextPayload: { devices: trimmed },
        result: { totalForMember: perMemberCount.get(params.memberId) || 1 },
      };
    },
    { legacyStoragePath: PUSH_DEVICES_STORAGE_PATH }
  );
}

export async function unregisterMemberPushDevice(
  supabaseAdmin: SupabaseClient,
  params: { memberId: string; token?: string }
): Promise<void> {
  const cleanToken = (params.token || "").trim();
  await mutateHqKvPayload<{ devices?: HqPushDeviceRecord[] }, void>(
    supabaseAdmin,
    PUSH_DEVICES_SETTING_KEY,
    (raw) => {
      const devices = filterValidPushDevices(raw);
      const next = devices.filter((d) => {
        if (cleanToken) return d.token !== cleanToken;
        return d.member_id !== params.memberId;
      });
      if (next.length === devices.length) {
        return {
          nextPayload: { devices },
          result: undefined,
          skipWrite: true,
        };
      }
      return {
        nextPayload: { devices: next },
        result: undefined,
      };
    },
    { legacyStoragePath: PUSH_DEVICES_STORAGE_PATH }
  );
}

export interface SendHqPushOptions {
  targetMemberIds: string[];
  excludeMemberId?: string;
  excludeMobileMemberIds?: Iterable<string>;
  excludeDesktopMemberIds?: Iterable<string>;
  allowSelf?: boolean;
  title: string;
  body: string;
  data?: Record<string, string>;
}

export interface SendHqPushResult {
  configured: boolean;
  targetedDevices: number;
  sentCount: number;
  prunedCount: number;
  webPushTargeted?: number;
  webPushSent?: number;
  errors: string[];
}

export async function sendHqPushToMembers(
  supabaseAdmin: SupabaseClient,
  options: SendHqPushOptions
): Promise<SendHqPushResult> {
  try {
    const creds = resolveFirebaseCredentials();

    const targetSet = new Set(
      (options.targetMemberIds || [])
        .map((id) => String(id || "").trim())
        .filter(Boolean)
    );
    if (!options.allowSelf && options.excludeMemberId) {
      targetSet.delete(String(options.excludeMemberId).trim());
    }
    if (targetSet.size === 0) {
      return {
        configured: Boolean(creds),
        targetedDevices: 0,
        sentCount: 0,
        prunedCount: 0,
        webPushTargeted: 0,
        webPushSent: 0,
        errors: [],
      };
    }

    // 구성원별 푸시 알림 수신 설정(메신저 푸시 vs 그 외 업무 푸시) 필터링
    const eventTypeStr = String(options.data?.eventType || "").toUpperCase();
    const targetTabStr = String(options.data?.targetTab || "").toUpperCase();
    const isTestPush = eventTypeStr === "TEST_PUSH";
    const isMessengerPush =
      targetTabStr === "MESSENGER" || eventTypeStr === "CHAT_MESSAGE";

    if (!isTestPush) {
      const prefsMap = await readAllMemberPushPreferences(supabaseAdmin);
      Array.from(targetSet).forEach((memberId: string) => {
        const pref = prefsMap[memberId];
        if (!pref) return;
        if (isMessengerPush && pref.messenger_push_enabled === false) {
          targetSet.delete(memberId);
        } else if (!isMessengerPush && pref.other_push_enabled === false) {
          targetSet.delete(memberId);
        }
      });

      if (targetSet.size === 0) {
        return {
          configured: Boolean(creds),
          targetedDevices: 0,
          sentCount: 0,
          prunedCount: 0,
          webPushTargeted: 0,
          webPushSent: 0,
          errors: [],
        };
      }
    }

    const stringifiedData: Record<string, string> = {};
    for (const [k, v] of Object.entries(options.data || {})) {
      if (v !== undefined && v !== null) {
        stringifiedData[k] = String(v);
      }
    }

    const notificationTag = stringifiedData.roomId
      ? `hq_chat__${stringifiedData.roomId}`
      : stringifiedData.approvalId
        ? `hq_approval__${stringifiedData.approvalId}`
        : stringifiedData.meetingId
          ? `hq_meeting__${stringifiedData.meetingId}`
          : isTestPush
            ? "hq_test_push"
            : `hq_notice__${targetTabStr || "HOME"}`;

    const webPushTag = notificationTag;

    const mobileExcludeSet = new Set(
      Array.from(options.excludeMobileMemberIds || []).map((x) =>
        String(x || "").trim()
      )
    );
    const desktopExcludeSet = new Set(
      Array.from(options.excludeDesktopMemberIds || []).map((x) =>
        String(x || "").trim()
      )
    );

    // 브라우저·모바일 웹앱(PWA) Web Push(VAPID) 병렬 발송 (PC 열람 중이어도 모바일 푸시는 차단하지 않음)
    const webPushPromise = sendWebPushToMembers(supabaseAdmin, {
      targetMemberIds: Array.from(targetSet),
      excludeMobileMemberIds: mobileExcludeSet,
      excludeDesktopMemberIds: desktopExcludeSet,
      title: options.title,
      body: options.body,
      roomId: stringifiedData.roomId,
      roomName: stringifiedData.roomName,
      targetTab: targetTabStr,
      msgId: stringifiedData.messageId,
      eventType: eventTypeStr || "CHAT_MESSAGE",
      tag: webPushTag,
    });

    if (!creds) {
      const webRes = await webPushPromise;
      return {
        configured: false,
        targetedDevices: 0,
        sentCount: 0,
        prunedCount: 0,
        webPushTargeted: webRes.targetedBrowsers,
        webPushSent: webRes.sentCount,
        errors: ["FIREBASE_SERVICE_ACCOUNT_JSON 미설정", ...webRes.errors],
      };
    }

    const store = await readPushDevicesPayload(supabaseAdmin);
    const targetDevices = store.devices.filter((d) => {
      const mId = String(d.member_id);
      return targetSet.has(mId) && !mobileExcludeSet.has(mId);
    });
    if (targetDevices.length === 0) {
      const webRes = await webPushPromise;
      return {
        configured: true,
        targetedDevices: 0,
        sentCount: 0,
        prunedCount: 0,
        webPushTargeted: webRes.targetedBrowsers,
        webPushSent: webRes.sentCount,
        errors: webRes.errors,
      };
    }

    const accessToken = await getFcmAccessToken(creds);
    const endpoint = `https://fcm.googleapis.com/v1/projects/${encodeURIComponent(
      creds.projectId
    )}/messages:send`;

    const deadTokens = new Set<string>();
    const errors: string[] = [];
    let sentCount = 0;

    const [, webRes] = await Promise.all([
      Promise.all(
        targetDevices.map(async (dev) => {
          try {
            const res = await fetch(endpoint, {
              method: "POST",
              headers: {
                Authorization: `Bearer ${accessToken}`,
                "Content-Type": "application/json",
              },
              body: JSON.stringify({
                message: {
                  token: dev.token,
                  notification: {
                    title: options.title,
                    body: options.body,
                  },
                  data: {
                    ...stringifiedData,
                    notificationTag,
                    title: options.title,
                    body: options.body,
                  },
                  android: {
                    priority: "HIGH",
                    notification: {
                      channel_id: HQ_ANDROID_NOTIFICATION_CHANNEL_ID,
                      tag: notificationTag,
                      sound: "default",
                      default_vibrate_timings: true,
                    },
                  },
                },
              }),
            });

            if (res.ok) {
              sentCount += 1;
              return;
            }

            const errText = await res.text();
            if (
              res.status === 404 ||
              errText.includes("UNREGISTERED") ||
              errText.includes("registration-token-not-registered")
            ) {
              deadTokens.add(dev.token);
            } else {
              errors.push(`HTTP ${res.status}: ${errText.slice(0, 160)}`);
            }
          } catch (err: unknown) {
            errors.push(err instanceof Error ? err.message : String(err));
          }
        })
      ),
      webPushPromise,
    ]);

    if (deadTokens.size > 0) {
      await mutateHqKvPayload<{ devices?: HqPushDeviceRecord[] }, void>(
        supabaseAdmin,
        PUSH_DEVICES_SETTING_KEY,
        (raw) => {
          const cur = filterValidPushDevices(raw);
          const remaining = cur.filter((d) => !deadTokens.has(d.token));
          if (remaining.length === cur.length) {
            return {
              nextPayload: { devices: cur },
              result: undefined,
              skipWrite: true,
            };
          }
          return {
            nextPayload: { devices: remaining },
            result: undefined,
          };
        },
        { legacyStoragePath: PUSH_DEVICES_STORAGE_PATH }
      ).catch(() => {});
    }

    return {
      configured: true,
      targetedDevices: targetDevices.length,
      sentCount,
      prunedCount: deadTokens.size,
      webPushTargeted: webRes.targetedBrowsers,
      webPushSent: webRes.sentCount,
      errors: [...errors, ...webRes.errors],
    };
  } catch (err: unknown) {
    console.warn("[HQ Push] 발송 처리 중 예외 (무시됨):", err);
    return {
      configured: Boolean(resolveFirebaseCredentials()),
      targetedDevices: 0,
      sentCount: 0,
      prunedCount: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}

export const CHAT_ACTIVE_VIEWERS_KEY = "HQ_CHAT_ACTIVE_VIEWERS";
export const CHAT_ACTIVE_VIEWERS_PATH =
  "hq_system_config/chat_active_viewers.json";
// 클라이언트 하트비트(15초)의 약 1.85배로 단축하여 비정상 네트워크 단절 시에도 잔류 억제 시간을 최소화
const ACTIVE_VIEWER_TTL_MS = 28_000;
let activeViewerTableUnsupportedUntil = 0;

export type ActiveViewerDeviceKind = "mobile" | "desktop";

export interface HqActiveChatViewerEntry {
  room_id: string;
  updated_at_ms: number;
  device_kind?: ActiveViewerDeviceKind;
}

interface StoredActiveChatViewersPayload {
  viewersByMember: Record<string, HqActiveChatViewerEntry>;
}

// 동일 서버리스 인스턴스 내 초고속 조회용 메모리 캐시 (key: `${memberId}::${deviceKind}`)
const memoryActiveViewers = new Map<string, HqActiveChatViewerEntry>();

function parseScopedViewerKey(rawKey: string): {
  memberId: string;
  deviceKind: ActiveViewerDeviceKind;
} {
  const idx = rawKey.lastIndexOf("::");
  if (idx > 0) {
    const mId = rawKey.slice(0, idx).trim();
    const kind = rawKey.slice(idx + 2).trim();
    if (kind === "desktop" || kind === "mobile") {
      return { memberId: mId, deviceKind: kind };
    }
  }
  return { memberId: rawKey.trim(), deviceKind: "mobile" };
}

export async function updateMemberActiveChatRoom(
  supabaseAdmin: SupabaseClient,
  params: {
    memberId: string;
    roomId: string | null;
    deviceKind?: ActiveViewerDeviceKind;
  }
): Promise<void> {
  const memberId = String(params.memberId || "").trim();
  if (!memberId) return;

  const deviceKind: ActiveViewerDeviceKind =
    params.deviceKind === "desktop" ? "desktop" : "mobile";
  const scopedKey = `${memberId}::${deviceKind}`;
  const cleanRoomId = params.roomId ? String(params.roomId).trim() : "";
  const now = Date.now();

  if (cleanRoomId) {
    memoryActiveViewers.set(scopedKey, {
      room_id: cleanRoomId,
      updated_at_ms: now,
      device_kind: deviceKind,
    });
  } else {
    memoryActiveViewers.delete(scopedKey);
    if (deviceKind === "mobile") {
      memoryActiveViewers.delete(memberId);
    }
  }

  // 모바일 활성 상태는 1순위 UNLOGGED 정규화 테이블 RPC 에 기록 (PC 포커스가 모바일 푸시를 가로막지 않도록 분리)
  if (deviceKind === "mobile" && now >= activeViewerTableUnsupportedUntil) {
    const { error: rpcErr } = await supabaseAdmin.rpc(
      "hq_upsert_active_chat_viewer",
      {
        p_member_id: memberId,
        p_room_id: cleanRoomId || null,
        p_ttl_seconds: Math.ceil(ACTIVE_VIEWER_TTL_MS / 1000),
      }
    );
    if (!rpcErr) {
      return;
    }
    activeViewerTableUnsupportedUntil = now + 60_000;
  }

  // KV 맵(PC 활성 상태 + SQL 패치 미적용 환경의 모바일 활성 상태) 원자적 부분 갱신
  const deleteKeys = cleanRoomId
    ? []
    : deviceKind === "mobile"
      ? [scopedKey, memberId]
      : [scopedKey];

  await patchHqKvMapAtomic(supabaseAdmin, {
    settingKey: CHAT_ACTIVE_VIEWERS_KEY,
    subKey: "viewersByMember",
    setEntries: cleanRoomId
      ? {
          [scopedKey]: {
            room_id: cleanRoomId,
            updated_at_ms: now,
            device_kind: deviceKind,
          },
        }
      : {},
    deleteKeys,
    legacyStoragePath: CHAT_ACTIVE_VIEWERS_PATH,
  }).catch(() => {});
}

export async function getActiveViewerInfoForRoom(
  supabaseAdmin: SupabaseClient,
  roomId: string
): Promise<{
  mobileActiveIds: Set<string>;
  desktopActiveIds: Set<string>;
}> {
  const targetRoom = String(roomId || "").trim();
  const mobileActiveIds = new Set<string>();
  const desktopActiveIds = new Set<string>();
  if (!targetRoom) return { mobileActiveIds, desktopActiveIds };

  const now = Date.now();
  memoryActiveViewers.forEach(
    (entry: HqActiveChatViewerEntry, rawKey: string) => {
      if (
        entry.room_id === targetRoom &&
        now - entry.updated_at_ms <= ACTIVE_VIEWER_TTL_MS
      ) {
        const parsed = parseScopedViewerKey(rawKey);
        if (!parsed.memberId) return;
        const kind = entry.device_kind || parsed.deviceKind;
        if (kind === "desktop") desktopActiveIds.add(parsed.memberId);
        else mobileActiveIds.add(parsed.memberId);
      }
    }
  );

  const tasks: Promise<void>[] = [];

  if (now >= activeViewerTableUnsupportedUntil) {
    tasks.push(
      (async () => {
        const minIso = new Date(now - ACTIVE_VIEWER_TTL_MS).toISOString();
        const { data, error } = await supabaseAdmin
          .from("hq_active_chat_viewer")
          .select("member_id")
          .eq("room_id", targetRoom)
          .gte("updated_at", minIso);

        if (!error) {
          for (const row of data || []) {
            const mId = String((row as any).member_id || "").trim();
            if (mId) mobileActiveIds.add(mId);
          }
        } else {
          activeViewerTableUnsupportedUntil = now + 60_000;
        }
      })()
    );
  }

  tasks.push(
    (async () => {
      try {
        const raw = await readHqKvPayload<
          Partial<StoredActiveChatViewersPayload>
        >(supabaseAdmin, CHAT_ACTIVE_VIEWERS_KEY, CHAT_ACTIVE_VIEWERS_PATH);
        const map = raw?.viewersByMember;
        if (map && typeof map === "object") {
          for (const [rawKey, entry] of Object.entries(map)) {
            if (
              entry &&
              entry.room_id === targetRoom &&
              typeof entry.updated_at_ms === "number" &&
              now - entry.updated_at_ms <= ACTIVE_VIEWER_TTL_MS
            ) {
              const parsed = parseScopedViewerKey(rawKey);
              if (!parsed.memberId) continue;
              const kind = entry.device_kind || parsed.deviceKind;
              if (kind === "desktop") desktopActiveIds.add(parsed.memberId);
              else mobileActiveIds.add(parsed.memberId);
            }
          }
        }
      } catch {
        // ignore KV read failure
      }
    })()
  );

  await Promise.all(tasks);
  return { mobileActiveIds, desktopActiveIds };
}

export async function getActiveViewerMemberIdsForRoom(
  supabaseAdmin: SupabaseClient,
  roomId: string
): Promise<Set<string>> {
  const { mobileActiveIds } = await getActiveViewerInfoForRoom(
    supabaseAdmin,
    roomId
  );
  return mobileActiveIds;
}

export const PUSH_PREFS_SETTING_KEY = "HQ_PUSH_PREFERENCES";
export const PUSH_PREFS_STORAGE_PATH = "hq_system_config/push_preferences.json";

export interface HqMemberPushPreference {
  messenger_push_enabled: boolean;
  other_push_enabled: boolean;
  updated_at: string;
}

interface StoredPushPreferencesPayload {
  prefsByMember: Record<string, HqMemberPushPreference>;
}

export async function readAllMemberPushPreferences(
  supabaseAdmin: SupabaseClient
): Promise<Record<string, HqMemberPushPreference>> {
  try {
    const raw = await readHqKvPayload<Partial<StoredPushPreferencesPayload>>(
      supabaseAdmin,
      PUSH_PREFS_SETTING_KEY,
      PUSH_PREFS_STORAGE_PATH
    );
    if (raw && raw.prefsByMember && typeof raw.prefsByMember === "object") {
      return raw.prefsByMember;
    }
  } catch {
    // ignore read error -> default all enabled
  }
  return {};
}

export async function getMemberPushPreference(
  supabaseAdmin: SupabaseClient,
  memberId: string
): Promise<HqMemberPushPreference> {
  const map = await readAllMemberPushPreferences(supabaseAdmin);
  const found = map[String(memberId || "").trim()];
  return {
    messenger_push_enabled: found?.messenger_push_enabled !== false,
    other_push_enabled: found?.other_push_enabled !== false,
    updated_at: found?.updated_at || "",
  };
}

export async function updateMemberPushPreference(
  supabaseAdmin: SupabaseClient,
  params: {
    memberId: string;
    messengerPushEnabled?: boolean;
    otherPushEnabled?: boolean;
  }
): Promise<HqMemberPushPreference> {
  const key = String(params.memberId || "").trim();
  return mutateHqKvPayload<
    Partial<StoredPushPreferencesPayload>,
    HqMemberPushPreference
  >(
    supabaseAdmin,
    PUSH_PREFS_SETTING_KEY,
    (raw) => {
      const map =
        raw?.prefsByMember && typeof raw.prefsByMember === "object"
          ? { ...raw.prefsByMember }
          : {};
      const prev = map[key];
      const nextPref: HqMemberPushPreference = {
        messenger_push_enabled:
          typeof params.messengerPushEnabled === "boolean"
            ? params.messengerPushEnabled
            : prev?.messenger_push_enabled !== false,
        other_push_enabled:
          typeof params.otherPushEnabled === "boolean"
            ? params.otherPushEnabled
            : prev?.other_push_enabled !== false,
        updated_at: new Date().toISOString(),
      };
      map[key] = nextPref;
      return {
        nextPayload: { prefsByMember: map },
        result: nextPref,
      };
    },
    { legacyStoragePath: PUSH_PREFS_STORAGE_PATH }
  );
}
