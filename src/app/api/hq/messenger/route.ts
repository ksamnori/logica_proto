// src/app/api/hq/messenger/route.ts
import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { readHqKvPayload, writeHqKvPayload } from "@/lib/hq/hqKvStoreServer";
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

interface MessengerCaller {
  userId: string;
  name: string;
  isHq: boolean;
  isAdmin: boolean;
  canPromoteTeamHub: boolean;
}

/**
 * 본부(HQ) 임직원 및 본부 팀 허브/대화방에 초대된 학원 지점 구성원 공용 인증.
 * - HQ 사용자는 requireHqCaller 의 모든 권한·IP 보안 정책을 그대로 적용
 * - 학원 지점 사용자는 본인 참여 방의 공지·중요·팀허브 열람 및 개인 고정/정렬만 허용 (팀 허브 승격 권한 없음)
 */
async function requireMessengerCaller(
  req: NextRequest
): Promise<MessengerCaller | NextResponse> {
  const hqRes = await requireHqCaller(req);
  if (!(hqRes instanceof NextResponse)) {
    const isAdmin = hqRes.isHqAdmin || hqRes.isDevSuperAdmin;
    return {
      userId: hqRes.userId,
      name: hqRes.name,
      isHq: true,
      isAdmin,
      canPromoteTeamHub: hqRes.rankLevel >= 4 || isAdmin,
    };
  }

  // 401 등 세션 오류는 그대로 반환
  if (hqRes.status !== 403) return hqRes;

  const token = extractBearerOrCookieToken(req);
  if (!token) return hqRes;

  const supabaseAdmin = getSupabaseAdmin();
  const {
    data: { user },
    error: userErr,
  } = await supabaseAdmin.auth.getUser(token);
  if (userErr || !user) return hqRes;

  const [instRes, tenantRes] = await Promise.all([
    supabaseAdmin
      .from("instructor")
      .select("instructor_id, name, role, position, tenant_id, status")
      .eq("instructor_id", user.id)
      .maybeSingle(),
    supabaseAdmin.from("academy_tenant").select("tenant_id, name, tenant_type"),
  ]);

  const inst = instRes.data;
  if (!inst) return hqRes;
  const st = String(inst.status || "");
  if (st === "퇴사" || st === "퇴직" || st === "가입대기") return hqRes;

  // HQ 소속인데 requireHqCaller에서 403이 났다면(IP 제한 등) 그대로 차단 유지
  const hqTenantIds = new Set<string>([FALLBACK_HQ_TENANT_ID]);
  (tenantRes.data || []).forEach((t: any) => {
    if (
      String(t.tenant_type || "").toUpperCase() === "HQ" ||
      isHqTenantName(t.name)
    ) {
      hqTenantIds.add(String(t.tenant_id));
    }
  });
  const isHqTenant = Boolean(inst.tenant_id && hqTenantIds.has(String(inst.tenant_id)));
  if (isHqTenant) return hqRes;

  return {
    userId: user.id,
    name: String(inst.name || "선생님"),
    isHq: false,
    isAdmin: false,
    canPromoteTeamHub: false,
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
    // 3. 채팅방 이름 변경
    // -------------------------------------------------------------------------
    if (action === "RENAME_ROOM") {
      const roomId = String(body?.room_id || "").trim();
      const nextTitle = String(body?.title || "").trim();
      if (!roomId) {
        return apiFail("대화방 ID가 필요합니다.", 400);
      }
      if (!nextTitle) {
        return apiFail("변경할 채팅방 이름을 입력해 주세요.", 400);
      }

      if (!(await isMemberOrAdmin(supabaseAdmin, roomId, caller.userId, isAdmin))) {
        return apiFail("채팅방 참여자만 이름을 변경할 수 있습니다.", 403);
      }

      const { error: upErr } = await supabaseAdmin
        .from("internal_chat_room")
        .update({ title: nextTitle.slice(0, 80) })
        .eq("room_id", roomId);

      if (upErr) {
        return apiFail(`채팅방 이름 변경 실패: ${upErr.message}`, 500);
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
        return apiFail("그룹 채팅방만 팀 허브로 격상할 수 있습니다.", 400);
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
        return apiFail("채팅방 참여자만 중요 설정을 변경할 수 있습니다.", 403);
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
    // 6. 개인별 대화방 상단 고정 / 해제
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
      allPrefs[caller.userId] = nextUserPrefs;
      await writeHqKvPayload(
        supabaseAdmin,
        CHAT_USER_PREFS_SETTING_KEY,
        allPrefs,
        CHAT_USER_PREFS_STORAGE_PATH
      );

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

      allPrefs[caller.userId] = nextUserPrefs;
      await writeHqKvPayload(
        supabaseAdmin,
        CHAT_USER_PREFS_SETTING_KEY,
        allPrefs,
        CHAT_USER_PREFS_STORAGE_PATH
      );

      return NextResponse.json({
        success: true,
        data: { userPrefs: nextUserPrefs },
      });
    }

    return apiFail("지원하지 않는 메신저 명령입니다.", 400);
  } catch (e: unknown) {
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}
