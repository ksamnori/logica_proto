// src/lib/hq/webPushServer.ts
// 데스크톱·브라우저 Web Push (W3C Push API + VAPID) 서버 유틸리티
import type { SupabaseClient } from "@supabase/supabase-js";
import * as webpush from "web-push";
import { mutateHqKvPayload, readHqKvPayload } from "./hqKvStoreServer";

const VAPID_SETTING_KEY = "HQ_WEB_PUSH_VAPID_KEYS";
const VAPID_STORAGE_PATH = "hq_system_config/web_push_vapid.json";

const WEB_PUSH_SUBS_KEY = "HQ_WEB_PUSH_SUBSCRIPTIONS";
const WEB_PUSH_SUBS_PATH = "hq_system_config/web_push_subscriptions.json";

export interface WebPushVapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
}

export interface WebPushSubscriptionRecord {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  member_id: string;
  member_name: string;
  portal: "hq" | "academy";
  device_label: string;
  updated_at: string;
}

interface StoredWebPushSubsPayload {
  subscriptions: WebPushSubscriptionRecord[];
}

let cachedVapidKeys: WebPushVapidKeys | null = null;

/**
 * VAPID 키 해석:
 * 1) 환경변수(WEB_PUSH_VAPID_PUBLIC_KEY / WEB_PUSH_VAPID_PRIVATE_KEY)가 있으면 최우선 사용
 * 2) 없으면 Supabase KV(HQ_WEB_PUSH_VAPID_KEYS)에서 로드, 최초 1회 자동 생성·저장 (제로 설정 지원)
 */
export async function getOrCreateWebPushVapidKeys(
  supabaseAdmin: SupabaseClient
): Promise<WebPushVapidKeys> {
  const envPublic = (
    process.env.WEB_PUSH_VAPID_PUBLIC_KEY ||
    process.env.NEXT_PUBLIC_WEB_PUSH_VAPID_PUBLIC_KEY ||
    ""
  ).trim();
  const envPrivate = (process.env.WEB_PUSH_VAPID_PRIVATE_KEY || "").trim();
  const subject = (
    process.env.WEB_PUSH_VAPID_SUBJECT || "mailto:admin@1000math.com"
  ).trim();

  if (envPublic && envPrivate) {
    return { publicKey: envPublic, privateKey: envPrivate, subject };
  }

  if (cachedVapidKeys) {
    return cachedVapidKeys;
  }

  const resolved = await mutateHqKvPayload<
    Partial<WebPushVapidKeys>,
    WebPushVapidKeys
  >(
    supabaseAdmin,
    VAPID_SETTING_KEY,
    (stored) => {
      if (stored?.publicKey && stored?.privateKey) {
        const existing: WebPushVapidKeys = {
          publicKey: String(stored.publicKey).trim(),
          privateKey: String(stored.privateKey).trim(),
          subject: String(stored.subject || subject).trim(),
        };
        return {
          nextPayload: existing,
          result: existing,
          skipWrite: true,
        };
      }
      const generated = webpush.generateVAPIDKeys();
      const created: WebPushVapidKeys = {
        publicKey: generated.publicKey,
        privateKey: generated.privateKey,
        subject,
      };
      return {
        nextPayload: created,
        result: created,
      };
    },
    { legacyStoragePath: VAPID_STORAGE_PATH }
  );

  cachedVapidKeys = resolved;
  return resolved;
}

function filterValidWebPushSubs(
  raw: StoredWebPushSubsPayload | null | undefined
): WebPushSubscriptionRecord[] {
  if (!raw || !Array.isArray(raw.subscriptions)) return [];
  return raw.subscriptions.filter(
    (s) =>
      Boolean(s) &&
      typeof s.endpoint === "string" &&
      s.endpoint.startsWith("https://") &&
      Boolean(s.keys?.p256dh) &&
      Boolean(s.keys?.auth)
  );
}

export async function readWebPushSubscriptions(
  supabaseAdmin: SupabaseClient
): Promise<WebPushSubscriptionRecord[]> {
  const raw = await readHqKvPayload<StoredWebPushSubsPayload>(
    supabaseAdmin,
    WEB_PUSH_SUBS_KEY,
    WEB_PUSH_SUBS_PATH
  );
  return filterValidWebPushSubs(raw);
}

