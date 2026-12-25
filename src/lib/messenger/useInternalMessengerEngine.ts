// src/lib/messenger/useInternalMessengerEngine.ts
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import type { InviteMembersResult } from "@/components/hq/messenger/ChatRoomInviteModal";
import type {
  TeamHubParticipantInfo,
  TeamHubTabKey,
} from "@/components/hq/messenger/HqTeamHubPanel";
import {
  buildChatMessageContent,
  type ChatReplyMeta,
  collectExistingRoomTitles,
  computeSafeReadIso,
  fetchLatestRoomMessages,
  getChatMessagePreview,
  hasValidSupabaseUserSession,
  isChatRoomVisibleOnScreen,
  isSystemChatMessage,
  mergeChatMessagesChronologically,
  parseChatMessageContent,
  reactivateDirectRoomIfNeeded,
  resolveUniqueGroupRoomTitle,
  ROOM_PINS_STORAGE_KEY,
  uploadChatAttachmentFile,
  useSyncActiveChatRoomForPush,
} from "@/lib/hq/chatMessageHelper";
import {
  hqFetch,
  hqFireAndForgetKeepalive,
  resolveStoragePublicUrl,
} from "@/lib/hq/clientApi";
import {
  dismissDeliveredChatRoomNotifications,
  dismissReadChatRoomsNotifications,
} from "@/lib/hq/hqAndroidBridge";
import {
  EMPTY_USER_ROOM_PREFS,
  type HqChatImportantItem,
  type HqChatNoticeHistoryItem,
  type HqChatUserRoomPrefs,
  type HqMessengerMetaPayload,
} from "@/lib/hq/messengerHubTypes";
import {
  isHqTenantName,
  isInactiveForMessengerOrg,
  isItStrategyDept,
  isItStrategyMember,
  resolveHiddenOrgNodeInfo,
  sanitizeVisibleDeptName,
  shouldHideAcademyItStrategyInOrg,
} from "@/lib/hq/messengerOrgFilter";
import type { AcademyOrgChartMap } from "@/lib/academyOrgChart";
import type { HqMember, HqOrgChartNode } from "@/lib/hq/types";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { supabase } from "@/lib/supabase";

export interface InternalMessengerMessage {
  message_id: string;
  room_id: string;
  sender_id: string;
  content: string;
  created_at: string;
}

export interface InternalMessengerRoomMeta {
  title?: string;
  room_type?: "DIRECT" | "GROUP" | string;
  created_at?: string;
}

export interface InternalMessengerRoomItem {
  room_id: string;
  custom_title?: string | null;
  last_read_at?: string | null;
  internal_chat_room?: InternalMessengerRoomMeta | null;
  displayTitle: string;
  displayAvatar: string | null;
  unreadCount: number;
  latestMsg: InternalMessengerMessage | null;
}

export interface InternalMessengerMemberRow {
  room_id?: string;
  instructor_id: string;
  is_active?: boolean | null;
  last_read_at?: string | null;
  instructor?: any;
}

export interface MentionCandidateItem {
  key: string;
  insertName: string;
  displayLabel: string;
  subLabel: string;
  avatar: string | null;
  isAll?: boolean;
}

export interface UseInternalMessengerOptions {
  instId: string;
  instName?: string;
  myTenantId?: string | null;
  myMember?: HqMember | null;
  externalHqMembers?: HqMember[];
  externalOrgNodes?: HqOrgChartNode[] | null;
  externalCanPromoteTeamHub?: boolean;
  /** 현재 메신저 패널/탭이 실제로 열려 있는지 여부 (드로어·플로팅·탭 전환 반영) */
  isSurfaceOpen?: boolean;
  /** 메신저 사용 가능 권한 여부 (false면 구독·요청 비활성) */
  enabled?: boolean;
  defaultView?: "list" | "room" | "new";
  initialRoomId?: string | null;
  enableSessionRoomHandoff?: boolean;
  enableAndroidNotificationDismiss?: boolean;
  onUnreadCountChange?: (unreadCount: number) => void;
  onIncomingBackgroundMessage?: (msg: InternalMessengerMessage) => void;
}

const unwrap = <T,>(val: T | T[] | null | undefined): T | undefined => {
  if (Array.isArray(val)) return val[0];
  return val ?? undefined;
};

/**
 * internal_chat_member 테이블에 동일 instructor_id 레코드가 중복 존재하더라도
 * 최신 last_read_at 및 활성 상태를 병합하여 단일 참여자로 정규화합니다.
 */
function dedupeRoomMemberRows(
  rows: InternalMessengerMemberRow[]
): InternalMessengerMemberRow[] {
  const byInstructor = new Map<string, InternalMessengerMemberRow>();
  for (const row of rows) {
    const id = String(row?.instructor_id || "").trim();
    if (!id) continue;
    const existing = byInstructor.get(id);
    if (!existing) {
      byInstructor.set(id, row);
      continue;
    }
    const existingMs = existing.last_read_at
      ? new Date(existing.last_read_at).getTime()
      : 0;
    const nextMs = row.last_read_at ? new Date(row.last_read_at).getTime() : 0;
    const safeExistingMs = Number.isFinite(existingMs) ? existingMs : 0;
    const safeNextMs = Number.isFinite(nextMs) ? nextMs : 0;
    const mergedReadAt =
      safeNextMs > safeExistingMs
        ? row.last_read_at
        : existing.last_read_at || row.last_read_at || null;

    byInstructor.set(id, {
      ...existing,
      ...row,
      is_active: existing.is_active !== false || row.is_active !== false,
      last_read_at: mergedReadAt,
      instructor: unwrap(existing.instructor)
        ? existing.instructor
        : row.instructor,
    });
  }
  return Array.from(byInstructor.values());
}

/**
 * 학원/모바일 공통 메신저 접근 권한 판정 헬퍼
 * - 최고관리자(SUPER_ADMIN), 원장(ADMIN/PRINCIPAL), 본부(HQ/EXTERNAL_HQ) 계정은 기본 허용
 * - 일반 교직원은 tenant_role_permissions 의 'action_use_chat' 또는 '/messenger' 허용 여부 확인
 * - 권한 레코드 자체가 아직 생성되지 않은 신규 지점은 기본 허용
 */
export async function checkStaffMessengerPermission(params: {
  instId: string;
  role?: string | null;
  position?: string | null;
  tenantId?: string | null;
}): Promise<{
  canUseInternalChat: boolean;
  canUseParentChat: boolean;
  isHqWorkspaceUser: boolean;
  effectiveTenantId: string | null;
  effectiveTenantName: string;
  department: string;
}> {
  const { instId } = params;
  if (!instId) {
    return {
      canUseInternalChat: false,
      canUseParentChat: false,
      isHqWorkspaceUser: false,
      effectiveTenantId: null,
      effectiveTenantName: "",
      department: "",
    };
  }

  let role = String(params.role || "").trim().toUpperCase();
  let pos = String(params.position || "").trim();
  let tenantId = String(params.tenantId || "").trim() || null;
  let department = "";
  let tenantName = "";
  let tenantType = "";

  const { data: instRow } = await supabase
    .from("instructor")
    .select(
      "role, position, chat_position, department, tenant_id, status, academy_tenant(name, tenant_type)"
    )
    .eq("instructor_id", instId)
    .maybeSingle();

  if (instRow) {
    if (instRow.status === "퇴사" || instRow.status === "퇴직") {
      return {
        canUseInternalChat: false,
        canUseParentChat: false,
        isHqWorkspaceUser: false,
        effectiveTenantId: null,
        effectiveTenantName: "",
        department: "",
      };
    }
    role = String(instRow.role || role).trim().toUpperCase();
    pos = String(instRow.position || pos).trim();
    department = String(instRow.department || "").trim();
    if (!tenantId || tenantId === "hq") {
      tenantId = instRow.tenant_id ? String(instRow.tenant_id) : null;
    }
    const tObj = unwrap(instRow.academy_tenant as any);
    if (tObj) {
      tenantName = String(tObj.name || "").trim();
      tenantType = String(tObj.tenant_type || "").trim().toUpperCase();
    }
  }

  if (tenantId && !tenantName) {
    const { data: tRow } = await supabase
      .from("academy_tenant")
      .select("name, tenant_type")
      .eq("tenant_id", tenantId)
      .maybeSingle();
    if (tRow) {
      tenantName = String(tRow.name || "").trim();
      tenantType = String(tRow.tenant_type || "").trim().toUpperCase();
    }
  }

  const isHqWorkspaceUser =
    tenantType === "HQ" ||
    tenantType === "EXTERNAL_HQ" ||
    isHqTenantName(tenantName);

  const isSuperOrOwner =
    role === "SUPER_ADMIN" ||
    role === "ADMIN" ||
    role === "PRINCIPAL" ||
    pos.includes("최고관리자") ||
    pos.includes("대장") ||
    (pos.includes("원장") && !pos.includes("부원장"));

  if (isSuperOrOwner || isHqWorkspaceUser || role === "GUEST") {
    return {
      canUseInternalChat: true,
      canUseParentChat: !isHqWorkspaceUser || role === "SUPER_ADMIN",
      isHqWorkspaceUser,
      effectiveTenantId: tenantId,
      effectiveTenantName: tenantName,
      department,
    };
  }

  if (role && tenantId) {
    const { data: permData } = await supabase
      .from("tenant_role_permissions")
      .select("allowed_menus")
      .eq("tenant_id", tenantId)
      .eq("role_name", role)
      .maybeSingle();

    if (permData && Array.isArray(permData.allowed_menus)) {
      const allowed = permData.allowed_menus.includes("action_use_chat") ||
        permData.allowed_menus.includes("/messenger");
      return {
        canUseInternalChat: allowed,
        canUseParentChat: allowed,
        isHqWorkspaceUser: false,
        effectiveTenantId: tenantId,
        effectiveTenantName: tenantName,
        department,
      };
    }
  }

  return {
    canUseInternalChat: true,
    canUseParentChat: !isHqWorkspaceUser,
    isHqWorkspaceUser,
    effectiveTenantId: tenantId,
    effectiveTenantName: tenantName,
    department,
  };
}

