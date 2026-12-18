// src/app/api/hq/messenger/route.ts
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  mutateHqKvPayload,
  patchHqKvMapAtomic,
  readHqKvPayload,
  writeHqKvPayload,
} from "@/lib/hq/hqKvStoreServer";
import {
  getActiveViewerMemberIdsForRoom,
  sendHqPushToMembers,
} from "@/lib/hq/pushNotificationServer";
import {
  EMPTY_USER_ROOM_PREFS,
  type HqChatImportantItem,
  type HqChatNoticeHistoryItem,
  type HqChatUserRoomPrefs,
} from "@/lib/hq/messengerHubTypes";
import { FALLBACK_HQ_TENANT_ID } from "@/lib/hq/constants";
import { isHqTenantName } from "@/lib/hq/messengerOrgFilter";
import {
  apiFail,
  extractBearerOrCookieToken,
  getSupabaseAdmin,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import {
  bindHqRequestTenantContext,
  normalizeTenantRow,
  PRIMARY_COMPANY_GROUP_ID,
  type RawTenantRow,
} from "@/lib/hq/tenantScopeServer";
import {
  isBlockedStaffStatus,
  STAFF_SESSION_COOKIE,
  verifyStaffSessionToken,
} from "@/lib/staffSessionServer";

function computeServerSafeReadIso(
  referenceTimestamps?: Array<string | null | undefined>
): string {
  let maxMs = Date.now();
  if (referenceTimestamps) {
    for (const ts of referenceTimestamps) {
      if (!ts) continue;
      const t = new Date(ts).getTime();
      if (Number.isFinite(t) && t >= maxMs) {
        maxMs = t + 1;
      }
    }
  }
  return new Date(maxMs).toISOString();
}

interface MessengerCaller {
  userId: string;
  name: string;
  companyGroupId: string;
  isHq: boolean;
  isAdmin: boolean;
  canPromoteTeamHub: boolean;
}

/**
 * 본부(HQ / EXTERNAL_HQ) 임직원 및 직영 지점 구성원 공용 메신저 인증.
 * - 모든 채팅 메타(고정공지·중요표시·팀허브·유저정렬)는 소속 법인 그룹(companyGroupId) 단위로 완벽 격리됩니다.
 */
async function requireMessengerCaller(
  req: NextRequest
): Promise<MessengerCaller | NextResponse> {
  const hqRes = await requireHqCaller(req);
  if (!(hqRes instanceof NextResponse)) {
    // 채팅 메타는 법인 그룹(본사+직영분원 통합, 외부기업 독립) 키 공간을 사용
    bindHqRequestTenantContext({
      workspaceTenantId: hqRes.companyGroupId,
      companyGroupId: hqRes.companyGroupId,
      isExternalHq: hqRes.isExternalHq,
    });
    const isAdmin = hqRes.isHqAdmin || hqRes.isDevSuperAdmin;
    return {
      userId: hqRes.userId,
      name: hqRes.name,
      companyGroupId: hqRes.companyGroupId,
      isHq: true,
      isAdmin,
      canPromoteTeamHub: hqRes.rankLevel >= 4 || isAdmin,
    };
  }

  const supabaseAdmin = getSupabaseAdmin();
  let resolvedUserId = "";

  if (hqRes.status === 403) {
    const token = extractBearerOrCookieToken(req);
    if (token) {
      const {
        data: { user },
        error: userErr,
      } = await supabaseAdmin.auth.getUser(token);
      if (!userErr && user?.id) {
        resolvedUserId = user.id;
      }
    }
  }

  // 클라이언트 Supabase JWT가 만료된 경우 서명된 httpOnly 교직원 세션 쿠키(STAFF_SESSION_COOKIE)로 안전 폴백
  if (!resolvedUserId) {
    const staffCookie = req.cookies.get(STAFF_SESSION_COOKIE)?.value;
    if (staffCookie) {
      const verified = await verifyStaffSessionToken(staffCookie);
      if (verified?.userId) {
        resolvedUserId = verified.userId;
      }
    }
  }

  if (!resolvedUserId) return hqRes;

  const [instRes, tenantRes] = await Promise.all([
    supabaseAdmin
      .from("instructor")
      .select("instructor_id, name, role, position, tenant_id, status, deleted_at")
      .eq("instructor_id", resolvedUserId)
      .maybeSingle(),
    supabaseAdmin.from("academy_tenant").select("*"),
  ]);

  const inst = instRes.data;
  if (!inst) return hqRes;
  if (isBlockedStaffStatus(inst.status, (inst as any).deleted_at)) return hqRes;

  const tenantMap = new Map<string, ReturnType<typeof normalizeTenantRow>>();
  ((tenantRes.data || []) as RawTenantRow[]).forEach((t) => {
    const info = normalizeTenantRow(t);
    tenantMap.set(info.tenantId, info);
  });

  const myTid = inst.tenant_id ? String(inst.tenant_id) : "";
  const myTenantInfo = myTid ? tenantMap.get(myTid) : undefined;
  // HQ / EXTERNAL_HQ 소속인데 requireHqCaller에서 403(IP 제한 등)이 났다면 그대로 차단 유지 (401 쿠키 폴백은 허용)
  if (myTenantInfo?.isAnyHqWorkspace && hqRes.status === 403) return hqRes;

  const companyGroupId =
    myTenantInfo?.companyGroupId || PRIMARY_COMPANY_GROUP_ID;
  const isHqMember = Boolean(myTenantInfo?.isAnyHqWorkspace);
  const roleUpper = String(inst.role || "").toUpperCase();
  const posStr = String(inst.position || "");
  const isAdmin =
    roleUpper === "SUPER_ADMIN" ||
    posStr.includes("최고관리자") ||
    posStr.includes("대표");

  bindHqRequestTenantContext({
    workspaceTenantId: companyGroupId,
    companyGroupId,
    isExternalHq: companyGroupId !== PRIMARY_COMPANY_GROUP_ID,
  });

  return {
    userId: resolvedUserId,
    name: String(inst.name || "선생님"),
    companyGroupId,
    isHq: isHqMember,
    isAdmin,
    canPromoteTeamHub: isAdmin,
  };
}

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CHAT_PINS_SETTING_KEY = "HQ_CHAT_ROOM_PINS";
const CHAT_PINS_STORAGE_PATH = "hq_system_config/chat_room_pins.json";

const CHAT_HUB_META_SETTING_KEY = "HQ_CHAT_ROOM_HUB_META";
const CHAT_HUB_META_STORAGE_PATH = "hq_system_config/chat_room_hub_meta.json";

const CHAT_USER_PREFS_SETTING_KEY = "HQ_CHAT_USER_ROOM_PREFS";
const CHAT_USER_PREFS_STORAGE_PATH = "hq_system_config/chat_user_room_prefs.json";

interface StoredChatPinsPayload {
  pinsByRoom: Record<string, string>;
}

interface StoredChatHubMetaPayload {
  teamHubIds: string[];
  noticeHistoryByRoom: Record<string, HqChatNoticeHistoryItem[]>;
  importantByRoom: Record<string, HqChatImportantItem[]>;
}

type StoredUserPrefsMap = Record<string, HqChatUserRoomPrefs>;

async function readPinsPayload(
  supabaseAdmin: SupabaseClient
): Promise<StoredChatPinsPayload> {
  const raw = await readHqKvPayload<{ pinsByRoom?: Record<string, string> }>(
    supabaseAdmin,
    CHAT_PINS_SETTING_KEY,
    CHAT_PINS_STORAGE_PATH
  );
  if (!raw || !raw.pinsByRoom || typeof raw.pinsByRoom !== "object") {
    return { pinsByRoom: {} };
  }
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw.pinsByRoom)) {
    if (k && typeof v === "string" && v.trim()) {
      clean[k] = v.trim();
    }
  }
  return { pinsByRoom: clean };
}