export async function registerWebPushSubscription(
  supabaseAdmin: SupabaseClient,
  params: {
    memberId: string;
    memberName: string;
    portal: "hq" | "academy";
    endpoint: string;
    keys: { p256dh: string; auth: string };
    deviceLabel?: string;
  }
): Promise<{ totalForMember: number }> {
  const cleanEndpoint = params.endpoint.trim();
  if (!cleanEndpoint || !params.keys?.p256dh || !params.keys?.auth) {
    return { totalForMember: 0 };
  }

  return mutateHqKvPayload<StoredWebPushSubsPayload, { totalForMember: number }>(
    supabaseAdmin,
    WEB_PUSH_SUBS_KEY,
    (raw) => {
      const existing = filterValidWebPushSubs(raw);
      const withoutSame = existing.filter((s) => s.endpoint !== cleanEndpoint);
      withoutSame.unshift({
        endpoint: cleanEndpoint,
        keys: {
          p256dh: params.keys.p256dh.trim(),
          auth: params.keys.auth.trim(),
        },
        member_id: params.memberId,
        member_name: params.memberName,
        portal: params.portal,
        device_label: (params.deviceLabel || "Desktop Web").slice(0, 140),
        updated_at: new Date().toISOString(),
      });

      // 구성원당 최근 활성 데스크톱 브라우저 최대 6대 유지
      const perMember = new Map<string, number>();
      const trimmed: WebPushSubscriptionRecord[] = [];
      for (const sub of withoutSame) {
        const cnt = perMember.get(sub.member_id) || 0;
        if (cnt >= 6) continue;
        perMember.set(sub.member_id, cnt + 1);
        trimmed.push(sub);
      }

      return {
        nextPayload: { subscriptions: trimmed },
        result: { totalForMember: perMember.get(params.memberId) || 1 },
      };
    },
    { legacyStoragePath: WEB_PUSH_SUBS_PATH }
  );
}

export async function unregisterWebPushSubscription(
  supabaseAdmin: SupabaseClient,
  params: { memberId: string; endpoint?: string }
): Promise<void> {
  const cleanEndpoint = (params.endpoint || "").trim();
  await mutateHqKvPayload<StoredWebPushSubsPayload, void>(
    supabaseAdmin,
    WEB_PUSH_SUBS_KEY,
    (raw) => {
      const existing = filterValidWebPushSubs(raw);
      const next = existing.filter((s) => {
        if (cleanEndpoint) return s.endpoint !== cleanEndpoint;
        return s.member_id !== params.memberId;
      });
      if (next.length === existing.length) {
        return {
          nextPayload: { subscriptions: existing },
          result: undefined,
          skipWrite: true,
        };
      }
      return {
        nextPayload: { subscriptions: next },
        result: undefined,
      };
    },
    { legacyStoragePath: WEB_PUSH_SUBS_PATH }
  );
}

export interface SendWebPushResult {
  targetedBrowsers: number;
  sentCount: number;
  prunedCount: number;
  errors: string[];
}