function shouldHideDirectoryEntry(
  inst: any,
  callerIsIt: boolean,
  callerIsPlatformSuper = false
): boolean {
  if (!inst) return true;
  if (callerIsPlatformSuper) {
    const rawSt = String(inst.status || "").trim();
    const wkSt = String(inst.work_status || "").trim();
    if (
      rawSt === "퇴사" ||
      rawSt === "퇴직" ||
      rawSt === "가입대기" ||
      wkSt === "퇴직" ||
      wkSt === "가입대기"
    ) {
      return true;
    }
    return false;
  }
  const tName = String(unwrap(inst.academy_tenant)?.name || "").trim();
  const isHqT = Boolean(inst.is_hq_tenant) || isHqTenantName(tName);
  const targetIsIt =
    Boolean(inst.is_it_strategy) || isItStrategyDept(inst.department);

  const isExplicitGhost = isHqT
    ? Boolean(inst.is_explicit_ghost || inst.is_ghost)
    : !targetIsIt && Boolean(inst.is_explicit_ghost || inst.is_ghost);

  if (
    isInactiveForMessengerOrg({
      instStatus: inst.status,
      workStatus: inst.work_status,
      isExplicitGhost,
    })
  ) {
    return true;
  }

  if (
    shouldHideAcademyItStrategyInOrg({
      isHqTenant: isHqT,
      isTargetItStrategy: targetIsIt,
      viewerIsItStrategy: callerIsIt,
    })
  ) {
    return true;
  }

  if (callerIsIt && targetIsIt) {
    return false;
  }

  if (inst.is_dev_super_admin) return true;
  const posCombined = `${inst.position || ""} ${inst.chat_position || ""}`;
  if (/최고관리자|수퍼어드민|개발자|대장/.test(posCombined)) return true;
  const roleUpper = String(inst.role || "").toUpperCase();
  if (
    !isHqT &&
    roleUpper === "SUPER_ADMIN" &&
    !String(inst.position || "").includes("원장")
  ) {
    return true;
  }
  return false;
}