async function readHubMetaPayload(
  supabaseAdmin: SupabaseClient
): Promise<StoredChatHubMetaPayload> {
  const raw = await readHqKvPayload<Partial<StoredChatHubMetaPayload>>(
    supabaseAdmin,
    CHAT_HUB_META_SETTING_KEY,
    CHAT_HUB_META_STORAGE_PATH
  );
  return {
    teamHubIds: Array.isArray(raw?.teamHubIds)
      ? Array.from(new Set(raw!.teamHubIds.map(String).filter(Boolean)))
      : [],
    noticeHistoryByRoom:
      raw?.noticeHistoryByRoom && typeof raw.noticeHistoryByRoom === "object"
        ? raw.noticeHistoryByRoom
        : {},
    importantByRoom:
      raw?.importantByRoom && typeof raw.importantByRoom === "object"
        ? raw.importantByRoom
        : {},
  };
}

async function writeHubMetaPayload(
  supabaseAdmin: SupabaseClient,
  payload: StoredChatHubMetaPayload
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    CHAT_HUB_META_SETTING_KEY,
    payload,
    CHAT_HUB_META_STORAGE_PATH
  );
}

async function readAllUserPrefs(
  supabaseAdmin: SupabaseClient
): Promise<StoredUserPrefsMap> {
  const raw = await readHqKvPayload<StoredUserPrefsMap>(
    supabaseAdmin,
    CHAT_USER_PREFS_SETTING_KEY,
    CHAT_USER_PREFS_STORAGE_PATH
  );
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  return raw;
}

function normalizeUserPrefs(
  raw?: Partial<HqChatUserRoomPrefs> | null
): HqChatUserRoomPrefs {
  if (!raw || typeof raw !== "object") return { ...EMPTY_USER_ROOM_PREFS };
  const uniq = (arr: unknown) =>
    Array.isArray(arr)
      ? Array.from(new Set(arr.map((x) => String(x || "").trim()).filter(Boolean)))
      : [];
  return {
    pinnedRoomIds: uniq(raw.pinnedRoomIds),
    teamHubOrder: uniq(raw.teamHubOrder),
    pinnedOrder: uniq(raw.pinnedOrder),
    normalOrder: uniq(raw.normalOrder),
  };
}

function extractSystemImagesStoragePath(rawContent: string): string | null {
  if (!rawContent) return null;
  const lines = String(rawContent).split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    const isImg = trimmed.startsWith("[IMAGE]");
    const isFile = trimmed.startsWith("[FILE]");
    if (!isImg && !isFile) continue;
    const rawUrl = trimmed.slice(isImg ? 7 : 6).split("#")[0].trim();
    if (!rawUrl) continue;
    const marker = "/storage/v1/object/public/system_images/";
    const idx = rawUrl.indexOf(marker);
    if (idx >= 0) {
      const rel = rawUrl.slice(idx + marker.length).split("?")[0];
      try {
        return decodeURIComponent(rel);
      } catch {
        return rel;
      }
    }
  }
  return null;
}