export async function sendWebPushToMembers(
  supabaseAdmin: SupabaseClient,
  params: {
    targetMemberIds: string[];
    excludeMobileMemberIds?: Iterable<string>;
    excludeDesktopMemberIds?: Iterable<string>;
    title: string;
    body: string;
    roomId?: string;
    roomName?: string;
    targetTab?: string;
    msgId?: string;
    eventType?: string;
    tag?: string;
  }
): Promise<SendWebPushResult> {
  try {
    const targetSet = new Set(
      (params.targetMemberIds || [])
        .map((id) => String(id || "").trim())
        .filter(Boolean)
    );
    if (targetSet.size === 0) {
      return { targetedBrowsers: 0, sentCount: 0, prunedCount: 0, errors: [] };
    }

    const mobileExcludeSet = new Set(
      Array.from(params.excludeMobileMemberIds || []).map((x) =>
        String(x || "").trim()
      )
    );
    const desktopExcludeSet = new Set(
      Array.from(params.excludeDesktopMemberIds || []).map((x) =>
        String(x || "").trim()
      )
    );

    const [vapid, allSubs] = await Promise.all([
      getOrCreateWebPushVapidKeys(supabaseAdmin),
      readWebPushSubscriptions(supabaseAdmin),
    ]);

    const targets = allSubs.filter((s) => {
      const mId = String(s.member_id);
      if (!targetSet.has(mId)) return false;
      const isMobileSub = /Android|iOS|iPhone|iPad|iPod|Mobile/i.test(
        String(s.device_label || "")
      );
      if (isMobileSub && mobileExcludeSet.has(mId)) return false;
      if (!isMobileSub && desktopExcludeSet.has(mId)) return false;
      return true;
    });
    if (targets.length === 0) {
      return { targetedBrowsers: 0, sentCount: 0, prunedCount: 0, errors: [] };
    }

    webpush.setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);

    const deadEndpoints = new Set<string>();
    const errors: string[] = [];
    let sentCount = 0;

    await Promise.all(
      targets.map(async (sub) => {
        const isMobileSub = /Android|iOS|iPhone|iPad|iPod|Mobile/i.test(
          String(sub.device_label || "")
        );
        const tabUpper = String(params.targetTab || "").toUpperCase();

        let url: string;
        if (sub.portal === "academy") {
          url = params.roomId
            ? `/messenger?room=${encodeURIComponent(params.roomId)}`
            : "/messenger";
        } else if (isMobileSub) {
          const qp = new URLSearchParams();
          if (params.roomId || tabUpper === "MESSENGER" || !tabUpper) {
            qp.set("tab", "MESSENGER");
            if (params.roomId) qp.set("roomId", params.roomId);
            if (params.roomName) qp.set("roomName", params.roomName);
          } else if (tabUpper === "APPROVALS") {
            qp.set("tab", "APPROVALS");
          } else if (tabUpper === "MEETINGS" || tabUpper === "CALENDAR") {
            qp.set("tab", "CALENDAR");
            if (tabUpper === "MEETINGS") qp.set("subView", "MEETINGS");
          } else if (tabUpper === "LEAVE_EXPENSE") {
            qp.set("tab", "LEAVE_EXPENSE");
          }
          const qs = qp.toString();
          url = qs ? `/hq/m?${qs}` : "/hq/m";
        } else {
          url = params.roomId
            ? `/hq/messenger?roomId=${encodeURIComponent(params.roomId)}`
            : tabUpper === "APPROVALS"
              ? "/hq/approvals"
              : tabUpper === "MEETINGS"
                ? "/hq/meetings"
                : "/hq/messenger";
        }

        const icon =
          sub.portal === "academy"
            ? "/favicon.png"
            : "/icon-teamflow-192-v2.png?v=2026120703";
        const badge =
          sub.portal === "academy"
            ? "/favicon.png"
            : "/badge-teamflow-mono-v1.png?v=2026120704";

        // 대화방별로 독립 태그(hq_chat__<roomId>)를 부여해 타 대화방 알림 덮어쓰기 및 OS 동일 태그 알림 쿨다운(무음) 현상 방지
        const deterministicTag = params.roomId
          ? `hq_chat__${params.roomId}`
          : params.tag ||
            (isMobileSub ? "teamflow-mobile-push" : "teamflow-web-push");

        const payload = JSON.stringify({
          title: params.title,
          body: params.body,
          portal: sub.portal,
          icon,
          badge,
          tag: deterministicTag,
          url,
          targetTab: tabUpper,
          roomId: params.roomId || "",
          roomName: params.roomName || "",
          msgId: params.msgId || "",
          eventType: params.eventType || "CHAT_MESSAGE",
        });

        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: sub.keys,
            },
            payload,
            {
              TTL: 60 * 60 * 12,
              urgency: "high",
            }
          );
          sentCount += 1;
        } catch (err: any) {
          const status = Number(err?.statusCode || 0);
          if (status === 404 || status === 410 || status === 403) {
            deadEndpoints.add(sub.endpoint);
          } else {
            errors.push(
              err instanceof Error ? err.message : String(err || "web-push error")
            );
          }
        }
      })
    );

    if (deadEndpoints.size > 0) {
      await mutateHqKvPayload<StoredWebPushSubsPayload, void>(
        supabaseAdmin,
        WEB_PUSH_SUBS_KEY,
        (raw) => {
          const cur = filterValidWebPushSubs(raw);
          const cleaned = cur.filter((s) => !deadEndpoints.has(s.endpoint));
          if (cleaned.length === cur.length) {
            return {
              nextPayload: { subscriptions: cur },
              result: undefined,
              skipWrite: true,
            };
          }
          return {
            nextPayload: { subscriptions: cleaned },
            result: undefined,
          };
        },
        { legacyStoragePath: WEB_PUSH_SUBS_PATH }
      ).catch(() => {});
    }

    return {
      targetedBrowsers: targets.length,
      sentCount,
      prunedCount: deadEndpoints.size,
      errors,
    };
  } catch (err: unknown) {
    return {
      targetedBrowsers: 0,
      sentCount: 0,
      prunedCount: 0,
      errors: [err instanceof Error ? err.message : String(err)],
    };
  }
}