export function useInternalMessengerEngine({
  instId,
  instName = "구성원",
  myTenantId = null,
  myMember = null,
  externalHqMembers,
  externalOrgNodes,
  externalCanPromoteTeamHub = false,
  isSurfaceOpen = true,
  enabled = true,
  defaultView = "list",
  initialRoomId = null,
  enableSessionRoomHandoff = false,
  enableAndroidNotificationDismiss = false,
  onUnreadCountChange,
  onIncomingBackgroundMessage,
}: UseInternalMessengerOptions) {
  const [activeView, setActiveView] = useState<"list" | "room" | "new">(
    defaultView
  );
  const [rooms, setRooms] = useState<InternalMessengerRoomItem[]>([]);
  const [loadingRooms, setLoadingRooms] = useState(false);

  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [activeRoomName, setActiveRoomName] = useState("");
  const [messages, setMessages] = useState<InternalMessengerMessage[]>([]);
  const [roomMembers, setRoomMembers] = useState<InternalMessengerMemberRow[]>(
    []
  );
  const [unreadCount, setUnreadCount] = useState(0);

  // 입력창 / 답장 / 첨부 / 검색 / @멘션 상태
  const [chatInput, setChatInput] = useState("");
  const [replyTarget, setReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [isFileDragging, setIsFileDragging] = useState(false);
  const [typingStaffName, setTypingStaffName] = useState<string | null>(null);
  const [msgSearchOpen, setMsgSearchOpen] = useState(false);
  const [msgSearchQuery, setMsgSearchQuery] = useState("");
  const [mentionState, setMentionState] = useState<{
    open: boolean;
    startIdx: number;
    query: string;
    cursor: number;
  }>({ open: false, startIdx: -1, query: "", cursor: 0 });

  // 조직도 · 새 대화 선택 상태
  const [allInstructors, setAllInstructors] = useState<any[]>([]);
  const [branchOrgCharts, setBranchOrgCharts] = useState<AcademyOrgChartMap>(
    {}
  );
  const [fetchedHqMembers, setFetchedHqMembers] = useState<HqMember[]>([]);
  const [fetchedOrgNodes, setFetchedOrgNodes] =
    useState<HqOrgChartNode[] | null>(null);
  const [viewerIsItStrategy, setViewerIsItStrategy] = useState<
    boolean | undefined
  >(undefined);
  const [preferredTenantName, setPreferredTenantName] = useState("");
  const [myDeptName, setMyDeptName] = useState("");
  const [isDirLoading, setIsDirLoading] = useState(false);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [selectedInstIds, setSelectedInstIds] = useState<string[]>([]);

  // 방 공지 · 팀 허브 · 중요메시지 · 상단고정 · 순서 메타
  const [pinnedByRoom, setPinnedByRoom] = useState<Record<string, string>>({});
  const [teamHubIds, setTeamHubIds] = useState<string[]>([]);
  const [noticeHistoryByRoom, setNoticeHistoryByRoom] = useState<
    Record<string, HqChatNoticeHistoryItem[]>
  >({});
  const [importantByRoom, setImportantByRoom] = useState<
    Record<string, HqChatImportantItem[]>
  >({});
  const [userPrefs, setUserPrefs] = useState<HqChatUserRoomPrefs>(
    EMPTY_USER_ROOM_PREFS
  );
  const [serverCanPromote, setServerCanPromote] = useState(false);
  const [teamHubTab, setTeamHubTab] = useState<TeamHubTabKey>("MEMBERS");
  const [noticeModalOpen, setNoticeModalOpen] = useState(false);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);

  // Refs
  const activeRoomIdRef = useRef<string | null>(null);
  const activeViewRef = useRef<"list" | "room" | "new">(defaultView);
  const surfaceOpenRef = useRef<boolean>(isSurfaceOpen);
  const activeChannelRef = useRef<RealtimeChannel | null>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragDepthRef = useRef(0);
  const initialRoomAppliedRef = useRef<string | null>(null);
  const onUnreadChangeRef = useRef(onUnreadCountChange);
  const onBgMsgRef = useRef(onIncomingBackgroundMessage);

  useEffect(() => {
    activeRoomIdRef.current = activeRoomId;
  }, [activeRoomId]);
  useEffect(() => {
    activeViewRef.current = activeView;
  }, [activeView]);
  useEffect(() => {
    surfaceOpenRef.current = isSurfaceOpen;
  }, [isSurfaceOpen]);
  useEffect(() => {
    onUnreadChangeRef.current = onUnreadCountChange;
  }, [onUnreadCountChange]);
  useEffect(() => {
    onBgMsgRef.current = onIncomingBackgroundMessage;
  }, [onIncomingBackgroundMessage]);

  const isRoomActivelyViewed = useCallback((roomId?: string | null) => {
    if (!roomId) return false;
    return (
      surfaceOpenRef.current &&
      activeViewRef.current === "room" &&
      isChatRoomVisibleOnScreen() &&
      String(activeRoomIdRef.current) === String(roomId)
    );
  }, []);

  useSyncActiveChatRoomForPush(
    activeView === "room" ? activeRoomId : null,
    Boolean(enabled && isSurfaceOpen && activeView === "room" && activeRoomId)
  );

  const hqMembers = useMemo(
    () =>
      externalHqMembers && externalHqMembers.length > 0
        ? externalHqMembers
        : fetchedHqMembers,
    [externalHqMembers, fetchedHqMembers]
  );

  const orgNodes = useMemo(
    () =>
      externalOrgNodes && externalOrgNodes.length > 0
        ? externalOrgNodes
        : fetchedOrgNodes,
    [externalOrgNodes, fetchedOrgNodes]
  );

  const viewerIsSuperAdmin = Boolean(
    myMember?.rank_code === "SUPER_ADMIN" || (myMember?.rank_level ?? 0) >= 6
  );

  const hiddenOrgNames = useMemo(
    () =>
      viewerIsSuperAdmin
        ? new Set<string>()
        : resolveHiddenOrgNodeInfo(orgNodes).hiddenOrgNames,
    [orgNodes, viewerIsSuperAdmin]
  );

  // 학원 메신저(플로팅 · 전체화면 · 모바일)가 열릴 때 숨김 부서 정보가 비어 있으면 즉시 동기화
  useEffect(() => {
    if (
      enabled &&
      isSurfaceOpen &&
      instId &&
      (!externalOrgNodes || externalOrgNodes.length === 0) &&
      !fetchedOrgNodes
    ) {
      void loadDirectory();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [enabled, isSurfaceOpen, instId]);

  const canPromoteTeamHub =
    serverCanPromote ||
    externalCanPromoteTeamHub ||
    (myMember?.rank_level ?? 0) >= 4;

  // 1. 메신저 허브 메타 로드 (/api/hq/messenger)
  const loadMessengerMeta = useCallback(async () => {
    if (!instId || !enabled) return;
    try {
      const rawLocal = localStorage.getItem(ROOM_PINS_STORAGE_KEY);
      if (rawLocal) {
        const parsed = JSON.parse(rawLocal);
        if (parsed && typeof parsed === "object") {
          setPinnedByRoom((prev) => ({ ...parsed, ...prev }));
        }
      }
    } catch {
      // ignore storage error
    }

    try {
      const res = await hqFetch<{
        success: boolean;
        data?: Partial<HqMessengerMetaPayload>;
      }>("/api/hq/messenger");
      const d = res?.data;
      if (!d) return;
      if (d.pinsByRoom) {
        setPinnedByRoom((prev) => {
          const merged = { ...prev, ...d.pinsByRoom! };
          try {
            localStorage.setItem(ROOM_PINS_STORAGE_KEY, JSON.stringify(merged));
          } catch {
            // ignore
          }
          return merged;
        });
      }
      if (Array.isArray(d.teamHubIds)) setTeamHubIds(d.teamHubIds.map(String));
      if (d.noticeHistoryByRoom) setNoticeHistoryByRoom(d.noticeHistoryByRoom);
      if (d.importantByRoom) setImportantByRoom(d.importantByRoom);
      if (d.userPrefs) setUserPrefs(d.userPrefs);
      if (typeof d.canPromoteTeamHub === "boolean") {
        setServerCanPromote(d.canPromoteTeamHub);
      }
    } catch {
      // ignore
    }
  }, [instId, enabled]);

  const preferServerApiRef = useRef(false);

  const canQueryChatDirect = useCallback(async (): Promise<boolean> => {
    if (preferServerApiRef.current) return false;
    return await hasValidSupabaseUserSession();
  }, []);

  // 2. 배치 쿼리 기반 대화방 목록 로더 (클라이언트 anon 42501 차단 + 서버 API 자동 폴백)
  const loadRooms = useCallback(async () => {
    if (!instId || !enabled) return;
    setLoadingRooms(true);
    try {
      let rawMembers: any[] = [];
      let msgsResData: InternalMessengerMessage[] = [];
      let peersResData: any[] = [];
      let loadedViaDirect = false;

      if (await canQueryChatDirect()) {
        const { data: memberRows, error: mErr } = await supabase
          .from("internal_chat_member")
          .select(
            "room_id, custom_title, last_read_at, internal_chat_room(title, room_type, created_at)"
          )
          .eq("instructor_id", instId)
          .or("is_active.eq.true,is_active.is.null");

        if (mErr) {
          if (mErr.code === "42501") {
            preferServerApiRef.current = true;
          }
        } else {
          loadedViaDirect = true;
          rawMembers = (memberRows || []) as any[];
          if (rawMembers.length > 0) {
            const roomIds = rawMembers.map((r) => String(r.room_id));
            const directRoomIds = rawMembers
              .filter(
                (r) =>
                  String(
                    unwrap(r.internal_chat_room)?.room_type || ""
                  ).toUpperCase() === "DIRECT"
              )
              .map((r) => String(r.room_id));

            const [mRes, pRes] = await Promise.all([
              supabase
                .from("internal_chat_message")
                .select("message_id, room_id, sender_id, content, created_at")
                .in("room_id", roomIds)
                .order("created_at", { ascending: false })
                .limit(Math.min(2500, Math.max(400, roomIds.length * 60))),
              directRoomIds.length > 0
                ? supabase
                    .from("internal_chat_member")
                    .select(
                      "room_id, instructor_id, instructor(instructor_id, name, position, chat_position, profile_image_url)"
                    )
                    .in("room_id", directRoomIds)
                    .neq("instructor_id", instId)
                : Promise.resolve({ data: [] as any[] }),
            ]);
            msgsResData = (mRes.data || []) as InternalMessengerMessage[];
            peersResData = (pRes.data || []) as any[];
          }
        }
      }

      if (!loadedViaDirect) {
        const srvRes = await hqFetch<{
          success: boolean;
          data?: {
            memberRows?: any[];
            msgsData?: InternalMessengerMessage[];
            peersData?: any[];
          };
        }>("/api/hq/messenger", {
          method: "POST",
          body: { action: "LIST_ROOMS" },
        }).catch(() => null);

        if (!srvRes?.success || !srvRes.data) {
          return;
        }
        rawMembers = srvRes.data.memberRows || [];
        msgsResData = srvRes.data.msgsData || [];
        peersResData = srvRes.data.peersData || [];
      }

      if (rawMembers.length === 0) {
        setRooms([]);
        setUnreadCount(0);
        onUnreadChangeRef.current?.(0);
        return;
      }

      const msgsRes = { data: msgsResData };
      const peersRes = { data: peersResData };

      const msgsByRoom = new Map<string, InternalMessengerMessage[]>();
      ((msgsRes.data || []) as InternalMessengerMessage[]).forEach((m) => {
        const rid = String(m.room_id);
        const bucket = msgsByRoom.get(rid);
        if (bucket) bucket.push(m);
        else msgsByRoom.set(rid, [m]);
      });

      const peerByRoom = new Map<string, any>();
      ((peersRes.data || []) as any[]).forEach((p) => {
        const rid = String(p.room_id);
        if (!peerByRoom.has(rid)) {
          peerByRoom.set(rid, unwrap(p.instructor));
        }
      });

      // 동일 room_id 에 중복 멤버십 행이 있을 경우 최신 last_read_at 기준으로 병합
      const dedupedMyMembersMap = new Map<string, any>();
      for (const r of rawMembers) {
        const rid = String(r?.room_id || "");
        if (!rid) continue;
        const prev = dedupedMyMembersMap.get(rid);
        if (!prev) {
          dedupedMyMembersMap.set(rid, r);
          continue;
        }
        const prevMs = prev.last_read_at
          ? new Date(prev.last_read_at).getTime()
          : 0;
        const curMs = r.last_read_at ? new Date(r.last_read_at).getTime() : 0;
        const latestRead =
          (Number.isFinite(curMs) ? curMs : 0) >
          (Number.isFinite(prevMs) ? prevMs : 0)
            ? r.last_read_at
            : prev.last_read_at || r.last_read_at || null;
        dedupedMyMembersMap.set(rid, {
          ...prev,
          ...r,
          custom_title: r.custom_title || prev.custom_title || null,
          last_read_at: latestRead,
          internal_chat_room:
            unwrap(prev.internal_chat_room) ? prev.internal_chat_room : r.internal_chat_room,
        });
      }
      const uniqueMyMembers = Array.from(dedupedMyMembersMap.values());

      let totalUnread = 0;
      const readRoomIdsForAndroid: Array<{ roomId: string; roomName?: string }> = [];

      const enriched: InternalMessengerRoomItem[] = uniqueMyMembers.map((r) => {
        const rid = String(r.room_id);
        const roomMeta = unwrap(r.internal_chat_room) as
          | InternalMessengerRoomMeta
          | undefined;
        const roomMsgs = msgsByRoom.get(rid) || [];
        const latestMsg = roomMsgs.length > 0 ? roomMsgs[0] : null;

        let displayTitle =
          String(r.custom_title || "").trim() ||
          String(roomMeta?.title || "").trim() ||
          "대화방";
        let displayAvatar: string | null = null;

        if (String(roomMeta?.room_type || "").toUpperCase() === "DIRECT") {
          const peer = peerByRoom.get(rid);
          if (peer) {
            if (!r.custom_title) {
              displayTitle = `${peer.name} ${
                peer.chat_position || peer.position || "님"
              }`;
            }
            displayAvatar = resolveStoragePublicUrl(peer.profile_image_url);
          }
        }

        const activelyViewing = isRoomActivelyViewed(rid);
        const lastReadMs = new Date(
          r.last_read_at || "1970-01-01T00:00:00Z"
        ).getTime();

        const unread = activelyViewing
          ? 0
          : roomMsgs.filter(
              (m) =>
                String(m.sender_id) !== String(instId) &&
                !isSystemChatMessage(m.content) &&
                new Date(m.created_at).getTime() > lastReadMs
            ).length;

        totalUnread += unread;
        if (unread === 0) {
          readRoomIdsForAndroid.push({ roomId: rid, roomName: displayTitle });
        }

        return {
          room_id: rid,
          custom_title: r.custom_title || null,
          last_read_at: r.last_read_at || null,
          internal_chat_room: roomMeta || null,
          displayTitle,
          displayAvatar,
          unreadCount: unread,
          latestMsg,
        };
      });

      enriched.sort((a, b) => {
        const aTime = a.latestMsg
          ? new Date(a.latestMsg.created_at).getTime()
          : new Date(a.internal_chat_room?.created_at || 0).getTime();
        const bTime = b.latestMsg
          ? new Date(b.latestMsg.created_at).getTime()
          : new Date(b.internal_chat_room?.created_at || 0).getTime();
        return bTime - aTime;
      });

      setRooms(enriched);
      if (activeRoomIdRef.current) {
        const matched = enriched.find(
          (r) => String(r.room_id) === String(activeRoomIdRef.current)
        );
        if (matched?.displayTitle) {
          setActiveRoomName(matched.displayTitle);
        }
      }
      setUnreadCount(totalUnread);
      onUnreadChangeRef.current?.(totalUnread);

      if (enableAndroidNotificationDismiss && readRoomIdsForAndroid.length > 0) {
        dismissReadChatRoomsNotifications(readRoomIdsForAndroid);
      }
    } catch {
      // ignore
    } finally {
      setLoadingRooms(false);
    }
  }, [
    instId,
    enabled,
    canQueryChatDirect,
    isRoomActivelyViewed,
    enableAndroidNotificationDismiss,
  ]);

  // 3. 법인 그룹 격리가 적용된 통합 조직도 로더 (/api/chat/org-directory)
  const loadDirectory = useCallback(async () => {
    if (!instId || !enabled) return;
    setIsDirLoading(true);
    try {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const res = await fetch("/api/chat/org-directory", {
        cache: "no-store",
        headers: session?.access_token
          ? { Authorization: `Bearer ${session.access_token}` }
          : undefined,
      });
      if (!res.ok) return;
      const json = await res.json();
      if (!json?.success || !json.data) return;

      const tenantsList: Array<{
        tenant_id: string;
        name: string;
        is_hq: boolean;
      }> = json.data.tenants || [];
      const rawInstructors: any[] = json.data.instructors || [];
      const rawHqMembers: HqMember[] = json.data.hqMembers || [];
      const rawOrgNodes: HqOrgChartNode[] | null = json.data.orgNodes || null;

      const rawMe = rawInstructors.find(
        (i) => String(i.instructor_id) === String(instId)
      );
      const myAssignedOrgs = myMember?.profile_extra?.org_assignments;
      const callerIsIt =
        typeof json.data.callerIsItStrategy === "boolean"
          ? json.data.callerIsItStrategy
          : Boolean(
              rawMe?.is_it_strategy ||
                isItStrategyMember({
                  instDept: rawMe?.department,
                  hqDept: myMember?.department,
                  orgAssignments: myAssignedOrgs,
                })
            );

      const callerIsPlatformSuper = Boolean(
        json.data.callerIsPlatformSuper ||
          myMember?.rank_code === "SUPER_ADMIN" ||
          (myMember?.rank_level ?? 0) >= 6
      );

      const visibleInstructors = rawInstructors.filter(
        (inst) =>
          !shouldHideDirectoryEntry(inst, callerIsIt, callerIsPlatformSuper)
      );
      const visibleHqMembers = rawHqMembers.filter((m) => {
        if (callerIsPlatformSuper) {
          return m.work_status !== "퇴직" && m.work_status !== "가입대기";
        }
        if (
          isInactiveForMessengerOrg({
            workStatus: m.work_status,
            isGhost: m.is_ghost,
          })
        ) {
          return false;
        }
        if (
          callerIsIt &&
          isItStrategyMember({
            hqDept: m.department,
            orgAssignments: m.profile_extra?.org_assignments,
          })
        ) {
          return true;
        }
        return m.rank_code !== "SUPER_ADMIN";
      });

      const localTid = String(
        myTenantId ||
          (typeof window !== "undefined"
            ? localStorage.getItem("logica_tenant_id") || ""
            : "")
      ).trim();
      const localTenantObj = tenantsList.find(
        (t) => String(t.tenant_id) === localTid
      );
      const meTenantObj = rawMe?.tenant_id
        ? tenantsList.find(
            (t) => String(t.tenant_id) === String(rawMe.tenant_id)
          )
        : undefined;

      if (localTenantObj && !localTenantObj.is_hq) {
        setPreferredTenantName(localTenantObj.name.trim());
      } else if (meTenantObj && !meTenantObj.is_hq) {
        setPreferredTenantName(meTenantObj.name.trim());
      } else {
        setPreferredTenantName("");
      }

      if (myMember?.department) {
        setMyDeptName(myMember.department);
      } else if (rawMe?.department) {
        setMyDeptName(String(rawMe.department).trim());
      }

      setViewerIsItStrategy(callerIsIt);
      setFetchedHqMembers(visibleHqMembers);
      setFetchedOrgNodes(rawOrgNodes);
      setBranchOrgCharts(json.data.branchOrgCharts || {});
      setAllInstructors(visibleInstructors);
    } catch {
      // ignore
    } finally {
      setIsDirLoading(false);
    }
  }, [instId, enabled, myMember, myTenantId]);

  // 4. 대화방 열기 & 방별 브로드캐스트 채널 구독
  const openRoom = useCallback(
    async (roomId: string, roomName?: string) => {
      if (!roomId || !instId) return;
      const resolvedName =
        roomName ||
        rooms.find((r) => String(r.room_id) === String(roomId))?.displayTitle ||
        "대화방";

      setActiveRoomId(roomId);
      setActiveRoomName(resolvedName);
      setActiveView("room");
      setMsgSearchOpen(false);
      setMsgSearchQuery("");
      setMessages([]);
      setReplyTarget(null);
      setNoticeModalOpen(false);
      setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });

      setUnreadCount((prev) => {
        const next = Math.max(
          0,
          prev -
            (rooms.find((r) => String(r.room_id) === String(roomId))
              ?.unreadCount || 0)
        );
        onUnreadChangeRef.current?.(next);
        return next;
      });
      setRooms((prev) =>
        prev.map((r) =>
          String(r.room_id) === String(roomId) ? { ...r, unreadCount: 0 } : r
        )
      );

      if (enableAndroidNotificationDismiss) {
        dismissDeliveredChatRoomNotifications(roomId);
      }

      if (teamHubIds.includes(String(roomId))) {
        setTeamHubTab("FILES");
      }

      if (activeChannelRef.current) {
        supabase.removeChannel(activeChannelRef.current);
        activeChannelRef.current = null;
      }
      const roomChannelName = `staff_room_${roomId}`;
      supabase.getChannels().forEach((ch) => {
        if (ch.topic.includes(roomChannelName)) {
          supabase.removeChannel(ch);
        }
      });

      activeChannelRef.current = supabase
        .channel(roomChannelName, { config: { broadcast: { self: false } } })
        .on("broadcast", { event: "typing" }, (payload: any) => {
          const p = payload?.payload;
          if (p?.sender_id && String(p.sender_id) !== String(instId)) {
            setTypingStaffName(p.sender_name || "상대방");
            if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
            typingTimerRef.current = setTimeout(
              () => setTypingStaffName(null),
              3000
            );
          }
        })
        .on("broadcast", { event: "pin_updated" }, (payload: any) => {
          const p = payload?.payload;
          if (!p?.room_id) return;
          const rId = String(p.room_id);
          const cleanText = String(p.text || "").trim();
          setPinnedByRoom((prev) => {
            const next = { ...prev };
            if (cleanText) next[rId] = cleanText;
            else delete next[rId];
            try {
              localStorage.setItem(ROOM_PINS_STORAGE_KEY, JSON.stringify(next));
            } catch {
              // ignore
            }
            return next;
          });
          const hist = p.noticeHistory || p.history;
          if (Array.isArray(hist)) {
            setNoticeHistoryByRoom((prev) => ({ ...prev, [rId]: hist }));
          }
        })
        .on("broadcast", { event: "team_hub_updated" }, (payload: any) => {
          const p = payload?.payload;
          if (Array.isArray(p?.teamHubIds)) {
            setTeamHubIds(p.teamHubIds.map(String));
          } else {
            void loadMessengerMeta();
          }
        })
        .on("broadcast", { event: "important_updated" }, (payload: any) => {
          const p = payload?.payload;
          if (p?.room_id && Array.isArray(p.list)) {
            setImportantByRoom((prev) => ({
              ...prev,
              [String(p.room_id)]: p.list,
            }));
          }
        })
        .on("broadcast", { event: "room_renamed" }, (payload: any) => {
          const p = payload?.payload;
          if (
            p?.room_id &&
            p.title &&
            String(p.room_id) === String(activeRoomIdRef.current)
          ) {
            setActiveRoomName(String(p.title));
            void loadRooms();
          }
        })
        .on("broadcast", { event: "message_deleted" }, (payload: any) => {
          const p = payload?.payload;
          if (!p?.message_id) return;
          const delId = String(p.message_id);
          setMessages((prev) =>
            prev.filter((m) => String(m.message_id) !== delId)
          );
          setReplyTarget((prev) =>
            prev && String(prev.id) === delId ? null : prev
          );
          if (p.room_id && Array.isArray(p.importantList)) {
            setImportantByRoom((prev) => ({
              ...prev,
              [String(p.room_id)]: p.importantList,
            }));
          }
          void loadRooms();
        })
        .on("broadcast", { event: "room_read" }, (payload: any) => {
          const p = payload?.payload;
          if (
            p?.room_id &&
            p?.instructor_id &&
            p?.last_read_at &&
            String(p.room_id) === String(activeRoomIdRef.current)
          ) {
            setRoomMembers((prev) =>
              prev.map((m) =>
                String(m.instructor_id) === String(p.instructor_id)
                  ? { ...m, last_read_at: p.last_read_at }
                  : m
              )
            );
          }
        })
        .on("broadcast", { event: "member_left" }, (payload: any) => {
          const p = payload?.payload;
          if (
            p?.room_id &&
            p?.instructor_id &&
            String(p.room_id) === String(activeRoomIdRef.current)
          ) {
            setRoomMembers((prev) =>
              prev.map((m) =>
                String(m.instructor_id) === String(p.instructor_id)
                  ? { ...m, is_active: false }
                  : m
              )
            );
            if (p.leave_message) {
              setMessages((prev) =>
                mergeChatMessagesChronologically(prev, [p.leave_message])
              );
            }
            void loadRooms();
          }
        })
        .on("broadcast", { event: "members_invited" }, (payload: any) => {
          const p = payload?.payload;
          if (
            p?.room_id &&
            String(p.room_id) === String(activeRoomIdRef.current)
          ) {
            if (p.new_message) {
              setMessages((prev) =>
                mergeChatMessagesChronologically(prev, [p.new_message])
              );
            }
            void (async () => {
              if (await canQueryChatDirect()) {
                const { data, error } = await supabase
                  .from("internal_chat_member")
                  .select(
                    "instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, department, profile_image_url)"
                  )
                  .eq("room_id", roomId);
                if (!error && data && String(activeRoomIdRef.current) === String(roomId)) {
                  setRoomMembers(data as InternalMessengerMemberRow[]);
                  return;
                }
              }
              const ctxRes = await hqFetch<{
                success: boolean;
                data?: { members?: InternalMessengerMemberRow[] };
              }>("/api/hq/messenger", {
                method: "POST",
                body: { action: "GET_ROOM_CONTEXT", room_id: roomId, limit: 50 },
              }).catch(() => null);
              if (
                ctxRes?.data?.members &&
                String(activeRoomIdRef.current) === String(roomId)
              ) {
                setRoomMembers(ctxRes.data.members);
              }
            })();
            void loadRooms();
          }
        })
        .subscribe();

      try {
        const visibleNow = surfaceOpenRef.current && isChatRoomVisibleOnScreen();
        let latestMsgs: InternalMessengerMessage[] = [];
        let rawRoomMembers: InternalMessengerMemberRow[] = [];
        let readIso = new Date().toISOString();

        if (await canQueryChatDirect()) {
          const [mList, memRes] = await Promise.all([
            fetchLatestRoomMessages<InternalMessengerMessage>(roomId, 500),
            supabase
              .from("internal_chat_member")
              .select(
                "instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, department, profile_image_url)"
              )
              .eq("room_id", roomId),
          ]);
          if (memRes.error?.code === "42501") {
            preferServerApiRef.current = true;
          } else {
            latestMsgs = mList;
            rawRoomMembers = (memRes.data || []) as InternalMessengerMemberRow[];
            readIso = computeSafeReadIso(latestMsgs.map((m) => m.created_at));
            await supabase
              .from("internal_chat_member")
              .update(
                visibleNow
                  ? { last_read_at: readIso, is_active: true }
                  : { is_active: true }
              )
              .eq("room_id", roomId)
              .eq("instructor_id", instId);
          }
        }

        if (preferServerApiRef.current || (latestMsgs.length === 0 && rawRoomMembers.length === 0)) {
          const ctxRes = await hqFetch<{
            success: boolean;
            data?: {
              messages?: InternalMessengerMessage[];
              members?: InternalMessengerMemberRow[];
              readIso?: string;
            };
          }>("/api/hq/messenger", {
            method: "POST",
            body: {
              action: "GET_ROOM_CONTEXT",
              room_id: roomId,
              limit: 500,
              mark_read: visibleNow,
              activate_member: true,
            },
          }).catch(() => null);
          if (ctxRes?.data) {
            latestMsgs = ctxRes.data.messages || [];
            rawRoomMembers = ctxRes.data.members || [];
            readIso =
              ctxRes.data.readIso ||
              computeSafeReadIso(latestMsgs.map((m) => m.created_at));
          }
        }

        const syncedMembers = rawRoomMembers.map(
          (m) =>
            String(m.instructor_id) === String(instId)
              ? {
                  ...m,
                  is_active: true,
                  ...(visibleNow ? { last_read_at: readIso } : {}),
                }
              : m
        );

        if (String(activeRoomIdRef.current) === String(roomId)) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, latestMsgs)
          );
          setRoomMembers(syncedMembers);
        }

        if (visibleNow) {
          activeChannelRef.current?.send({
            type: "broadcast",
            event: "room_read",
            payload: {
              room_id: roomId,
              instructor_id: instId,
              last_read_at: readIso,
            },
          });
        }

        void loadRooms();
      } catch {
        // ignore
      }
    },
    [
      instId,
      rooms,
      teamHubIds,
      enableAndroidNotificationDismiss,
      loadMessengerMeta,
      loadRooms,
    ]
  );

  // 패널이 닫혀 있다가 열릴 때 현재 열려 있는 방 즉시 읽음 동기화
  useEffect(() => {
    if (!isSurfaceOpen || !enabled || !instId) return;
    if (activeView === "room" && activeRoomId) {
      const readIso = computeSafeReadIso(messages.map((m) => m.created_at));
      setRoomMembers((prev) =>
        prev.map((m) =>
          String(m.instructor_id) === String(instId)
            ? { ...m, last_read_at: readIso, is_active: true }
            : m
        )
      );
      void (async () => {
        if (await canQueryChatDirect()) {
          const { error } = await supabase
            .from("internal_chat_member")
            .update({ last_read_at: readIso, is_active: true })
            .eq("room_id", activeRoomId)
            .eq("instructor_id", instId);
          if (error?.code === "42501") {
            preferServerApiRef.current = true;
          }
        }
        if (preferServerApiRef.current || !(await hasValidSupabaseUserSession())) {
          await hqFetch("/api/hq/messenger", {
            method: "POST",
            body: {
              action: "MARK_READ",
              room_id: activeRoomId,
              last_read_at: readIso,
              is_active: true,
            },
          }).catch(() => {});
        }
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "room_read",
          payload: {
            room_id: activeRoomId,
            instructor_id: instId,
            last_read_at: readIso,
          },
        });
        void loadRooms();
      })();
    } else {
      void loadRooms();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSurfaceOpen]);

  // 화면 포커스/재연결 시 현재 방 동기화
  useEffect(() => {
    if (!instId || !enabled) return;

    const syncCurrentRoom = async () => {
      const rId = activeRoomIdRef.current;
      if (!rId || activeViewRef.current !== "room") {
        void loadRooms();
        return;
      }
      const activelyViewed = isRoomActivelyViewed(rId);
      let latestMsgs: InternalMessengerMessage[] = [];
      let syncedMembers: InternalMessengerMemberRow[] = [];

      if (await canQueryChatDirect()) {
        const [mList, memRes] = await Promise.all([
          fetchLatestRoomMessages<InternalMessengerMessage>(rId, 500),
          supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, department, profile_image_url)"
            )
            .eq("room_id", rId),
        ]);
        if (memRes.error?.code === "42501") {
          preferServerApiRef.current = true;
        } else {
          latestMsgs = mList;
          syncedMembers = (memRes.data || []) as InternalMessengerMemberRow[];
          if (activelyViewed) {
            const readIso = computeSafeReadIso(latestMsgs.map((m) => m.created_at));
            syncedMembers = syncedMembers.map((m) =>
              String(m.instructor_id) === String(instId)
                ? { ...m, last_read_at: readIso, is_active: true }
                : m
            );
            await supabase
              .from("internal_chat_member")
              .update({ last_read_at: readIso, is_active: true })
              .eq("room_id", rId)
              .eq("instructor_id", instId);
          }
        }
      } else {
        const ctxRes = await hqFetch<{
          success: boolean;
          data?: {
            messages?: InternalMessengerMessage[];
            members?: InternalMessengerMemberRow[];
          };
        }>("/api/hq/messenger", {
          method: "POST",
          body: {
            action: "GET_ROOM_CONTEXT",
            room_id: rId,
            limit: 500,
            mark_read: activelyViewed,
            activate_member: activelyViewed,
          },
        }).catch(() => null);
        if (ctxRes?.data) {
          latestMsgs = ctxRes.data.messages || [];
          const fallbackReadIso = computeSafeReadIso(
            latestMsgs.map((m) => m.created_at)
          );
          syncedMembers = (ctxRes.data.members || []).map((m) =>
            activelyViewed && String(m.instructor_id) === String(instId)
              ? { ...m, last_read_at: fallbackReadIso, is_active: true }
              : m
          );
        }
      }

      if (activelyViewed) {
        const readIso = computeSafeReadIso(latestMsgs.map((m) => m.created_at));
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "room_read",
          payload: {
            room_id: rId,
            instructor_id: instId,
            last_read_at: readIso,
          },
        });
      }
      if (String(activeRoomIdRef.current) === String(rId)) {
        setMessages((prev) =>
          mergeChatMessagesChronologically(prev, latestMsgs)
        );
        setRoomMembers(syncedMembers);
      }
      void loadRooms();
    };

    const onVisible = () => {
      if (isChatRoomVisibleOnScreen()) void syncCurrentRoom();
    };
    const onResumed = () => void syncCurrentRoom();

    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", onVisible);
    window.addEventListener("online", onResumed);
    window.addEventListener("logica:realtime-resumed", onResumed);

    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", onVisible);
      window.removeEventListener("online", onResumed);
      window.removeEventListener("logica:realtime-resumed", onResumed);
    };
  }, [instId, enabled, isRoomActivelyViewed, loadRooms]);

  // 초기 로드 + 글로벌 Realtime 구독 (internal_chat_message & internal_chat_member)
  useEffect(() => {
    if (!instId || !enabled) return;

    void loadMessengerMeta();
    void loadDirectory();
    void loadRooms();

    if (enableSessionRoomHandoff) {
      let handoffRoomId: string | null = null;
      let handoffRoomName = "";
      let handoffDraft = "";

      try {
        const rawHandoff = sessionStorage.getItem("hq_messenger_open_room");
        if (rawHandoff) {
          sessionStorage.removeItem("hq_messenger_open_room");
          const parsed = JSON.parse(rawHandoff);
          if (parsed?.roomId) {
            handoffRoomId = String(parsed.roomId);
            handoffRoomName = String(parsed.roomName || "");
            handoffDraft = String(parsed.draftText || "");
          }
        }
      } catch {
        // ignore
      }

      if (!handoffRoomId && initialRoomId) {
        handoffRoomId = initialRoomId;
      }

      if (handoffRoomId) {
        initialRoomAppliedRef.current = handoffRoomId;
        void openRoom(handoffRoomId, handoffRoomName || "대화방");
        if (handoffDraft) setChatInput(handoffDraft);
      }
    }

    const onOpenRoomEvent = (evt: Event) => {
      if (!enableSessionRoomHandoff) return;
      const custom = evt as CustomEvent<{
        roomId?: string;
        roomName?: string;
        draftText?: string;
      }>;
      const rId = custom.detail?.roomId;
      if (!rId) return;
      try {
        sessionStorage.removeItem("hq_messenger_open_room");
      } catch {
        // ignore
      }
      void openRoom(rId, custom.detail?.roomName || "대화방");
      if (custom.detail?.draftText) {
        setChatInput(custom.detail.draftText);
      }
    };
    if (enableSessionRoomHandoff) {
      window.addEventListener("hq:open-messenger-room", onOpenRoomEvent);
    }

    const unsubMsg = subscribePostgresChanges<InternalMessengerMessage>(
      { table: "internal_chat_message", events: ["INSERT", "DELETE"] },
      async (payload) => {
        if (payload.eventType === "DELETE") {
          const deletedId = String((payload.old as any)?.message_id || "");
          if (deletedId) {
            setMessages((prev) =>
              prev.filter((m) => String(m.message_id) !== deletedId)
            );
            setReplyTarget((prev) =>
              prev && String(prev.id) === deletedId ? null : prev
            );
          }
          void loadRooms();
          return;
        }

        const newMsg = payload.new;
        if (!newMsg) return;

        setTypingStaffName(null);
        const activelyViewing = isRoomActivelyViewed(newMsg.room_id);

        if (String(activeRoomIdRef.current) === String(newMsg.room_id)) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [newMsg])
          );
        }

        if (activelyViewing && String(newMsg.sender_id) !== String(instId)) {
          const readIso = computeSafeReadIso([newMsg.created_at]);
          setRoomMembers((prev) =>
            prev.map((m) =>
              String(m.instructor_id) === String(instId)
                ? { ...m, last_read_at: readIso, is_active: true }
                : m
            )
          );
          activeChannelRef.current?.send({
            type: "broadcast",
            event: "room_read",
            payload: {
              room_id: newMsg.room_id,
              instructor_id: instId,
              last_read_at: readIso,
            },
          });
          if (await canQueryChatDirect()) {
            await supabase
              .from("internal_chat_member")
              .update({ last_read_at: readIso })
              .eq("room_id", newMsg.room_id)
              .eq("instructor_id", instId);
          } else {
            await hqFetch("/api/hq/messenger", {
              method: "POST",
              body: {
                action: "MARK_READ",
                room_id: newMsg.room_id,
                last_read_at: readIso,
              },
            }).catch(() => {});
          }
          if (enableAndroidNotificationDismiss) {
            dismissDeliveredChatRoomNotifications(String(newMsg.room_id));
          }
        } else if (
          String(newMsg.sender_id) !== String(instId) &&
          !isSystemChatMessage(newMsg.content)
        ) {
          onBgMsgRef.current?.(newMsg);
        }

        await reactivateDirectRoomIfNeeded(
          String(newMsg.room_id),
          instId,
          newMsg.content
        );
        void loadRooms();
      }
    );

    const unsubMember = subscribePostgresChanges<InternalMessengerMemberRow>(
      { table: "internal_chat_member", events: ["INSERT", "UPDATE", "DELETE"] },
      (payload) => {
        if (payload.eventType === "UPDATE" && payload.new) {
          if (
            String(activeRoomIdRef.current) === String(payload.new.room_id)
          ) {
            setRoomMembers((prev) =>
              prev.map((m) =>
                String(m.instructor_id) === String(payload.new.instructor_id)
                  ? {
                      ...m,
                      last_read_at: payload.new.last_read_at,
                      ...(typeof payload.new.is_active === "boolean"
                        ? { is_active: payload.new.is_active }
                        : {}),
                    }
                  : m
              )
            );
          }
        } else if (
          (payload.eventType === "INSERT" || payload.eventType === "DELETE") &&
          activeRoomIdRef.current
        ) {
          const curId = activeRoomIdRef.current;
          void (async () => {
            if (await canQueryChatDirect()) {
              const { data, error } = await supabase
                .from("internal_chat_member")
                .select(
                  "instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, department, profile_image_url)"
                )
                .eq("room_id", curId);
              if (!error && data && String(activeRoomIdRef.current) === String(curId)) {
                setRoomMembers(data as InternalMessengerMemberRow[]);
                return;
              }
            }
            const ctxRes = await hqFetch<{
              success: boolean;
              data?: { members?: InternalMessengerMemberRow[] };
            }>("/api/hq/messenger", {
              method: "POST",
              body: { action: "GET_ROOM_CONTEXT", room_id: curId, limit: 50 },
            }).catch(() => null);
            if (
              ctxRes?.data?.members &&
              String(activeRoomIdRef.current) === String(curId)
            ) {
              setRoomMembers(ctxRes.data.members);
            }
          })();
        }
        void loadRooms();
      }
    );

    return () => {
      if (enableSessionRoomHandoff) {
        window.removeEventListener("hq:open-messenger-room", onOpenRoomEvent);
      }
      unsubMsg();
      unsubMember();
      if (activeChannelRef.current) {
        supabase.removeChannel(activeChannelRef.current);
        activeChannelRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId, enabled]);

  // URL room 파라미터 변경 시 자동 진입
  useEffect(() => {
    if (
      !initialRoomId ||
      !instId ||
      !enabled ||
      initialRoomAppliedRef.current === initialRoomId
    ) {
      return;
    }
    const found = rooms.find((r) => String(r.room_id) === String(initialRoomId));
    if (found || rooms.length > 0) {
      initialRoomAppliedRef.current = initialRoomId;
      void openRoom(initialRoomId, found?.displayTitle || "대화방");
    }
  }, [initialRoomId, instId, enabled, rooms, openRoom]);

  // 5. 1:1 대화 및 그룹 대화 개설
  const startDirectWith = useCallback(
    async (target: any) => {
      if (!target || !instId) return;
      const targetInstId = String(target.instructor_id || "");
      if (!targetInstId) return;
      const targetName = String(target.name || "구성원");
      const hm = hqMembers.find(
        (m) => String(m.instructor_id) === targetInstId
      );
      const targetPos =
        hm?.job_title ||
        target._displayPos ||
        target.chat_position ||
        target.position ||
        "님";

      try {
        if (!(await canQueryChatDirect())) {
          const desiredTitle =
            targetInstId === String(instId)
              ? `${targetName} (나)`
              : `${targetName} ${targetPos}`;
          const srv = await hqFetch<{
            success: boolean;
            data: { room_id: string; title: string };
          }>("/api/hq/messenger", {
            method: "POST",
            body: {
              action: "START_DIRECT",
              target_id: targetInstId,
              title: desiredTitle,
            },
          });
          if (srv?.data?.room_id) {
            setSelectedInstIds([]);
            await openRoom(srv.data.room_id, srv.data.title || desiredTitle);
          }
          return;
        }
        if (targetInstId === String(instId)) {
          const { data: myRooms } = await supabase
            .from("internal_chat_member")
            .select("room_id")
            .eq("instructor_id", instId);
          const myRoomIds = (myRooms || []).map((r: any) => r.room_id);
          if (myRoomIds.length > 0) {
            const { data: selfRoom } = await supabase
              .from("internal_chat_room")
              .select("room_id")
              .in("room_id", myRoomIds)
              .ilike("title", "%(나)%")
              .limit(1)
              .maybeSingle();
            if (selfRoom?.room_id) {
              await openRoom(selfRoom.room_id, `${targetName} (나)`);
              return;
            }
          }
          const selfTitle = `${targetName} (나)`;
          const { data: newRoom, error } = await supabase
            .from("internal_chat_room")
            .insert({
              room_type: "DIRECT",
              title: selfTitle,
              created_by: instId,
            })
            .select()
            .single();
          if (error) throw error;
          if (newRoom) {
            await supabase
              .from("internal_chat_member")
              .insert([{ room_id: newRoom.room_id, instructor_id: instId }]);
            await openRoom(newRoom.room_id, selfTitle);
          }
          return;
        }

        const { data: targetRooms } = await supabase
          .from("internal_chat_member")
          .select("room_id")
          .eq("instructor_id", targetInstId);
        let rId: string | null = null;
        if (targetRooms && targetRooms.length > 0) {
          const { data: common } = await supabase
            .from("internal_chat_member")
            .select("room_id, internal_chat_room!inner(room_type)")
            .eq("instructor_id", instId)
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
          const titleWithPos = `${targetName} ${targetPos}`;
          const { data: newRoom, error } = await supabase
            .from("internal_chat_room")
            .insert({
              room_type: "DIRECT",
              title: titleWithPos,
              created_by: instId,
            })
            .select()
            .single();
          if (error) throw error;
          if (newRoom) {
            rId = String(newRoom.room_id);
            const { error: memErr } = await supabase
              .from("internal_chat_member")
              .insert([
                { room_id: rId, instructor_id: instId },
                { room_id: rId, instructor_id: targetInstId },
              ]);
            if (memErr) throw memErr;
          }
        }

        if (rId) {
          setSelectedInstIds([]);
          await openRoom(rId, `${targetName} ${targetPos}`);
        }
      } catch (e: any) {
        alert(
          `대화방 생성 중 오류가 발생했습니다: ${String(e?.message || e)}`
        );
      }
    },
    [instId, hqMembers, openRoom]
  );

  const startGroupChat = useCallback(async () => {
    if (selectedInstIds.length === 0 || !instId) return;
    if (selectedInstIds.length === 1) {
      const target = allInstructors.find(
        (i: any) => String(i.instructor_id) === String(selectedInstIds[0])
      );
      if (target) await startDirectWith(target);
      return;
    }

    const existingTitles = collectExistingRoomTitles(rooms);
    const defaultTitle = resolveUniqueGroupRoomTitle(
      "새 그룹 대화방",
      existingTitles
    );
    const inputName = prompt("새 그룹 대화방 이름을 입력하세요.", defaultTitle);
    if (!inputName || !inputName.trim()) return;
    const roomName = resolveUniqueGroupRoomTitle(inputName, existingTitles);

    try {
      if (!(await canQueryChatDirect())) {
        const srv = await hqFetch<{
          success: boolean;
          data: { room_id: string; title: string };
        }>("/api/hq/messenger", {
          method: "POST",
          body: {
            action: "CREATE_GROUP",
            title: roomName,
            member_ids: selectedInstIds.map(String),
          },
        });
        if (srv?.data?.room_id) {
          setSelectedInstIds([]);
          await openRoom(String(srv.data.room_id), roomName);
        }
        return;
      }
      const { data: newRoom, error } = await supabase
        .from("internal_chat_room")
        .insert({ room_type: "GROUP", title: roomName, created_by: instId })
        .select()
        .single();
      if (error || !newRoom) throw error || new Error("방 생성 실패");

      const uniqueMemberIds = Array.from(
        new Set([...selectedInstIds.map(String), String(instId)])
      );
      const { error: memErr } = await supabase
        .from("internal_chat_member")
        .insert(
          uniqueMemberIds.map((uid) => ({
            room_id: newRoom.room_id,
            instructor_id: uid,
          }))
        );
      if (memErr) throw memErr;

      setSelectedInstIds([]);
      await openRoom(String(newRoom.room_id), roomName);
    } catch (e: any) {
      alert(`그룹 대화방 생성 실패: ${String(e?.message || e)}`);
    }
  }, [selectedInstIds, instId, allInstructors, rooms, startDirectWith, openRoom]);

  // 6. 메시지 전송 · 첨부 업로드 · 타이핑 브로드캐스트
  const emitTyping = useCallback(() => {
    if (!activeRoomId || !instId) return;
    activeChannelRef.current?.send({
      type: "broadcast",
      event: "typing",
      payload: {
        sender_id: instId,
        sender_name: instName,
      },
    });
  }, [activeRoomId, instId, instName]);

  const sendMessage = useCallback(async () => {
    const text = chatInput.trim();
    if (!text || !activeRoomId || !instId) return;
    const currentReply = replyTarget;
    setChatInput("");
    setReplyTarget(null);
    setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });

    const encodedContent = buildChatMessageContent({
      text,
      reply: currentReply,
    });

    try {
      let typedMsg: InternalMessengerMessage | null = null;
      if (await canQueryChatDirect()) {
        const { data: newMsg, error } = await supabase
          .from("internal_chat_message")
          .insert({
            room_id: activeRoomId,
            sender_id: instId,
            content: encodedContent,
          })
          .select()
          .single();
        if (error?.code === "42501") {
          preferServerApiRef.current = true;
        } else if (error) {
          throw error;
        } else if (newMsg) {
          typedMsg = newMsg as InternalMessengerMessage;
          const readIso = computeSafeReadIso([typedMsg.created_at]);
          await supabase
            .from("internal_chat_member")
            .update({ last_read_at: readIso })
            .eq("room_id", activeRoomId)
            .eq("instructor_id", instId);
        }
      }
      if (!typedMsg) {
        const srv = await hqFetch<{
          success: boolean;
          data: { message: InternalMessengerMessage };
        }>("/api/hq/messenger", {
          method: "POST",
          body: {
            action: "SEND_MESSAGE",
            room_id: activeRoomId,
            content: encodedContent,
          },
        });
        typedMsg = srv?.data?.message || null;
      }
      if (typedMsg) {
        const readIso = computeSafeReadIso([typedMsg.created_at]);
        setMessages((prev) =>
          mergeChatMessagesChronologically(prev, [typedMsg!])
        );
        setRoomMembers((prev) =>
          prev.map((m) =>
            String(m.instructor_id) === String(instId)
              ? { ...m, last_read_at: readIso, is_active: true }
              : m
          )
        );
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "room_read",
          payload: {
            room_id: activeRoomId,
            instructor_id: instId,
            last_read_at: readIso,
          },
        });
        hqFireAndForgetKeepalive("/api/hq/push", {
          action: "NOTIFY_CHAT_ROOM",
          room_id: activeRoomId,
          message_id: String(typedMsg.message_id),
          preview: getChatMessagePreview(encodedContent, 80),
        });
        void loadRooms();
      }
    } catch (e: any) {
      alert(`메시지 전송 오류: ${String(e?.message || e)}`);
    }
  }, [chatInput, activeRoomId, instId, replyTarget, loadRooms]);

  const uploadFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0 || !activeRoomId || !instId) return;
      const currentReply = replyTarget;
      const captionText = chatInput.trim();
      setUploadingFile(true);
      try {
        const uploadedCreatedAts: string[] = [];
        for (let i = 0; i < files.length; i += 1) {
          const file = files[i];
          const att = await uploadChatAttachmentFile(file, instId);
          const encoded = buildChatMessageContent({
            attachment: att,
            reply: i === 0 ? currentReply : null,
            text: i === 0 ? captionText : "",
          });
          let typedMsg: InternalMessengerMessage | null = null;
          if (await canQueryChatDirect()) {
            const { data: newMsg, error } = await supabase
              .from("internal_chat_message")
              .insert({
                room_id: activeRoomId,
                sender_id: instId,
                content: encoded,
              })
              .select()
              .single();
            if (error?.code === "42501") {
              preferServerApiRef.current = true;
            } else if (error) {
              throw error;
            } else if (newMsg) {
              typedMsg = newMsg as InternalMessengerMessage;
            }
          }
          if (!typedMsg) {
            const srv = await hqFetch<{
              success: boolean;
              data: { message: InternalMessengerMessage };
            }>("/api/hq/messenger", {
              method: "POST",
              body: {
                action: "SEND_MESSAGE",
                room_id: activeRoomId,
                content: encoded,
              },
            });
            typedMsg = srv?.data?.message || null;
          }
          if (typedMsg) {
            uploadedCreatedAts.push(typedMsg.created_at);
            setMessages((prev) =>
              mergeChatMessagesChronologically(prev, [typedMsg])
            );
            hqFireAndForgetKeepalive("/api/hq/push", {
              action: "NOTIFY_CHAT_ROOM",
              room_id: activeRoomId,
              message_id: String(typedMsg.message_id),
              preview: getChatMessagePreview(encoded, 80),
            });
          }
        }
        if (captionText) setChatInput("");
        if (currentReply) setReplyTarget(null);
        const safeUploadReadIso = computeSafeReadIso(uploadedCreatedAts);
        setRoomMembers((prev) =>
          prev.map((m) =>
            String(m.instructor_id) === String(instId)
              ? { ...m, last_read_at: safeUploadReadIso, is_active: true }
              : m
          )
        );
        if (await canQueryChatDirect()) {
          await supabase
            .from("internal_chat_member")
            .update({ last_read_at: safeUploadReadIso })
            .eq("room_id", activeRoomId)
            .eq("instructor_id", instId);
        } else {
          await hqFetch("/api/hq/messenger", {
            method: "POST",
            body: {
              action: "MARK_READ",
              room_id: activeRoomId,
              last_read_at: safeUploadReadIso,
            },
          }).catch(() => {});
        }
        void loadRooms();
      } catch (err: unknown) {
        alert(
          err instanceof Error
            ? err.message
            : "첨부파일 업로드 중 오류가 발생했습니다."
        );
      } finally {
        setUploadingFile(false);
      }
    },
    [activeRoomId, instId, replyTarget, chatInput, loadRooms]
  );

  // 드래그 앤 드롭 핸들러
  const hasDraggedFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types || []).includes("Files");

  const handleDragEnter = useCallback(
    (e: React.DragEvent) => {
      if (!activeRoomId || !hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current += 1;
      setIsFileDragging(true);
    },
    [activeRoomId]
  );

  const handleDragOver = useCallback(
    (e: React.DragEvent) => {
      if (!activeRoomId || !hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = "copy";
    },
    [activeRoomId]
  );

  const handleDragLeave = useCallback(
    (e: React.DragEvent) => {
      if (!activeRoomId || !hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setIsFileDragging(false);
    },
    [activeRoomId]
  );

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      if (!activeRoomId || !hasDraggedFiles(e)) return;
      e.preventDefault();
      e.stopPropagation();
      dragDepthRef.current = 0;
      setIsFileDragging(false);
      const dropped = Array.from(e.dataTransfer?.files || []);
      if (dropped.length > 0) await uploadFiles(dropped);
    },
    [activeRoomId, uploadFiles]
  );

  // 7. 공지 · 팀허브 · 중요메시지 · 방 고정 · 순서 · 이름변경 · 삭제 · 초대
  const saveRoomPin = useCallback(
    async (roomId: string, rawText: string, sourceMessageId?: string) => {
      const cleanText = getChatMessagePreview(rawText, 240);
      setPinnedByRoom((prev) => {
        const next = { ...prev };
        if (cleanText) next[roomId] = cleanText;
        else delete next[roomId];
        try {
          localStorage.setItem(ROOM_PINS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
        return next;
      });
      try {
        const res = await hqFetch<{
          success: boolean;
          data?: {
            text?: string;
            noticeHistory?: HqChatNoticeHistoryItem[];
            history?: HqChatNoticeHistoryItem[];
          };
        }>("/api/hq/messenger", {
          method: "POST",
          body: {
            action: "SET_PIN",
            room_id: roomId,
            text: cleanText,
            ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}),
          },
        });
        const hist = res?.data?.noticeHistory || res?.data?.history;
        if (Array.isArray(hist)) {
          setNoticeHistoryByRoom((prev) => ({ ...prev, [roomId]: hist }));
        }
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "pin_updated",
          payload: {
            room_id: roomId,
            text: cleanText,
            noticeHistory: hist,
            history: hist,
          },
        });
      } catch (err: unknown) {
        alert(err instanceof Error ? err.message : "공지 저장에 실패했습니다.");
      }
    },
    []
  );

  const deleteNoticeHistory = useCallback(
    async (roomId: string, noticeId: string) => {
      try {
        const res = await hqFetch<{
          success: boolean;
          data?: {
            text?: string;
            noticeHistory?: HqChatNoticeHistoryItem[];
            history?: HqChatNoticeHistoryItem[];
          };
        }>("/api/hq/messenger", {
          method: "POST",
          body: {
            action: "DELETE_NOTICE_HISTORY",
            room_id: roomId,
            notice_id: noticeId,
          },
        });
        const nextText = String(res?.data?.text || "").trim();
        const nextHist =
          res?.data?.noticeHistory || res?.data?.history || [];
        setPinnedByRoom((prev) => {
          const next = { ...prev };
          if (nextText) next[roomId] = nextText;
          else delete next[roomId];
          return next;
        });
        setNoticeHistoryByRoom((prev) => ({ ...prev, [roomId]: nextHist }));
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "pin_updated",
          payload: {
            room_id: roomId,
            text: nextText,
            noticeHistory: nextHist,
            history: nextHist,
          },
        });
      } catch (err: unknown) {
        alert(err instanceof Error ? err.message : "공지 삭제에 실패했습니다.");
      }
    },
    []
  );

  const toggleTeamHub = useCallback(
    async (roomId: string, enableHub: boolean) => {
      if (!canPromoteTeamHub) {
        alert(
          "팀 허브 격상 및 해제는 Lv.4 이상 임원 또는 최고관리자만 가능합니다."
        );
        return;
      }
      const confirmMsg = enableHub
        ? "이 그룹 대화방을 '🏛️ 팀 허브'로 격상하시겠습니까?\n대화방 목록 최상단에 고정되며 멤버·파일함·중요·공지이력·@멘션 기능이 열립니다."
        : "이 대화방의 '팀 허브' 지정을 해제하고 일반 그룹방으로 되돌리시겠습니까?";
      if (!confirm(confirmMsg)) return;

      try {
        const res = await hqFetch<{
          success: boolean;
          data?: { teamHubIds?: string[] };
        }>("/api/hq/messenger", {
          method: "POST",
          body: { action: "TOGGLE_TEAM_HUB", room_id: roomId, enabled: enableHub },
        });
        if (Array.isArray(res?.data?.teamHubIds)) {
          setTeamHubIds(res.data.teamHubIds.map(String));
          if (enableHub) setTeamHubTab("MEMBERS");
          activeChannelRef.current?.send({
            type: "broadcast",
            event: "team_hub_updated",
            payload: {
              room_id: roomId,
              enabled: enableHub,
              teamHubIds: res.data.teamHubIds,
            },
          });
        }
      } catch (err: unknown) {
        alert(
          err instanceof Error
            ? err.message
            : "팀 허브 설정 변경에 실패했습니다."
        );
      }
    },
    [canPromoteTeamHub]
  );

  const toggleImportantMessage = useCallback(
    async (
      roomId: string,
      item: {
        message_id: string;
        content: string;
        sender_id: string;
        sender_name: string;
        message_created_at: string;
      }
    ) => {
      try {
        const res = await hqFetch<{
          success: boolean;
          data?: { list?: HqChatImportantItem[] };
        }>("/api/hq/messenger", {
          method: "POST",
          body: { action: "TOGGLE_IMPORTANT", room_id: roomId, ...item },
        });
        if (Array.isArray(res?.data?.list)) {
          setImportantByRoom((prev) => ({ ...prev, [roomId]: res.data!.list! }));
          activeChannelRef.current?.send({
            type: "broadcast",
            event: "important_updated",
            payload: { room_id: roomId, list: res.data.list },
          });
        }
      } catch (err: unknown) {
        alert(
          err instanceof Error ? err.message : "중요 설정 변경에 실패했습니다."
        );
      }
    },
    []
  );

  const togglePinRoom = useCallback(async (roomId: string, pinned: boolean) => {
    setUserPrefs((prev) => ({
      ...prev,
      pinnedRoomIds: pinned
        ? Array.from(new Set([roomId, ...prev.pinnedRoomIds]))
        : prev.pinnedRoomIds.filter((id) => id !== roomId),
      pinnedOrder: pinned
        ? Array.from(new Set([roomId, ...prev.pinnedOrder]))
        : prev.pinnedOrder.filter((id) => id !== roomId),
    }));
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: { userPrefs?: HqChatUserRoomPrefs };
      }>("/api/hq/messenger", {
        method: "POST",
        body: { action: "TOGGLE_PIN_ROOM", room_id: roomId, pinned },
      });
      if (res?.data?.userPrefs) setUserPrefs(res.data.userPrefs);
    } catch {
      // ignore
    }
  }, []);

  const saveRoomOrder = useCallback(
    async (section: "TEAM_HUB" | "PINNED" | "NORMAL", order: string[]) => {
      setUserPrefs((prev) => ({
        ...prev,
        teamHubOrder: section === "TEAM_HUB" ? order : prev.teamHubOrder,
        pinnedOrder: section === "PINNED" ? order : prev.pinnedOrder,
        normalOrder: section === "NORMAL" ? order : prev.normalOrder,
      }));
      try {
        const res = await hqFetch<{
          success: boolean;
          data?: { userPrefs?: HqChatUserRoomPrefs };
        }>("/api/hq/messenger", {
          method: "POST",
          body: { action: "SAVE_ROOM_ORDER", section, order },
        });
        if (res?.data?.userPrefs) setUserPrefs(res.data.userPrefs);
      } catch {
        // ignore
      }
    },
    []
  );

  const renameActiveRoom = useCallback(async () => {
    if (!activeRoomId || !instId) return;
    const roomObj = rooms.find(
      (r) => String(r.room_id) === String(activeRoomId)
    );
    const isGroup =
      String(roomObj?.internal_chat_room?.room_type || "").toUpperCase() ===
        "GROUP" || teamHubIds.includes(String(activeRoomId));

    if (isGroup) {
      const nextName = prompt(
        "변경할 그룹 대화방 이름을 입력해 주세요:",
        activeRoomName
      );
      if (nextName === null) return;
      const trimmed = nextName.trim();
      if (!trimmed) return;
      try {
        const res = await hqFetch<{
          success: boolean;
          data: { room_id: string; title: string };
        }>("/api/hq/messenger", {
          method: "POST",
          body: {
            action: "RENAME_ROOM",
            room_id: activeRoomId,
            title: trimmed,
          },
        });
        const updatedTitle = res?.data?.title || trimmed;
        setActiveRoomName(updatedTitle);
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "room_renamed",
          payload: { room_id: activeRoomId, title: updatedTitle },
        });
        void loadRooms();
      } catch (err: unknown) {
        alert(err instanceof Error ? err.message : "이름 변경에 실패했습니다.");
      }
    } else {
      const nextCustom = prompt(
        "이 1:1 대화방의 나만의 별칭을 입력해 주세요.\n(빈칸으로 저장하면 상대방 원래 이름으로 복구됩니다.)",
        activeRoomName
      );
      if (nextCustom === null) return;
      try {
        if (await canQueryChatDirect()) {
          const { error } = await supabase
            .from("internal_chat_member")
            .update({ custom_title: nextCustom.trim() || null })
            .eq("room_id", activeRoomId)
            .eq("instructor_id", instId);
          if (error) throw error;
        } else {
          await hqFetch("/api/hq/messenger", {
            method: "POST",
            body: {
              action: "MARK_READ",
              room_id: activeRoomId,
              custom_title: nextCustom.trim() || null,
            },
          });
        }
        void loadRooms();
      } catch (e: any) {
        alert(`방 별칭 변경 실패: ${String(e?.message || e)}`);
      }
    }
  }, [activeRoomId, instId, rooms, teamHubIds, activeRoomName, loadRooms]);

  const deleteMessage = useCallback(
    async (roomId: string, messageId: string) => {
      if (!roomId || !messageId) return;
      if (
        !confirm(
          "이 메시지를 삭제하시겠습니까?\n삭제된 메시지(첨부파일 포함)는 모든 대화 상대에게서 삭제되며 복구할 수 없습니다."
        )
      ) {
        return;
      }
      try {
        const res = await hqFetch<{
          success: boolean;
          data?: {
            room_id: string;
            message_id: string;
            importantList?: HqChatImportantItem[];
          };
        }>("/api/hq/messenger", {
          method: "POST",
          body: {
            action: "DELETE_MESSAGE",
            room_id: roomId,
            message_id: messageId,
          },
        });
        setMessages((prev) =>
          prev.filter((m) => String(m.message_id) !== String(messageId))
        );
        setReplyTarget((prev) =>
          prev && String(prev.id) === String(messageId) ? null : prev
        );
        if (Array.isArray(res?.data?.importantList)) {
          setImportantByRoom((prev) => ({
            ...prev,
            [roomId]: res.data!.importantList!,
          }));
        }
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "message_deleted",
          payload: {
            room_id: roomId,
            message_id: messageId,
            importantList: res?.data?.importantList,
          },
        });
        void loadRooms();
      } catch (err: unknown) {
        alert(
          err instanceof Error
            ? err.message
            : "메시지 삭제 중 오류가 발생했습니다."
        );
      }
    },
    [loadRooms]
  );

  const leaveRoom = useCallback(
    async (roomId: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      if (!confirm("⚠️ 이 대화방을 목록에서 삭제(나가기) 하시겠습니까?")) {
        return;
      }
      try {
        const res = await hqFetch<{
          success: boolean;
          data?: {
            userPrefs?: HqChatUserRoomPrefs;
            leave_message?: InternalMessengerMessage | null;
          };
        }>("/api/hq/messenger", {
          method: "POST",
          body: { action: "LEAVE_ROOM", room_id: roomId },
        });
        if (res?.data?.userPrefs) setUserPrefs(res.data.userPrefs);
        if (String(activeRoomIdRef.current) === String(roomId)) {
          await activeChannelRef.current?.send({
            type: "broadcast",
            event: "member_left",
            payload: {
              room_id: roomId,
              instructor_id: instId,
              leave_message: res?.data?.leave_message || null,
            },
          });
          setActiveRoomId(null);
          setActiveView("list");
        }
        void loadRooms();
      } catch (err: unknown) {
        alert(
          err instanceof Error
            ? err.message
            : "대화방 나가기 중 오류가 발생했습니다."
        );
      }
    },
    [instId, loadRooms]
  );

  const handleMembersInvited = useCallback(
    async (result: InviteMembersResult) => {
      setInviteModalOpen(false);
      if (result.mode === "ADDED_TO_GROUP") {
        if (result.new_message) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [result.new_message])
          );
        }
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "members_invited",
          payload: {
            room_id: result.room_id,
            new_message: result.new_message,
          },
        });
        if (await canQueryChatDirect()) {
          const { data } = await supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, department, profile_image_url)"
            )
            .eq("room_id", result.room_id);
          if (data) setRoomMembers(data as InternalMessengerMemberRow[]);
        } else {
          const ctxRes = await hqFetch<{
            success: boolean;
            data?: { members?: InternalMessengerMemberRow[] };
          }>("/api/hq/messenger", {
            method: "POST",
            body: { action: "GET_ROOM_CONTEXT", room_id: result.room_id, limit: 50 },
          }).catch(() => null);
          if (ctxRes?.data?.members) setRoomMembers(ctxRes.data.members);
        }
        void loadRooms();
      } else {
        await openRoom(result.room_id, result.title);
      }
    },
    [loadRooms, openRoom]
  );

  const showNewChatView = useCallback(async () => {
    setActiveView("new");
    setSearchKeyword("");
    setSelectedInstIds([]);
    await loadDirectory();
  }, [loadDirectory]);

  const toggleInstSelection = useCallback((id: string) => {
    setSelectedInstIds((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    );
  }, []);

  // 8. 파생 계산 데이터 (그룹방 여부, 참여자, @멘션 후보, 검색 일치 수)
  const activeRoomObj = useMemo(
    () => rooms.find((r) => String(r.room_id) === String(activeRoomId)) || null,
    [rooms, activeRoomId]
  );

  const isActiveTeamHub = Boolean(
    activeRoomId && teamHubIds.includes(String(activeRoomId))
  );

  const dedupedRoomMembers = useMemo(
    () => dedupeRoomMemberRows(roomMembers),
    [roomMembers]
  );

  const isActiveGroupRoom = Boolean(
    String(activeRoomObj?.internal_chat_room?.room_type || "").toUpperCase() ===
      "GROUP" ||
      isActiveTeamHub ||
      dedupedRoomMembers.length > 2
  );

  const activeRoomMembers = useMemo(
    () =>
      isActiveGroupRoom
        ? dedupedRoomMembers.filter((m) => m.is_active !== false)
        : dedupedRoomMembers,
    [isActiveGroupRoom, dedupedRoomMembers]
  );

  const isActivePinnedRoom = Boolean(
    activeRoomId && userPrefs.pinnedRoomIds.includes(String(activeRoomId))
  );

  // 지점 조직도에 배정된 구성원은 조직도의 부서명으로 표시
  const branchDeptById = useMemo(() => {
    const map = new Map<string, string>();
    Object.values(branchOrgCharts).forEach((nodes) =>
      nodes.forEach((n) =>
        n.member_ids.forEach((id) => {
          if (!map.has(id)) map.set(id, n.name);
        })
      )
    );
    return map;
  }, [branchOrgCharts]);

  const currentRoomPin = activeRoomId ? pinnedByRoom[activeRoomId] || "" : "";
  const currentNoticeHistory = useMemo(
    () => (activeRoomId ? noticeHistoryByRoom[activeRoomId] || [] : []),
    [activeRoomId, noticeHistoryByRoom]
  );
  const currentImportantItems = useMemo(
    () => (activeRoomId ? importantByRoom[activeRoomId] || [] : []),
    [activeRoomId, importantByRoom]
  );
  const importantMessageIdSet = useMemo(
    () => new Set(currentImportantItems.map((x) => String(x.message_id))),
    [currentImportantItems]
  );

  const teamHubParticipants = useMemo<TeamHubParticipantInfo[]>(() => {
    return activeRoomMembers.map((m) => {
      const instInfo = unwrap(m.instructor);
      const id = String(m.instructor_id);
      const isMe = id === String(instId);
      const hm = hqMembers.find((h) => String(h.instructor_id) === id);
      const pos =
        hm?.job_title ||
        instInfo?.chat_position ||
        instInfo?.position ||
        "구성원";
      const rawDept = hm?.department || instInfo?.department || "";
      const dept =
        branchDeptById.get(id) ||
        sanitizeVisibleDeptName(rawDept, hiddenOrgNames);
      const avatar = resolveStoragePublicUrl(
        hm?.profile_image_url || instInfo?.profile_image_url
      );
      return {
        id,
        isMe,
        name: hm?.name || instInfo?.name || "구성원",
        pos,
        dept,
        orgPath: dept || pos,
        avatar,
        status: {
          label: isMe ? "접속 중" : "참여 중",
          cls: isMe
            ? "bg-emerald-50 text-emerald-700 border-emerald-200"
            : "bg-slate-50 text-slate-600 border-slate-200",
          dot: isMe ? "bg-emerald-500" : "bg-slate-400",
          detail: pos,
        },
        rawInst: instInfo
          ? { ...instInfo, instructor_id: id, _displayPos: pos }
          : undefined,
      };
    });
  }, [activeRoomMembers, instId, hqMembers, hiddenOrgNames, branchDeptById]);

  const mentionCandidates = useMemo<MentionCandidateItem[]>(() => {
    if (!mentionState.open) return [];
    const q = mentionState.query.trim().toLowerCase();
    const list: MentionCandidateItem[] = [
      {
        key: "__ALL__",
        insertName: isActiveTeamHub ? "팀허브전체" : "방멤버전체",
        displayLabel: isActiveTeamHub ? "@팀허브전체" : "@방멤버전체",
        subLabel: `참여자 ${activeRoomMembers.length}명 전체 알림`,
        avatar: null,
        isAll: true,
      },
    ];

    activeRoomMembers.forEach((rm) => {
      const inst = unwrap(rm.instructor);
      const hm = hqMembers.find(
        (m) => String(m.instructor_id) === String(rm.instructor_id)
      );
      const name = String(hm?.name || inst?.name || "").trim();
      if (!name) return;
      const visibleDept =
        branchDeptById.get(String(rm.instructor_id)) ||
        sanitizeVisibleDeptName(
          hm?.department && hm.department !== "미지정"
            ? hm.department
            : inst?.department || "",
          hiddenOrgNames
        );
      const sub = [
        visibleDept,
        hm?.job_title || inst?.chat_position || inst?.position || "",
      ]
        .filter(Boolean)
        .join(" · ");
      list.push({
        key: String(rm.instructor_id),
        insertName: name,
        displayLabel: name,
        subLabel: sub || "구성원",
        avatar: resolveStoragePublicUrl(
          hm?.profile_image_url || inst?.profile_image_url
        ),
      });
    });

    const filtered = q
      ? list.filter(
          (item) =>
            item.insertName.toLowerCase().includes(q) ||
            item.displayLabel.toLowerCase().includes(q) ||
            item.subLabel.toLowerCase().includes(q)
        )
      : list;
    return filtered.slice(0, 8);
  }, [
    mentionState.open,
    mentionState.query,
    isActiveTeamHub,
    activeRoomMembers,
    hqMembers,
    hiddenOrgNames,
  ]);

  const msgMatchIds = useMemo(() => {
    const q = msgSearchQuery.trim().toLowerCase();
    if (!msgSearchOpen || !q) return [] as string[];
    return messages
      .filter((m) => {
        if (isSystemChatMessage(m.content)) return false;
        const parsed = parseChatMessageContent(m.content);
        const hay = `${parsed.text || ""} ${parsed.attachment?.name || ""}`.toLowerCase();
        return hay.includes(q);
      })
      .map((m) => String(m.message_id));
  }, [messages, msgSearchOpen, msgSearchQuery]);

  const defaultInviteGroupTitle = useMemo(() => {
    const existing = collectExistingRoomTitles(rooms);
    return resolveUniqueGroupRoomTitle("새 그룹 대화방", existing);
  }, [rooms]);

  return {
    // 뷰 / 목록 상태
    activeView,
    setActiveView,
    rooms,
    loadingRooms,
    unreadCount,
    activeRoomId,
    setActiveRoomId,
    activeRoomName,
    setActiveRoomName,
    activeRoomObj,
    messages,
    roomMembers,
    activeRoomMembers,
    isActiveGroupRoom,
    isActiveTeamHub,
    isActivePinnedRoom,

    // 입력 / 전송 / 파일 / 검색 / @멘션
    chatInput,
    setChatInput,
    replyTarget,
    setReplyTarget,
    uploadingFile,
    isFileDragging,
    typingStaffName,
    msgSearchOpen,
    setMsgSearchOpen,
    msgSearchQuery,
    setMsgSearchQuery,
    msgMatchIds,
    mentionState,
    setMentionState,
    mentionCandidates,

    // 조직도 / 새 대화
    allInstructors,
    branchOrgCharts,
    hqMembers,
    orgNodes,
    viewerIsItStrategy,
    preferredTenantName,
    myDeptName,
    isDirLoading,
    searchKeyword,
    setSearchKeyword,
    selectedInstIds,
    setSelectedInstIds,
    toggleInstSelection,
    showNewChatView,

    // 공지 / 팀허브 / 중요 / 순서 / 모달
    pinnedByRoom,
    currentRoomPin,
    teamHubIds,
    noticeHistoryByRoom,
    currentNoticeHistory,
    importantByRoom,
    currentImportantItems,
    importantMessageIdSet,
    userPrefs,
    canPromoteTeamHub,
    teamHubTab,
    setTeamHubTab,
    teamHubParticipants,
    noticeModalOpen,
    setNoticeModalOpen,
    inviteModalOpen,
    setInviteModalOpen,
    defaultInviteGroupTitle,

    // 액션
    loadRooms,
    loadDirectory,
    loadMessengerMeta,
    openRoom,
    startDirectWith,
    startGroupChat,
    emitTyping,
    sendMessage,
    uploadFiles,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
    saveRoomPin,
    deleteNoticeHistory,
    toggleTeamHub,
    toggleImportantMessage,
    togglePinRoom,
    saveRoomOrder,
    renameActiveRoom,
    deleteMessage,
    leaveRoom,
    handleMembersInvited,
  };
}

export type InternalMessengerEngine = ReturnType<
  typeof useInternalMessengerEngine
>;