async function isMemberOrAdmin(
  supabaseAdmin: SupabaseClient,
  roomId: string,
  userId: string,
  isAdmin: boolean
): Promise<boolean> {
  if (isAdmin) return true;
  const { data } = await supabaseAdmin
    .from("internal_chat_member")
    .select("instructor_id")
    .eq("room_id", roomId)
    .eq("instructor_id", userId)
    .maybeSingle();
  return Boolean(data);
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requireMessengerCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const [pinStore, hubMeta, allPrefs, myMemberRows] = await Promise.all([
      readPinsPayload(supabaseAdmin),
      readHubMetaPayload(supabaseAdmin),
      readAllUserPrefs(supabaseAdmin),
      caller.isHq
        ? Promise.resolve(null)
        : supabaseAdmin
            .from("internal_chat_member")
            .select("room_id")
            .eq("instructor_id", caller.userId)
            .eq("is_active", true),
    ]);

    const allowedRoomSet =
      !caller.isHq && myMemberRows?.data
        ? new Set(myMemberRows.data.map((r: any) => String(r.room_id)))
        : null;

    const filterByAllowed = <T,>(rec: Record<string, T>): Record<string, T> => {
      if (!allowedRoomSet) return rec;
      const out: Record<string, T> = {};
      for (const [k, v] of Object.entries(rec)) {
        if (allowedRoomSet.has(k)) out[k] = v;
      }
      return out;
    };

    const scopedPinsByRoom = filterByAllowed(pinStore.pinsByRoom);
    const scopedTeamHubIds = allowedRoomSet
      ? hubMeta.teamHubIds.filter((id) => allowedRoomSet.has(String(id)))
      : hubMeta.teamHubIds;
    const scopedImportantByRoom = filterByAllowed(hubMeta.importantByRoom);

    // 기존 pinsByRoom 에만 남아 있던 공지를 히스토리로 자동 백필(읽기 시)
    const noticeHistoryByRoom: Record<string, HqChatNoticeHistoryItem[]> = {
      ...filterByAllowed(hubMeta.noticeHistoryByRoom),
    };
    for (const [rId, text] of Object.entries(scopedPinsByRoom)) {
      if (
        text &&
        (!noticeHistoryByRoom[rId] || noticeHistoryByRoom[rId].length === 0)
      ) {
        noticeHistoryByRoom[rId] = [
          {
            id: `legacy-${rId}`,
            text,
            author_id: "",
            author_name: "기존 공지",
            created_at: "",
          },
        ];
      }
    }

    return NextResponse.json({
      success: true,
      data: {
        pinsByRoom: scopedPinsByRoom,
        teamHubIds: scopedTeamHubIds,
        noticeHistoryByRoom,
        importantByRoom: scopedImportantByRoom,
        userPrefs: normalizeUserPrefs(allPrefs[caller.userId]),
        canPromoteTeamHub: caller.canPromoteTeamHub,
      },
    });
  } catch (e: unknown) {
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireMessengerCaller(req);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json();
    const action = String(body?.action || "").toUpperCase();
    const supabaseAdmin = getSupabaseAdmin();
    const isAdmin = caller.isAdmin;
    const canPromoteTeamHub = caller.canPromoteTeamHub;

    // -------------------------------------------------------------------------
    // 1. 대화방 공지 등록/변경/해제 (일반 방 · 팀 허브 공통 — 이전 공지 히스토리 누적)
    // -------------------------------------------------------------------------
    if (action === "SET_PIN") {
      const roomId = String(body?.room_id || "").trim();
      const text = String(body?.text || "").trim();
      const sourceMessageId = body?.source_message_id
        ? String(body.source_message_id).trim()
        : undefined;
      if (!roomId) {
        return apiFail("대화방 ID가 필요합니다.", 400);
      }
      if (!(await isMemberOrAdmin(supabaseAdmin, roomId, caller.userId, isAdmin))) {
        return apiFail("대화방 참여자만 공지를 변경할 수 있습니다.", 403);
      }

      const [store, hubMeta] = await Promise.all([
        readPinsPayload(supabaseAdmin),
        readHubMetaPayload(supabaseAdmin),
      ]);
      const nextPins = { ...store.pinsByRoom };
      const nextHistoryByRoom = { ...hubMeta.noticeHistoryByRoom };

      if (text) {
        const cleanText = text.slice(0, 500);
        nextPins[roomId] = cleanText;

        const prevList = Array.isArray(nextHistoryByRoom[roomId])
          ? nextHistoryByRoom[roomId]
          : [];
        const newEntry: HqChatNoticeHistoryItem = {
          id: `nt-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          text: cleanText,
          author_id: caller.userId,
          author_name: caller.name,
          created_at: new Date().toISOString(),
          ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}),
        };
        // 직전과 완전히 동일한 텍스트를 재고정한 경우 중복 추가 대신 최신으로 끌어올림
        const filtered = prevList.filter((x) => x.text !== cleanText);
        nextHistoryByRoom[roomId] = [newEntry, ...filtered].slice(0, 30);
      } else {
        // 상단 노출만 해제 — 이전 공지 히스토리는 그대로 보존
        delete nextPins[roomId];
      }

      await Promise.all([
        writeHqKvPayload(
          supabaseAdmin,
          CHAT_PINS_SETTING_KEY,
          { pinsByRoom: nextPins },
          CHAT_PINS_STORAGE_PATH
        ),
        writeHubMetaPayload(supabaseAdmin, {
          ...hubMeta,
          noticeHistoryByRoom: nextHistoryByRoom,
        }),
      ]);

      return NextResponse.json({
        success: true,
        data: {
          room_id: roomId,
          text: nextPins[roomId] || "",
          pinsByRoom: nextPins,
          noticeHistory: nextHistoryByRoom[roomId] || [],
        },
      });
    }

    // -------------------------------------------------------------------------
    // 2. 공지 히스토리 개별 항목 삭제
    // -------------------------------------------------------------------------
    if (action === "DELETE_NOTICE_HISTORY") {
      const roomId = String(body?.room_id || "").trim();
      const noticeId = String(body?.notice_id || "").trim();
      if (!roomId || !noticeId) {
        return apiFail("대화방 ID와 공지 ID가 필요합니다.", 400);
      }
      if (!(await isMemberOrAdmin(supabaseAdmin, roomId, caller.userId, isAdmin))) {
        return apiFail("대화방 참여자만 공지 이력을 삭제할 수 있습니다.", 403);
      }

      const [store, hubMeta] = await Promise.all([
        readPinsPayload(supabaseAdmin),
        readHubMetaPayload(supabaseAdmin),
      ]);
      const prevList = Array.isArray(hubMeta.noticeHistoryByRoom[roomId])
        ? hubMeta.noticeHistoryByRoom[roomId]
        : [];
      const target = prevList.find((x) => x.id === noticeId);
      const nextList = prevList.filter((x) => x.id !== noticeId);
      const nextHistoryByRoom = {
        ...hubMeta.noticeHistoryByRoom,
        [roomId]: nextList,
      };
      const nextPins = { ...store.pinsByRoom };
      if (target && nextPins[roomId] === target.text) {
        if (nextList[0]?.text) nextPins[roomId] = nextList[0].text;
        else delete nextPins[roomId];
      }

      await Promise.all([
        writeHqKvPayload(
          supabaseAdmin,
          CHAT_PINS_SETTING_KEY,
          { pinsByRoom: nextPins },
          CHAT_PINS_STORAGE_PATH
        ),
        writeHubMetaPayload(supabaseAdmin, {
          ...hubMeta,
          noticeHistoryByRoom: nextHistoryByRoom,
        }),
      ]);

      return NextResponse.json({
        success: true,
        data: {
          room_id: roomId,
          text: nextPins[roomId] || "",
          pinsByRoom: nextPins,
          noticeHistory: nextList,
        },
      });
    }

    // -------------------------------------------------------------------------
    // 3. 대화방 이름 변경
    // -------------------------------------------------------------------------
    if (action === "RENAME_ROOM") {
      const roomId = String(body?.room_id || "").trim();
      const nextTitle = String(body?.title || "").trim();
      if (!roomId) {
        return apiFail("대화방 ID가 필요합니다.", 400);
      }
      if (!nextTitle) {
        return apiFail("변경할 대화방 이름을 입력해 주세요.", 400);
      }

      if (!(await isMemberOrAdmin(supabaseAdmin, roomId, caller.userId, isAdmin))) {
        return apiFail("대화방 참여자만 이름을 변경할 수 있습니다.", 403);
      }

      const { error: upErr } = await supabaseAdmin
        .from("internal_chat_room")
        .update({ title: nextTitle.slice(0, 80) })
        .eq("room_id", roomId);

      if (upErr) {
        return apiFail(`대화방 이름 변경 실패: ${upErr.message}`, 500);
      }

      await supabaseAdmin
        .from("internal_chat_member")
        .update({ custom_title: null })
        .eq("room_id", roomId)
        .then(
          () => {},
          () => {}
        );

      return NextResponse.json({
        success: true,
        data: { room_id: roomId, title: nextTitle.slice(0, 80) },
      });
    }

    // -------------------------------------------------------------------------
    // 4. 팀 허브(Team Hub) 격상 / 해제 — 최고관리자 또는 Lv.4 이상 전용
    // -------------------------------------------------------------------------
    if (action === "TOGGLE_TEAM_HUB") {
      if (!canPromoteTeamHub) {
        return apiFail(
          "팀 허브 격상 및 해제는 Lv.4 이상 임원 또는 최고관리자만 가능합니다.",
          403
        );
      }
      const roomId = String(body?.room_id || "").trim();
      const enabled = Boolean(body?.enabled);
      if (!roomId) {
        return apiFail("대화방 ID가 필요합니다.", 400);
      }

      const { data: roomRow } = await supabaseAdmin
        .from("internal_chat_room")
        .select("room_id, room_type")
        .eq("room_id", roomId)
        .maybeSingle();
      if (!roomRow) {
        return apiFail("대화방을 찾을 수 없습니다.", 404);
      }
      if (enabled && roomRow.room_type !== "GROUP") {
        return apiFail("그룹 대화방만 팀 허브로 격상할 수 있습니다.", 400);
      }

      const hubMeta = await readHubMetaPayload(supabaseAdmin);
      const nextTeamHubIds = enabled
        ? Array.from(new Set([roomId, ...hubMeta.teamHubIds]))
        : hubMeta.teamHubIds.filter((id) => id !== roomId);

      await writeHubMetaPayload(supabaseAdmin, {
        ...hubMeta,
        teamHubIds: nextTeamHubIds,
      });

      return NextResponse.json({
        success: true,
        data: { room_id: roomId, enabled, teamHubIds: nextTeamHubIds },
      });
    }

    // -------------------------------------------------------------------------
    // 5. 중요 설정(🚩) 토글 — 방 참여자 전원 공유, 복수 선택 지원
    // -------------------------------------------------------------------------
    if (action === "TOGGLE_IMPORTANT") {
      const roomId = String(body?.room_id || "").trim();
      const messageId = String(body?.message_id || "").trim();
      if (!roomId || !messageId) {
        return apiFail("대화방 ID와 메시지 ID가 필요합니다.", 400);
      }
      if (!(await isMemberOrAdmin(supabaseAdmin, roomId, caller.userId, isAdmin))) {
        return apiFail("대화방 참여자만 중요 설정을 변경할 수 있습니다.", 403);
      }

      const hubMeta = await readHubMetaPayload(supabaseAdmin);
      const prevList = Array.isArray(hubMeta.importantByRoom[roomId])
        ? hubMeta.importantByRoom[roomId]
        : [];
      const exists = prevList.some((x) => x.message_id === messageId);

      let nextList: HqChatImportantItem[];
      let flagged: boolean;
      if (exists) {
        nextList = prevList.filter((x) => x.message_id !== messageId);
        flagged = false;
      } else {
        const entry: HqChatImportantItem = {
          message_id: messageId,
          content: String(body?.content || "").slice(0, 1200),
          sender_id: String(body?.sender_id || ""),
          sender_name: String(body?.sender_name || "구성원").slice(0, 40),
          message_created_at: String(
            body?.message_created_at || new Date().toISOString()
          ),
          flagged_by_id: caller.userId,
          flagged_by_name: caller.name,
          flagged_at: new Date().toISOString(),
        };
        nextList = [entry, ...prevList].slice(0, 200);
        flagged = true;
      }

      await writeHubMetaPayload(supabaseAdmin, {
        ...hubMeta,
        importantByRoom: {
          ...hubMeta.importantByRoom,
          [roomId]: nextList,
        },
      });

      return NextResponse.json({
        success: true,
        data: { room_id: roomId, message_id: messageId, flagged, list: nextList },
      });
    }

    // -------------------------------------------------------------------------
    // 6. 개인별 대화방 상단 고정 / 해제 (원자적 사용자별 부분 패치)
    // -------------------------------------------------------------------------
    if (action === "TOGGLE_PIN_ROOM") {
      const roomId = String(body?.room_id || "").trim();
      const pinned = Boolean(body?.pinned);
      if (!roomId) return apiFail("대화방 ID가 필요합니다.", 400);

      const allPrefs = await readAllUserPrefs(supabaseAdmin);
      const cur = normalizeUserPrefs(allPrefs[caller.userId]);
      const nextPinnedIds = pinned
        ? Array.from(new Set([roomId, ...cur.pinnedRoomIds]))
        : cur.pinnedRoomIds.filter((id) => id !== roomId);
      const nextPinnedOrder = pinned
        ? Array.from(new Set([roomId, ...cur.pinnedOrder]))
        : cur.pinnedOrder.filter((id) => id !== roomId);

      const nextUserPrefs: HqChatUserRoomPrefs = {
        ...cur,
        pinnedRoomIds: nextPinnedIds,
        pinnedOrder: nextPinnedOrder,
      };
      await patchHqKvMapAtomic(supabaseAdmin, {
        settingKey: CHAT_USER_PREFS_SETTING_KEY,
        subKey: null,
        setEntries: { [caller.userId]: nextUserPrefs },
        legacyStoragePath: CHAT_USER_PREFS_STORAGE_PATH,
      });

      return NextResponse.json({
        success: true,
        data: { userPrefs: nextUserPrefs },
      });
    }

    // -------------------------------------------------------------------------
    // 7. 개인별 대화방 순서 저장 (팀 허브 / 고정방 / 일반방 각각 드래그 순서)
    // -------------------------------------------------------------------------
    if (action === "SAVE_ROOM_ORDER") {
      const section = String(body?.section || "").toUpperCase();
      const order: string[] = Array.isArray(body?.order)
        ? Array.from(
            new Set(
              body.order.map((x: unknown) => String(x || "").trim()).filter(Boolean)
            )
          )
        : [];

      const allPrefs = await readAllUserPrefs(supabaseAdmin);
      const cur = normalizeUserPrefs(allPrefs[caller.userId]);
      const nextUserPrefs: HqChatUserRoomPrefs = { ...cur };

      if (section === "TEAM_HUB") {
        nextUserPrefs.teamHubOrder = order;
      } else if (section === "PINNED") {
        nextUserPrefs.pinnedOrder = order;
      } else if (section === "NORMAL") {
        nextUserPrefs.normalOrder = order;
      } else {
        return apiFail("유효하지 않은 정렬 섹션입니다.", 400);
      }

      await patchHqKvMapAtomic(supabaseAdmin, {
        settingKey: CHAT_USER_PREFS_SETTING_KEY,
        subKey: null,
        setEntries: { [caller.userId]: nextUserPrefs },
        legacyStoragePath: CHAT_USER_PREFS_STORAGE_PATH,
      });

      return NextResponse.json({
        success: true,
        data: { userPrefs: nextUserPrefs },
      });
    }

    // -------------------------------------------------------------------------
    // 8. 대화방에 다른 구성원 초대 (GROUP: 현재 방에 즉시 추가 / DIRECT: 기존 상대 포함 새 그룹 대화방 생성)
    // -------------------------------------------------------------------------
    if (action === "INVITE_MEMBERS") {
      const roomId = String(body?.room_id || "").trim();
      const rawIds: unknown[] = Array.isArray(body?.member_ids)
        ? body.member_ids
        : [];
      const requestedIds = Array.from(
        new Set(
          rawIds
            .map((x) => String(x || "").trim())
            .filter((x) => Boolean(x) && x !== caller.userId)
        )
      );

      if (!roomId) return apiFail("대화방 ID가 필요합니다.", 400);
      if (requestedIds.length === 0) {
        return apiFail("초대할 구성원을 1명 이상 선택해 주세요.", 400);
      }
      if (!(await isMemberOrAdmin(supabaseAdmin, roomId, caller.userId, isAdmin))) {
        return apiFail("대화방 참여자만 다른 구성원을 초대할 수 있습니다.", 403);
      }

      const [{ data: roomRow }, { data: existingRows }] = await Promise.all([
        supabaseAdmin
          .from("internal_chat_room")
          .select("room_id, title, room_type")
          .eq("room_id", roomId)
          .maybeSingle(),
        supabaseAdmin
          .from("internal_chat_member")
          .select("instructor_id, is_active")
          .eq("room_id", roomId),
      ]);

      if (!roomRow) return apiFail("대화방을 찾을 수 없습니다.", 404);

      const memberRows = (existingRows || []) as Array<{
        instructor_id: string;
        is_active?: boolean | null;
      }>;
      const nowIso = new Date().toISOString();

      if (String(roomRow.room_type || "").toUpperCase() === "GROUP") {
        const activeSet = new Set(
          memberRows
            .filter((r) => r.is_active !== false)
            .map((r) => String(r.instructor_id))
        );
        const inactiveSet = new Set(
          memberRows
            .filter((r) => r.is_active === false)
            .map((r) => String(r.instructor_id))
        );

        const targetNewIds = requestedIds.filter((id) => !activeSet.has(id));
        if (targetNewIds.length === 0) {
          return apiFail(
            "선택한 구성원은 이미 모두 대화방에 참여 중입니다.",
            400
          );
        }

        const toReactivate = targetNewIds.filter((id) => inactiveSet.has(id));
        const toInsert = targetNewIds.filter((id) => !inactiveSet.has(id));

        if (toReactivate.length > 0) {
          await supabaseAdmin
            .from("internal_chat_member")
            .update({ is_active: true, last_read_at: nowIso })
            .eq("room_id", roomId)
            .in("instructor_id", toReactivate);
        }
        if (toInsert.length > 0) {
          const { error: insErr } = await supabaseAdmin
            .from("internal_chat_member")
            .insert(
              toInsert.map((id) => ({
                room_id: roomId,
                instructor_id: id,
                is_active: true,
                last_read_at: nowIso,
              }))
            );
          if (insErr) return apiFail(insErr.message, 500);
        }

        const { data: instRows } = await supabaseAdmin
          .from("instructor")
          .select("instructor_id, name")
          .in("instructor_id", targetNewIds);
        const nameMap = new Map<string, string>();
        (instRows || []).forEach((r: { instructor_id: string; name?: string }) =>
          nameMap.set(String(r.instructor_id), String(r.name || "구성원"))
        );
        const invitedNames = targetNewIds.map(
          (id) => nameMap.get(id) || "구성원"
        );
        const inviteText = `${caller.name}님이 ${invitedNames.join(", ")}님을 초대했습니다.`;

        const { data: insertedMsg } = await supabaseAdmin
          .from("internal_chat_message")
          .insert({
            room_id: roomId,
            sender_id: caller.userId,
            content: `[SYSTEM]${inviteText}`,
          })
          .select()
          .maybeSingle();

        const activeViewerIds = await getActiveViewerMemberIdsForRoom(
          supabaseAdmin,
          roomId
        );
        const allActiveRoomIds = Array.from(
          new Set([...Array.from(activeSet), ...targetNewIds])
        ).filter((id) => !activeViewerIds.has(id));
        const roomTitle = String(roomRow.title || "그룹 대화방");
        if (allActiveRoomIds.length > 0) {
          void sendHqPushToMembers(supabaseAdmin, {
            targetMemberIds: allActiveRoomIds,
            excludeMemberId: caller.userId,
            title: `💬 ${roomTitle}`,
            body: inviteText,
            data: {
              targetTab: "CHAT",
              roomId,
              roomName: roomTitle,
              messageId: insertedMsg?.message_id
                ? String(insertedMsg.message_id)
                : "",
              eventType: "CHAT_MESSAGE",
            },
          });
        }

        return NextResponse.json({
          success: true,
          data: {
            mode: "ADDED_TO_GROUP" as const,
            room_id: roomId,
            title: roomTitle,
            invited_ids: targetNewIds,
            invited_names: invitedNames,
            new_message: insertedMsg || null,
          },
        });
      }

      // 1:1 대화방(DIRECT)에서 초대한 경우: 기존 상대방 + 신규 초대한 인원으로 새 그룹 대화방 생성
      const existingDirectIds = memberRows
        .map((r) => String(r.instructor_id))
        .filter(Boolean);
      const allParticipantIds = Array.from(
        new Set([caller.userId, ...existingDirectIds, ...requestedIds])
      );

      const { data: myRoomRows } = await supabaseAdmin
        .from("internal_chat_member")
        .select("custom_title, internal_chat_room(title, room_type)")
        .eq("instructor_id", caller.userId)
        .eq("is_active", true);

      const takenTitles = new Set<string>();
      (myRoomRows || []).forEach((row: Record<string, unknown>) => {
        const ct = String(row.custom_title || "").trim();
        if (ct) takenTitles.add(ct);
        const rawRoom = Array.isArray(row.internal_chat_room)
          ? row.internal_chat_room[0]
          : row.internal_chat_room;
        const t = String(
          (rawRoom as { title?: string } | null)?.title || ""
        ).trim();
        if (t) takenTitles.add(t);
      });

      const baseDesired =
        String(body?.group_title || "").trim() || "새 그룹 대화방";
      let finalTitle = baseDesired;
      if (takenTitles.has(finalTitle)) {
        const stem = baseDesired.replace(/\s+\d+$/, "").trim() || "새 그룹 대화방";
        let seq = 1;
        while (takenTitles.has(`${stem} ${seq}`)) {
          seq += 1;
        }
        finalTitle = `${stem} ${seq}`;
      }

      const { data: newRoom, error: createErr } = await supabaseAdmin
        .from("internal_chat_room")
        .insert({
          room_type: "GROUP",
          title: finalTitle,
          created_by: caller.userId,
        })
        .select()
        .single();
      if (createErr || !newRoom) {
        return apiFail(createErr?.message || "새 그룹 대화방 생성에 실패했습니다.", 500);
      }

      const newRoomId = String(newRoom.room_id);
      const { error: memInsErr } = await supabaseAdmin
        .from("internal_chat_member")
        .insert(
          allParticipantIds.map((id) => ({
            room_id: newRoomId,
            instructor_id: id,
            is_active: true,
            last_read_at: nowIso,
          }))
        );
      if (memInsErr) return apiFail(memInsErr.message, 500);

      const otherIds = allParticipantIds.filter((id) => id !== caller.userId);
      const { data: otherInstRows } = await supabaseAdmin
        .from("instructor")
        .select("instructor_id, name")
        .in("instructor_id", otherIds);
      const otherNameMap = new Map<string, string>();
      (otherInstRows || []).forEach(
        (r: { instructor_id: string; name?: string }) =>
          otherNameMap.set(String(r.instructor_id), String(r.name || "구성원"))
      );
      const otherNames = otherIds.map((id) => otherNameMap.get(id) || "구성원");
      const welcomeText = `${caller.name}님이 ${otherNames.join(", ")}님과 새 그룹 대화를 시작했습니다.`;

      const { data: insertedMsg } = await supabaseAdmin
        .from("internal_chat_message")
        .insert({
          room_id: newRoomId,
          sender_id: caller.userId,
          content: `[SYSTEM]${welcomeText}`,
        })
        .select()
        .maybeSingle();

      void sendHqPushToMembers(supabaseAdmin, {
        targetMemberIds: allParticipantIds,
        excludeMemberId: caller.userId,
        title: `💬 ${finalTitle}`,
        body: welcomeText,
        data: {
          targetTab: "CHAT",
          roomId: newRoomId,
          roomName: finalTitle,
          messageId: insertedMsg?.message_id
            ? String(insertedMsg.message_id)
            : "",
          eventType: "CHAT_MESSAGE",
        },
      });

      return NextResponse.json({
        success: true,
        data: {
          mode: "CREATED_GROUP" as const,
          room_id: newRoomId,
          title: finalTitle,
          invited_ids: requestedIds,
          invited_names: otherNames,
          new_message: insertedMsg || null,
        },
      });
    }

    // -------------------------------------------------------------------------
    // 9. 내가 보낸 메시지 삭제 (텍스트 · 이미지 · 첨부파일 모두 삭제 가능, 본인 발송분 전용)
    // -------------------------------------------------------------------------
    if (action === "DELETE_MESSAGE") {
      const roomId = String(body?.room_id || "").trim();
      const messageId = String(body?.message_id || "").trim();
      if (!roomId || !messageId) {
        return apiFail("대화방 ID와 메시지 ID가 필요합니다.", 400);
      }

      const { data: msgRow, error: msgErr } = await supabaseAdmin
        .from("internal_chat_message")
        .select("message_id, room_id, sender_id, content")
        .eq("message_id", messageId)
        .eq("room_id", roomId)
        .maybeSingle();

      if (msgErr) return apiFail(msgErr.message, 500);
      if (!msgRow) {
        return NextResponse.json({
          success: true,
          data: { room_id: roomId, message_id: messageId, already_deleted: true },
        });
      }

      if (String(msgRow.sender_id) !== String(caller.userId)) {
        return apiFail("본인이 보낸 메시지만 삭제할 수 있습니다.", 403);
      }

      const storagePath = extractSystemImagesStoragePath(
        String(msgRow.content || "")
      );

      const { error: delErr } = await supabaseAdmin
        .from("internal_chat_message")
        .delete()
        .eq("message_id", messageId)
        .eq("room_id", roomId);

      if (delErr) return apiFail(delErr.message, 500);

      // 첨부파일이 다른 메시지에서 재사용되지 않는 경우 스토리지 원본 정리
      if (storagePath) {
        try {
          const { count: refCount } = await supabaseAdmin
            .from("internal_chat_message")
            .select("message_id", { count: "exact", head: true })
            .ilike("content", `%${storagePath}%`);
          if ((refCount ?? 0) === 0) {
            await supabaseAdmin.storage
              .from("system_images")
              .remove([storagePath]);
          }
        } catch {
          // 스토리지 정리에 실패해도 메시지 삭제 자체는 성공 유지
        }
      }

      // 중요(🚩) 목록에 등록되어 있던 메시지라면 함께 정리
      let updatedImportantList: HqChatImportantItem[] | undefined = undefined;
      try {
        const hubMeta = await readHubMetaPayload(supabaseAdmin);
        const curList = Array.isArray(hubMeta.importantByRoom[roomId])
          ? hubMeta.importantByRoom[roomId]
          : [];
        if (curList.some((it) => String(it.message_id) === messageId)) {
          const nextList = curList.filter(
            (it) => String(it.message_id) !== messageId
          );
          const nextImpByRoom = { ...hubMeta.importantByRoom };
          if (nextList.length > 0) nextImpByRoom[roomId] = nextList;
          else delete nextImpByRoom[roomId];
          await writeHubMetaPayload(supabaseAdmin, {
            ...hubMeta,
            importantByRoom: nextImpByRoom,
          });
          updatedImportantList = nextList;
        }
      } catch {
        // ignore
      }

      return NextResponse.json({
        success: true,
        data: {
          room_id: roomId,
          message_id: messageId,
          ...(updatedImportantList ? { importantList: updatedImportantList } : {}),
        },
      });
    }

    // -------------------------------------------------------------------------
    // 10. 대화방 나가기 (GROUP: 퇴장 시스템 메시지 기록 + is_active=false 비활성화로 과거 메시지 작성자 프로필 보존)
    // -------------------------------------------------------------------------
    if (action === "LEAVE_ROOM") {
      const roomId = String(body?.room_id || "").trim();
      if (!roomId) {
        return apiFail("대화방 ID가 필요합니다.", 400);
      }

      const [{ data: roomRow }, { data: allMemberRows }] = await Promise.all([
        supabaseAdmin
          .from("internal_chat_room")
          .select("room_id, title, room_type")
          .eq("room_id", roomId)
          .maybeSingle(),
        supabaseAdmin
          .from("internal_chat_member")
          .select("instructor_id, is_active")
          .eq("room_id", roomId),
      ]);

      const memberList = (allMemberRows || []) as Array<{
        instructor_id: string;
        is_active?: boolean | null;
      }>;
      const myRows = memberList.filter(
        (r) => String(r.instructor_id) === String(caller.userId)
      );
      const wasActiveMember = myRows.some((r) => r.is_active !== false);
      const otherActiveMembers = memberList.filter(
        (r) =>
          String(r.instructor_id) !== String(caller.userId) &&
          r.is_active !== false
      );
      const isGroup =
        String(roomRow?.room_type || "").toUpperCase() === "GROUP";

      let roomDeleted = false;
      let leaveMessageRow: Record<string, unknown> | null = null;

      if (otherActiveMembers.length === 0) {
        // 남은 활성 인원이 0명이면 방과 메시지 전체 정리
        await supabaseAdmin
          .from("internal_chat_message")
          .delete()
          .eq("room_id", roomId);
        await supabaseAdmin
          .from("internal_chat_member")
          .delete()
          .eq("room_id", roomId);
        await supabaseAdmin
          .from("internal_chat_room")
          .delete()
          .eq("room_id", roomId);
        roomDeleted = true;

        try {
          const [pinStore, hubMeta] = await Promise.all([
            readPinsPayload(supabaseAdmin),
            readHubMetaPayload(supabaseAdmin),
          ]);
          if (pinStore.pinsByRoom[roomId]) {
            const nextPins = { ...pinStore.pinsByRoom };
            delete nextPins[roomId];
            await writeHqKvPayload(
              supabaseAdmin,
              CHAT_PINS_SETTING_KEY,
              { pinsByRoom: nextPins },
              CHAT_PINS_STORAGE_PATH
            );
          }
          if (
            hubMeta.teamHubIds.includes(roomId) ||
            hubMeta.noticeHistoryByRoom[roomId] ||
            hubMeta.importantByRoom[roomId]
          ) {
            const nextHistory = { ...hubMeta.noticeHistoryByRoom };
            const nextImp = { ...hubMeta.importantByRoom };
            delete nextHistory[roomId];
            delete nextImp[roomId];
            await writeHubMetaPayload(supabaseAdmin, {
              teamHubIds: hubMeta.teamHubIds.filter((id) => id !== roomId),
              noticeHistoryByRoom: nextHistory,
              importantByRoom: nextImp,
            });
          }
        } catch {
          // ignore
        }
      } else {
        // 1) 단체방에서 활성 멤버가 나가는 경우: 비활성화 전에 먼저 퇴장 안내 메시지 INSERT
        if (isGroup && wasActiveMember) {
          const { data: insertedLeave } = await supabaseAdmin
            .from("internal_chat_message")
            .insert({
              room_id: roomId,
              sender_id: caller.userId,
              content: `[SYSTEM]${caller.name}님이 대화방을 나갔습니다.`,
            })
            .select()
            .maybeSingle();
          if (insertedLeave) {
            leaveMessageRow = insertedLeave as Record<string, unknown>;
          }
        }

        // 2) 멤버 행은 삭제하지 않고 is_active: false 로 전환하여 과거 메시지의 발신자 이름·직급·프로필 유지
        await supabaseAdmin
          .from("internal_chat_member")
          .update({ is_active: false })
          .eq("room_id", roomId)
          .eq("instructor_id", caller.userId);
      }

      // 본인 고정·정렬 목록에서도 나간 방 ID 정리 (원자적 사용자 키 패치)
      let nextUserPrefs: HqChatUserRoomPrefs | undefined = undefined;
      try {
        const allPrefs = await readAllUserPrefs(supabaseAdmin);
        const cur = normalizeUserPrefs(allPrefs[caller.userId]);
        const cleaned: HqChatUserRoomPrefs = {
          pinnedRoomIds: cur.pinnedRoomIds.filter((id) => id !== roomId),
          teamHubOrder: cur.teamHubOrder.filter((id) => id !== roomId),
          pinnedOrder: cur.pinnedOrder.filter((id) => id !== roomId),
          normalOrder: cur.normalOrder.filter((id) => id !== roomId),
        };
        await patchHqKvMapAtomic(supabaseAdmin, {
          settingKey: CHAT_USER_PREFS_SETTING_KEY,
          subKey: null,
          setEntries: { [caller.userId]: cleaned },
          legacyStoragePath: CHAT_USER_PREFS_STORAGE_PATH,
        });
        nextUserPrefs = cleaned;
      } catch {
        // ignore
      }

      return NextResponse.json({
        success: true,
        data: {
          room_id: roomId,
          room_deleted: roomDeleted,
          leave_message: leaveMessageRow,
          ...(nextUserPrefs ? { userPrefs: nextUserPrefs } : {}),
        },
      });
    }

    // -------------------------------------------------------------------------
    // 11. 서버 경유 대화방 목록·미읽음 배치 조회 (클라이언트 anon 42501 원천 방지 폴백)
    // -------------------------------------------------------------------------
    if (action === "LIST_ROOMS") {
      const { data: memberRows, error: mErr } = await supabaseAdmin
        .from("internal_chat_member")
        .select(
          "room_id, custom_title, last_read_at, internal_chat_room(title, room_type, created_at)"
        )
        .eq("instructor_id", caller.userId)
        .or("is_active.eq.true,is_active.is.null");

      if (mErr) return apiFail(mErr.message, 500);
      const rawMembers = (memberRows || []) as Array<Record<string, any>>;
      if (rawMembers.length === 0) {
        return NextResponse.json({
          success: true,
          data: { memberRows: [], msgsData: [], peersData: [] },
        });
      }

      const roomIds = rawMembers.map((r) => String(r.room_id));
      const directRoomIds = rawMembers
        .filter((r) => {
          const rm = Array.isArray(r.internal_chat_room)
            ? r.internal_chat_room[0]
            : r.internal_chat_room;
          return String(rm?.room_type || "").toUpperCase() === "DIRECT";
        })
        .map((r) => String(r.room_id));

      const [msgsRes, peersRes] = await Promise.all([
        supabaseAdmin
          .from("internal_chat_message")
          .select("message_id, room_id, sender_id, content, created_at")
          .in("room_id", roomIds)
          .order("created_at", { ascending: false })
          .limit(Math.min(2500, Math.max(400, roomIds.length * 60))),
        directRoomIds.length > 0
          ? supabaseAdmin
              .from("internal_chat_member")
              .select(
                "room_id, instructor_id, instructor(instructor_id, name, position, chat_position, profile_image_url)"
              )
              .in("room_id", directRoomIds)
              .neq("instructor_id", caller.userId)
          : Promise.resolve({ data: [] as any[] }),
      ]);

      return NextResponse.json({
        success: true,
        data: {
          memberRows: rawMembers,
          msgsData: msgsRes.data || [],
          peersData: peersRes.data || [],
        },
      });
    }

    // -------------------------------------------------------------------------
    // 12. 개별 대화방 메시지·참여자 조회 및 읽음 상태 동기화
    // -------------------------------------------------------------------------
    if (action === "GET_ROOM_CONTEXT") {
      const roomId = String(body?.room_id || "").trim();
      const limit = Math.min(1000, Math.max(50, Number(body?.limit) || 500));
      const markRead = Boolean(body?.mark_read);
      const activateMember = Boolean(body?.activate_member);
      if (!roomId) return apiFail("대화방 ID가 필요합니다.", 400);

      if (!(await isMemberOrAdmin(supabaseAdmin, roomId, caller.userId, isAdmin))) {
        return apiFail("대화방 접근 권한이 없습니다.", 403);
      }

      const [msgRes, memRes] = await Promise.all([
        supabaseAdmin
          .from("internal_chat_message")
          .select("*")
          .eq("room_id", roomId)
          .order("created_at", { ascending: false })
          .limit(limit),
        supabaseAdmin
          .from("internal_chat_member")
          .select(
            "instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, department, profile_image_url)"
          )
          .eq("room_id", roomId),
      ]);

      const orderedMsgs = [...(msgRes.data || [])].reverse();
      const latestCreated =
        orderedMsgs.length > 0
          ? String((orderedMsgs[orderedMsgs.length - 1] as any).created_at || "")
          : "";
      const readIso = body?.read_iso
        ? String(body.read_iso)
        : computeServerSafeReadIso([latestCreated]);

      if (markRead || activateMember) {
        await supabaseAdmin
          .from("internal_chat_member")
          .update(
            markRead
              ? { last_read_at: readIso, is_active: true }
              : { is_active: true }
          )
          .eq("room_id", roomId)
          .eq("instructor_id", caller.userId);
      }

      const syncedMembers = (memRes.data || []).map((m: any) =>
        (markRead || activateMember) &&
        String(m.instructor_id) === String(caller.userId)
          ? {
              ...m,
              is_active: true,
              ...(markRead ? { last_read_at: readIso } : {}),
            }
          : m
      );

      return NextResponse.json({
        success: true,
        data: {
          messages: orderedMsgs,
          members: syncedMembers,
          readIso,
        },
      });
    }

    // -------------------------------------------------------------------------
    // 13. 읽음 시각 / 1:1 방 별칭(custom_title) / DIRECT 재활성화 업데이트
    // -------------------------------------------------------------------------
    if (action === "MARK_READ") {
      const roomId = String(body?.room_id || "").trim();
      if (!roomId) return apiFail("대화방 ID가 필요합니다.", 400);
      const patch: Record<string, any> = {};
      if (body?.last_read_at) patch.last_read_at = String(body.last_read_at);
      if (typeof body?.is_active === "boolean") patch.is_active = body.is_active;
      if ("custom_title" in (body || {})) {
        patch.custom_title = body.custom_title ? String(body.custom_title).trim() : null;
      }
      if (Object.keys(patch).length > 0) {
        await supabaseAdmin
          .from("internal_chat_member")
          .update(patch)
          .eq("room_id", roomId)
          .eq("instructor_id", caller.userId);
      }
      return NextResponse.json({ success: true });
    }

    if (action === "REACTIVATE_DIRECT_IF_NEEDED") {
      const roomId = String(body?.room_id || "").trim();
      if (!roomId) return apiFail("대화방 ID가 필요합니다.", 400);
      const { data: roomRow } = await supabaseAdmin
        .from("internal_chat_room")
        .select("room_type")
        .eq("room_id", roomId)
        .maybeSingle();
      if (String(roomRow?.room_type || "").toUpperCase() === "DIRECT") {
        await supabaseAdmin
          .from("internal_chat_member")
          .update({ is_active: true })
          .eq("room_id", roomId)
          .eq("instructor_id", caller.userId);
      }
      return NextResponse.json({ success: true });
    }

    // -------------------------------------------------------------------------
    // 14. 1:1 대화방 / 그룹 대화방 개설 및 메시지 전송 서버 폴백
    // -------------------------------------------------------------------------
    if (action === "START_DIRECT") {
      const targetInstId = String(body?.target_id || "").trim();
      const targetTitle = String(body?.title || "대화방").trim();
      if (!targetInstId) return apiFail("대화 상대 ID가 필요합니다.", 400);

      if (targetInstId === caller.userId) {
        const { data: myRooms } = await supabaseAdmin
          .from("internal_chat_member")
          .select("room_id")
          .eq("instructor_id", caller.userId);
        const myRoomIds = (myRooms || []).map((r: any) => r.room_id);
        if (myRoomIds.length > 0) {
          const { data: selfRoom } = await supabaseAdmin
            .from("internal_chat_room")
            .select("room_id")
            .in("room_id", myRoomIds)
            .ilike("title", "%(나)%")
            .limit(1)
            .maybeSingle();
          if (selfRoom?.room_id) {
            return NextResponse.json({
              success: true,
              data: { room_id: String(selfRoom.room_id), title: targetTitle },
            });
          }
        }
        const { data: newRoom, error } = await supabaseAdmin
          .from("internal_chat_room")
          .insert({
            room_type: "DIRECT",
            title: targetTitle,
            created_by: caller.userId,
          })
          .select()
          .single();
        if (error || !newRoom) return apiFail(error?.message || "방 생성 실패", 500);
        await supabaseAdmin
          .from("internal_chat_member")
          .insert([{ room_id: newRoom.room_id, instructor_id: caller.userId }]);
        return NextResponse.json({
          success: true,
          data: { room_id: String(newRoom.room_id), title: targetTitle },
        });
      }

      const { data: targetRooms } = await supabaseAdmin
        .from("internal_chat_member")
        .select("room_id")
        .eq("instructor_id", targetInstId);
      let rId: string | null = null;
      if (targetRooms && targetRooms.length > 0) {
        const { data: common } = await supabaseAdmin
          .from("internal_chat_member")
          .select("room_id, internal_chat_room!inner(room_type)")
          .eq("instructor_id", caller.userId)
          .in(
            "room_id",
            targetRooms.map((r: any) => r.room_id)
          )
          .eq("internal_chat_room.room_type", "DIRECT");
        if (common && common.length > 0) {
          rId = String(common[0].room_id);
        }
      }
      if (!rId) {
        const { data: newRoom, error } = await supabaseAdmin
          .from("internal_chat_room")
          .insert({
            room_type: "DIRECT",
            title: targetTitle,
            created_by: caller.userId,
          })
          .select()
          .single();
        if (error || !newRoom) return apiFail(error?.message || "방 생성 실패", 500);
        rId = String(newRoom.room_id);
        const { error: memErr } = await supabaseAdmin
          .from("internal_chat_member")
          .insert([
            { room_id: rId, instructor_id: caller.userId },
            { room_id: rId, instructor_id: targetInstId },
          ]);
        if (memErr) return apiFail(memErr.message, 500);
      }
      return NextResponse.json({
        success: true,
        data: { room_id: rId, title: targetTitle },
      });
    }

    if (action === "CREATE_GROUP") {
      const roomName = String(body?.title || "새 그룹 대화방").trim();
      const rawIds: unknown[] = Array.isArray(body?.member_ids) ? body.member_ids : [];
      const uniqueMemberIds = Array.from(
        new Set([...rawIds.map((x) => String(x || "").trim()).filter(Boolean), caller.userId])
      );
      const { data: newRoom, error } = await supabaseAdmin
        .from("internal_chat_room")
        .insert({
          room_type: "GROUP",
          title: roomName,
          created_by: caller.userId,
        })
        .select()
        .single();
      if (error || !newRoom) return apiFail(error?.message || "그룹방 생성 실패", 500);

      const { error: memErr } = await supabaseAdmin
        .from("internal_chat_member")
        .insert(
          uniqueMemberIds.map((uid) => ({
            room_id: newRoom.room_id,
            instructor_id: uid,
          }))
        );
      if (memErr) return apiFail(memErr.message, 500);

      return NextResponse.json({
        success: true,
        data: { room_id: String(newRoom.room_id), title: roomName },
      });
    }

    if (action === "SEND_MESSAGE") {
      const roomId = String(body?.room_id || "").trim();
      const content = String(body?.content || "");
      if (!roomId || !content) return apiFail("대화방 ID와 내용이 필요합니다.", 400);
      if (!(await isMemberOrAdmin(supabaseAdmin, roomId, caller.userId, isAdmin))) {
        return apiFail("대화방 참여자만 메시지를 보낼 수 있습니다.", 403);
      }

      const { data: newMsg, error } = await supabaseAdmin
        .from("internal_chat_message")
        .insert({
          room_id: roomId,
          sender_id: caller.userId,
          content,
        })
        .select()
        .single();
      if (error || !newMsg) return apiFail(error?.message || "메시지 전송 실패", 500);

      const readIso = computeServerSafeReadIso([newMsg.created_at]);
      await supabaseAdmin
        .from("internal_chat_member")
        .update({ last_read_at: readIso, is_active: true })
        .eq("room_id", roomId)
        .eq("instructor_id", caller.userId);

      return NextResponse.json({
        success: true,
        data: { message: newMsg },
      });
    }

    return apiFail("지원하지 않는 메신저 명령입니다.", 400);
  } catch (e: unknown) {
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}
