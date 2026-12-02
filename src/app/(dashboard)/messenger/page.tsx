// src/app/(dashboard)/messenger/page.tsx
"use client";

import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSearchParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { hqFetch } from "@/lib/hq/clientApi";
import ChatBubbleBody from "@/components/hq/messenger/ChatBubbleBody";
import HqOrgAccordionTree from "@/components/hq/messenger/HqOrgAccordionTree";
import HqDraggableRoomList from "@/components/hq/messenger/HqDraggableRoomList";
import HqRoomNoticeHistoryModal from "@/components/hq/messenger/HqRoomNoticeHistoryModal";
import ChatRoomInviteModal, {
  type InviteMembersResult,
} from "@/components/hq/messenger/ChatRoomInviteModal";
import HqTeamHubPanel, {
  type TeamHubParticipantInfo,
  type TeamHubTabKey,
} from "@/components/hq/messenger/HqTeamHubPanel";
import {
  buildChatMessageContent,
  collectExistingRoomTitles,
  computeSafeReadIso,
  extractSystemChatText,
  fetchLatestRoomMessages,
  getChatMessagePreview,
  isChatRoomVisibleOnScreen,
  isSystemChatMessage,
  mergeChatMessagesChronologically,
  parseChatMessageContent,
  reactivateDirectRoomIfNeeded,
  resolveMessageSenderMeta,
  resolveUniqueGroupRoomTitle,
  scrollToChatMessageElement,
  uploadChatAttachmentFile,
  useChatAutoScrollToBottom,
  useSyncActiveChatRoomForPush,
  type ChatReplyMeta,
} from "@/lib/hq/chatMessageHelper";
import {
  EMPTY_USER_ROOM_PREFS,
  type HqChatImportantItem,
  type HqChatNoticeHistoryItem,
  type HqChatUserRoomPrefs,
} from "@/lib/hq/messengerHubTypes";
import {
  isHqTenantName,
  isInactiveForMessengerOrg,
  isItStrategyDept,
  isItStrategyMember,
  shouldHideAcademyItStrategyInOrg,
} from "@/lib/hq/messengerOrgFilter";
import type { HqMember, HqOrgChartNode } from "@/lib/hq/types";

interface AcademyInstructor {
  instructor_id: string;
  name: string;
  position?: string;
  chat_position?: string;
  profile_image_url?: string;
  academy_tenant?: { name: string } | { name: string }[];
  department?: string;
  tenant_id?: string;
  role?: string;
  is_hq_tenant?: boolean;
  is_explicit_ghost?: boolean;
  is_ghost?: boolean;
  is_dev_super_admin?: boolean;
  is_it_strategy?: boolean;
  work_status?: string;
  status?: string;
  _displayPos?: string;
}

const unwrap = <T,>(obj: T | T[] | undefined | null): T | undefined => {
  if (Array.isArray(obj)) return obj[0];
  return obj || undefined;
};

function resolveProfileUrl(path?: string | null): string | undefined {
  if (!path || !path.trim()) return undefined;
  if (path.startsWith("http")) return path;
  const { data } = supabase.storage.from("system_images").getPublicUrl(path);
  return data.publicUrl;
}

function AcademyMessengerWorkspace() {
  const searchParams = useSearchParams();
  const requestedRoomId = searchParams.get("room") || searchParams.get("roomId");

  const [instId, setInstId] = useState<string>("");
  const [instName, setInstName] = useState<string>("선생님");
  const [myDbTenantId, setMyDbTenantId] = useState<string | null>(null);
  const [myTenantName, setMyTenantName] = useState<string>("");
  const [canUseChat, setCanUseChat] = useState<boolean | null>(null);

  const [rightTab, setRightTab] = useState<"list" | "org">("list");
  const [rooms, setRooms] = useState<any[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [activeRoomName, setActiveRoomName] = useState<string>("");
  const [activeRoomType, setActiveRoomType] = useState<string>("DIRECT");
  const [messages, setMessages] = useState<any[]>([]);
  const [roomMembers, setRoomMembers] = useState<any[]>([]);

  const [allInstructors, setAllInstructors] = useState<AcademyInstructor[]>([]);
  const [hqMembersForTree, setHqMembersForTree] = useState<HqMember[]>([]);
  const [orgNodesForTree, setOrgNodesForTree] = useState<
    HqOrgChartNode[] | null
  >(null);
  const [viewerIsItStrategy, setViewerIsItStrategy] = useState<
    boolean | undefined
  >(undefined);
  const [isDirLoading, setIsDirLoading] = useState(false);
  const [orgSearchKeyword, setOrgSearchKeyword] = useState("");
  const [selectedInstIds, setSelectedInstIds] = useState<string[]>([]);

  const [chatInput, setChatInput] = useState("");
  const [replyTarget, setReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [isFileDragging, setIsFileDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const [typingStaffName, setTypingStaffName] = useState<string | null>(null);

  // 방 내 검색
  const [msgSearchOpen, setMsgSearchOpen] = useState(false);
  const [msgSearchQuery, setMsgSearchQuery] = useState("");

  // 팀 허브 / 공지 히스토리 / 중요 표시 / 방 고정·순서 메타
  const [pinsByRoom, setPinsByRoom] = useState<Record<string, string>>({});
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
  const [canPromoteTeamHub, setCanPromoteTeamHub] = useState(false);
  const [leftHubOpen, setLeftHubOpen] = useState(true);
  const [teamHubTab, setTeamHubTab] = useState<TeamHubTabKey>("MEMBERS");
  const [noticeModalOpen, setNoticeModalOpen] = useState(false);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);

  // @멘션 자동완성 상태
  const [mentionState, setMentionState] = useState<{
    open: boolean;
    startIdx: number;
    query: string;
    cursor: number;
  }>({ open: false, startIdx: -1, query: "", cursor: 0 });

  const activeRoomIdRef = useRef<string | null>(null);
  const activeChannelRef = useRef<any>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chatInputRef = useRef<HTMLTextAreaElement>(null);
  const initialRoomAppliedRef = useRef<string | null>(null);

  useEffect(() => {
    activeRoomIdRef.current = activeRoomId;
  }, [activeRoomId]);

  // 1. 로그인 사용자 및 메신저 권한 확인
  useEffect(() => {
    const init = async () => {
      const localId = (localStorage.getItem("logica_instructor_id") || "").trim();
      const localName = (
        localStorage.getItem("logica_instructor_name") || "선생님"
      ).trim();
      const localRole = (
        localStorage.getItem("logica_instructor_role") || ""
      ).trim();
      const localTenant = (
        localStorage.getItem("logica_tenant_id") || ""
      ).trim();

      if (localId) setInstId(localId);
      if (localName) setInstName(localName);
      if (localTenant) setMyDbTenantId(localTenant);

      if (localRole === "SUPER_ADMIN") {
        setCanUseChat(true);
        return;
      }

      if (localRole && localTenant) {
        const { data } = await supabase
          .from("tenant_role_permissions")
          .select("allowed_menus")
          .eq("tenant_id", localTenant)
          .eq("role_name", localRole)
          .maybeSingle();

        const allowed: string[] = Array.isArray(data?.allowed_menus)
          ? data.allowed_menus
          : [];
        setCanUseChat(
          allowed.includes("action_use_chat") || allowed.includes("/messenger")
        );
      } else {
        setCanUseChat(Boolean(localId));
      }
    };
    void init();
  }, []);

  // 2. 메신저 허브 메타 로드 (/api/hq/messenger)
  const loadMessengerMeta = useCallback(async () => {
    if (!instId) return;
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: {
          pinsByRoom?: Record<string, string>;
          teamHubIds?: string[];
          noticeHistoryByRoom?: Record<string, HqChatNoticeHistoryItem[]>;
          importantByRoom?: Record<string, HqChatImportantItem[]>;
          userPrefs?: HqChatUserRoomPrefs;
          canPromoteTeamHub?: boolean;
        };
      }>("/api/hq/messenger");
      if (res?.data) {
        if (res.data.pinsByRoom) setPinsByRoom(res.data.pinsByRoom);
        if (Array.isArray(res.data.teamHubIds))
          setTeamHubIds(res.data.teamHubIds);
        if (res.data.noticeHistoryByRoom)
          setNoticeHistoryByRoom(res.data.noticeHistoryByRoom);
        if (res.data.importantByRoom)
          setImportantByRoom(res.data.importantByRoom);
        if (res.data.userPrefs) setUserPrefs(res.data.userPrefs);
        if (typeof res.data.canPromoteTeamHub === "boolean") {
          setCanPromoteTeamHub(res.data.canPromoteTeamHub);
        }
      }
    } catch {
      // ignore
    }
  }, [instId]);

  const isHiddenInAcademyOrg = useCallback(
    (inst: AcademyInstructor, callerIsIt: boolean): boolean => {
      if (
        isInactiveForMessengerOrg({
          instStatus: inst.status,
          workStatus: inst.work_status,
          isExplicitGhost: inst.is_explicit_ghost,
        })
      ) {
        return true;
      }
      const tName = unwrap(inst.academy_tenant)?.name || "";
      const isHqT = Boolean(inst.is_hq_tenant) || isHqTenantName(tName);
      const targetIsIt = Boolean(
        inst.is_it_strategy || isItStrategyDept(inst.department)
      );
      if (
        shouldHideAcademyItStrategyInOrg({
          isHqTenant: isHqT,
          isTargetItStrategy: targetIsIt,
          viewerIsItStrategy: callerIsIt,
        })
      ) {
        return true;
      }
      if (callerIsIt && targetIsIt) return false;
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
    },
    []
  );

  // 3. 전사 조직도 로드 (/api/chat/org-directory)
  const loadDirectory = useCallback(async () => {
    if (!instId) return;
    setIsDirLoading(true);
    try {
      const localTenantId = (
        localStorage.getItem("logica_tenant_id") || ""
      ).trim();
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

      const tenantsList: { tenant_id: string; name: string; is_hq: boolean }[] =
        json.data.tenants || [];
      const rawInstructors: AcademyInstructor[] = json.data.instructors || [];
      const rawHqMembers: HqMember[] = json.data.hqMembers || [];
      const rawOrgNodes: HqOrgChartNode[] | null = json.data.orgNodes || null;

      const rawMe = rawInstructors.find(
        (i) => String(i.instructor_id) === String(instId)
      );
      const callerIsIt =
        typeof json.data.callerIsItStrategy === "boolean"
          ? json.data.callerIsItStrategy
          : Boolean(
              rawMe?.is_it_strategy || isItStrategyDept(rawMe?.department)
            );

      const visibleInstructors = rawInstructors.filter(
        (inst) => !isHiddenInAcademyOrg(inst, callerIsIt)
      );
      const visibleHqMembers = rawHqMembers.filter((m) => {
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

      const localTenantObj = tenantsList.find(
        (t) => String(t.tenant_id) === localTenantId
      );
      const meTenantObj = rawMe?.tenant_id
        ? tenantsList.find(
            (t) => String(t.tenant_id) === String(rawMe.tenant_id)
          )
        : undefined;

      let resolvedAcademyTenant = "";
      if (localTenantObj && !localTenantObj.is_hq) {
        resolvedAcademyTenant = localTenantObj.name.trim();
      } else if (meTenantObj && !meTenantObj.is_hq) {
        resolvedAcademyTenant = meTenantObj.name.trim();
      } else {
        const firstAcademy =
          tenantsList.find((t) => !t.is_hq && t.name.includes("대치")) ||
          tenantsList.find((t) => !t.is_hq);
        resolvedAcademyTenant = firstAcademy?.name?.trim() || "대치 본원";
      }

      setMyTenantName(resolvedAcademyTenant);
      setViewerIsItStrategy(callerIsIt);
      setHqMembersForTree(visibleHqMembers);
      setOrgNodesForTree(rawOrgNodes);
      setAllInstructors(visibleInstructors);
    } catch {
      // ignore
    } finally {
      setIsDirLoading(false);
    }
  }, [instId, isHiddenInAcademyOrg]);

  // 4. 참여 중인 대화방 목록 로드
  const loadRooms = useCallback(async () => {
    if (!instId) return;
    try {
      const { data } = await supabase
        .from("internal_chat_member")
        .select(
          "room_id, custom_title, last_read_at, internal_chat_room(title, room_type, created_at)"
        )
        .eq("instructor_id", instId)
        .or("is_active.eq.true,is_active.is.null");

      if (!data || data.length === 0) {
        setRooms([]);
        return;
      }

      const roomIds = data.map((r: any) => r.room_id);
      const [allMembersRes, allMsgsRes] = await Promise.all([
        supabase
          .from("internal_chat_member")
          .select(
            "room_id, instructor_id, instructor(name, position, chat_position, profile_image_url)"
          )
          .in("room_id", roomIds),
        supabase
          .from("internal_chat_message")
          .select("room_id, content, created_at, sender_id")
          .in("room_id", roomIds)
          .order("created_at", { ascending: false })
          .limit(300),
      ]);

      const allMembers = allMembersRes.data || [];
      const allMsgs = allMsgsRes.data || [];

      const enriched = data.map((r: any) => {
        const roomMeta = unwrap(r.internal_chat_room) as any;
        const rMsgs = allMsgs.filter((m: any) => m.room_id === r.room_id);
        const latestMsg = rMsgs.length > 0 ? rMsgs[0] : null;
        const lastRead = new Date(r.last_read_at || 0).getTime();
        const unreadCount = rMsgs.filter(
          (m: any) =>
            m.sender_id !== instId &&
            !isSystemChatMessage(m.content) &&
            new Date(m.created_at).getTime() > lastRead
        ).length;

        const rMembers = allMembers.filter((m: any) => m.room_id === r.room_id);
        let displayTitle = r.custom_title || roomMeta?.title || "대화방";
        let displayAvatar: string | undefined;

        if (roomMeta?.room_type === "DIRECT") {
          const other = rMembers.find((m: any) => m.instructor_id !== instId);
          const otherInst = unwrap(other?.instructor) as any;
          if (otherInst) {
            if (!r.custom_title) {
              displayTitle = `${otherInst.name} ${
                otherInst.chat_position || otherInst.position || "선생님"
              }`;
            }
            displayAvatar = resolveProfileUrl(otherInst.profile_image_url);
          } else {
            const meMem = rMembers.find((m: any) => m.instructor_id === instId);
            const meInst = unwrap(meMem?.instructor) as any;
            if (!r.custom_title && meInst) {
              displayTitle = `${meInst.name} (나)`;
            }
            displayAvatar = resolveProfileUrl(meInst?.profile_image_url);
          }
        }

        return {
          ...r,
          internal_chat_room: roomMeta,
          displayTitle,
          displayAvatar,
          unreadCount,
          latestMsg,
        };
      });

      enriched.sort((a: any, b: any) => {
        const tA = a.latestMsg
          ? new Date(a.latestMsg.created_at).getTime()
          : new Date(a.internal_chat_room?.created_at || 0).getTime();
        const tB = b.latestMsg
          ? new Date(b.latestMsg.created_at).getTime()
          : new Date(b.internal_chat_room?.created_at || 0).getTime();
        return tB - tA;
      });

      setRooms(enriched);
    } catch {
      // ignore
    }
  }, [instId]);

  // 5. 대화방 열기
  const openRoom = useCallback(
    async (roomId: string, roomName: string, roomTypeHint?: string) => {
      setActiveRoomId(roomId);
      setActiveRoomName(roomName);
      if (roomTypeHint) setActiveRoomType(roomTypeHint);
      setMessages([]);
      setReplyTarget(null);
      setMsgSearchOpen(false);
      setMsgSearchQuery("");
      setNoticeModalOpen(false);

      setRooms((prev) =>
        prev.map((r) => (r.room_id === roomId ? { ...r, unreadCount: 0 } : r))
      );

      if (activeChannelRef.current) {
        supabase.removeChannel(activeChannelRef.current);
      }
      const chName = `staff_room_${roomId}`;
      supabase.getChannels().forEach((ch) => {
        if (ch.topic.includes(chName)) supabase.removeChannel(ch);
      });

      activeChannelRef.current = supabase
        .channel(chName, { config: { broadcast: { self: false } } })
        .on("broadcast", { event: "typing" }, ({ payload }: { payload: any }) => {
          if (payload?.sender_id && payload.sender_id !== instId) {
            setTypingStaffName(payload.sender_name || "상대방");
            if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
            typingTimerRef.current = setTimeout(
              () => setTypingStaffName(null),
              3000
            );
          }
        })
        .on("broadcast", { event: "pin_updated" }, ({ payload }: { payload: any }) => {
          if (!payload?.room_id) return;
          const rId = String(payload.room_id);
          const text = String(payload.text || "").trim();
          setPinsByRoom((prev) => {
            const next = { ...prev };
            if (text) next[rId] = text;
            else delete next[rId];
            return next;
          });
          if (Array.isArray(payload.history)) {
            setNoticeHistoryByRoom((prev) => ({
              ...prev,
              [rId]: payload.history,
            }));
          }
        })
        .on(
          "broadcast",
          { event: "team_hub_updated" },
          ({ payload }: { payload: any }) => {
            if (Array.isArray(payload?.teamHubIds)) {
              setTeamHubIds(payload.teamHubIds.map(String));
            } else {
              void loadMessengerMeta();
            }
          }
        )
        .on(
          "broadcast",
          { event: "important_updated" },
          ({ payload }: { payload: any }) => {
            if (payload?.room_id && Array.isArray(payload?.list)) {
              setImportantByRoom((prev) => ({
                ...prev,
                [String(payload.room_id)]: payload.list,
              }));
            }
          }
        )
        .on(
          "broadcast",
          { event: "room_renamed" },
          ({ payload }: { payload: any }) => {
            if (
              payload?.room_id &&
              String(payload.room_id) === String(activeRoomIdRef.current) &&
              payload.title
            ) {
              setActiveRoomName(String(payload.title));
            }
            void loadRooms();
          }
        )
        .on(
          "broadcast",
          { event: "message_deleted" },
          ({ payload }: { payload: any }) => {
            if (!payload?.message_id) return;
            const delId = String(payload.message_id);
            setMessages((prev) =>
              prev.filter((m) => String(m.message_id) !== delId)
            );
            setReplyTarget((prev) =>
              prev && String(prev.id) === delId ? null : prev
            );
            if (payload.room_id && Array.isArray(payload.importantList)) {
              setImportantByRoom((prev) => ({
                ...prev,
                [String(payload.room_id)]: payload.importantList,
              }));
            }
            void loadRooms();
          }
        )
        .on(
          "broadcast",
          { event: "room_read" },
          ({ payload }: { payload: any }) => {
            if (
              payload?.room_id &&
              payload?.instructor_id &&
              payload?.last_read_at &&
              String(payload.room_id) === String(activeRoomIdRef.current)
            ) {
              setRoomMembers((prev) =>
                prev.map((m: any) =>
                  String(m.instructor_id) === String(payload.instructor_id)
                    ? { ...m, last_read_at: payload.last_read_at }
                    : m
                )
              );
            }
          }
        )
        .on(
          "broadcast",
          { event: "member_left" },
          ({ payload }: { payload: any }) => {
            if (
              payload?.room_id &&
              payload?.instructor_id &&
              String(payload.room_id) === String(activeRoomIdRef.current)
            ) {
              setRoomMembers((prev) =>
                prev.map((m: any) =>
                  String(m.instructor_id) === String(payload.instructor_id)
                    ? { ...m, is_active: false }
                    : m
                )
              );
              if (payload.leave_message) {
                setMessages((prev) =>
                  mergeChatMessagesChronologically(prev, [
                    payload.leave_message,
                  ])
                );
              }
              void loadRooms();
            }
          }
        )
        .subscribe();

      try {
        const [latestMsgs, memRes, roomRes] = await Promise.all([
          fetchLatestRoomMessages<any>(roomId, 500),
          supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, department, profile_image_url)"
            )
            .eq("room_id", roomId),
          supabase
            .from("internal_chat_room")
            .select("title, room_type")
            .eq("room_id", roomId)
            .maybeSingle(),
        ]);

        const visibleNow = isChatRoomVisibleOnScreen();
        const readIso = computeSafeReadIso(
          latestMsgs.map((m: any) => m.created_at)
        );
        await supabase
          .from("internal_chat_member")
          .update(
            visibleNow
              ? { last_read_at: readIso, is_active: true }
              : { is_active: true }
          )
          .eq("room_id", roomId)
          .eq("instructor_id", instId);

        if (String(activeRoomIdRef.current) === String(roomId)) {
          const initialMembers = (memRes.data || []).map((m: any) =>
            String(m.instructor_id) === String(instId)
              ? {
                  ...m,
                  is_active: true,
                  ...(visibleNow ? { last_read_at: readIso } : {}),
                }
              : m
          );
          setMessages(latestMsgs);
          setRoomMembers(initialMembers);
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
          if (roomRes.data?.room_type) {
            setActiveRoomType(String(roomRes.data.room_type));
          }
          if (
            (!roomName || roomName === "대화방") &&
            roomRes.data?.title
          ) {
            setActiveRoomName(String(roomRes.data.title));
          }
        }
        void loadRooms();
        void loadMessengerMeta();
      } catch {
        // ignore
      }
    },
    [instId, loadMessengerMeta, loadRooms]
  );

  // 초기 데이터 로드 + 실시간 구독
  useEffect(() => {
    if (!instId || !canUseChat) return;
    void loadRooms();
    void loadDirectory();
    void loadMessengerMeta();

    const unsub = subscribePostgresChanges(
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
        if (!payload.new) return;
        setTypingStaffName(null);
        const msgRoomId = String(payload.new.room_id || "");
        if (String(activeRoomIdRef.current) === msgRoomId) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [payload.new])
          );
          if (payload.new.sender_id !== instId && isChatRoomVisibleOnScreen()) {
            const readIso = computeSafeReadIso([payload.new.created_at]);
            setRoomMembers((prev) =>
              prev.map((m: any) =>
                String(m.instructor_id) === String(instId)
                  ? { ...m, last_read_at: readIso, is_active: true }
                  : m
              )
            );
            activeChannelRef.current?.send({
              type: "broadcast",
              event: "room_read",
              payload: {
                room_id: msgRoomId,
                instructor_id: instId,
                last_read_at: readIso,
              },
            });
            await supabase
              .from("internal_chat_member")
              .update({ last_read_at: readIso })
              .eq("room_id", msgRoomId)
              .eq("instructor_id", instId);
          }
        }
        await reactivateDirectRoomIfNeeded(
          msgRoomId,
          instId,
          payload.new.content
        );
        void loadRooms();
      }
    );

    const unsubMember = subscribePostgresChanges(
      { table: "internal_chat_member", events: ["INSERT", "UPDATE", "DELETE"] },
      (payload) => {
        if (payload.eventType === "UPDATE" && payload.new) {
          if (
            String(activeRoomIdRef.current) ===
            String((payload.new as any).room_id)
          ) {
            setRoomMembers((prev) =>
              prev.map((m: any) =>
                String(m.instructor_id) ===
                String((payload.new as any).instructor_id)
                  ? {
                      ...m,
                      last_read_at: (payload.new as any).last_read_at,
                      ...(typeof (payload.new as any).is_active === "boolean"
                        ? { is_active: (payload.new as any).is_active }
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
          void supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, department, profile_image_url)"
            )
            .eq("room_id", curId)
            .then(({ data }) => {
              if (data && String(activeRoomIdRef.current) === String(curId)) {
                setRoomMembers(data);
              }
            });
        }
        void loadRooms();
      }
    );

    return () => {
      unsub();
      unsubMember();
      if (activeChannelRef.current) {
        supabase.removeChannel(activeChannelRef.current);
      }
    };
  }, [instId, canUseChat, loadRooms, loadDirectory, loadMessengerMeta]);

  // URL ?room=<id> 진입 자동 오픈
  useEffect(() => {
    if (!instId || !canUseChat || !requestedRoomId) return;
    if (initialRoomAppliedRef.current === requestedRoomId) return;
    const matched = rooms.find(
      (r) => String(r.room_id) === String(requestedRoomId)
    );
    if (matched) {
      initialRoomAppliedRef.current = requestedRoomId;
      void openRoom(
        matched.room_id,
        matched.displayTitle,
        matched.internal_chat_room?.room_type
      );
    } else if (rooms.length === 0) {
      // 아직 방 목록이 안 왔으면 바로 열어도 되도록 roomId로 우선 오픈
      initialRoomAppliedRef.current = requestedRoomId;
      void openRoom(requestedRoomId, "대화방");
    }
  }, [instId, canUseChat, requestedRoomId, rooms, openRoom]);

  // 방 목록이 로드된 후 타이틀 동기화
  useEffect(() => {
    if (!activeRoomId || rooms.length === 0) return;
    const matched = rooms.find(
      (r) => String(r.room_id) === String(activeRoomId)
    );
    if (matched) {
      if (activeRoomName === "대화방" && matched.displayTitle) {
        setActiveRoomName(matched.displayTitle);
      }
      if (matched.internal_chat_room?.room_type) {
        setActiveRoomType(matched.internal_chat_room.room_type);
      }
    }
  }, [activeRoomId, activeRoomName, rooms]);

  useSyncActiveChatRoomForPush(activeRoomId, Boolean(activeRoomId));

  useChatAutoScrollToBottom(
    messagesScrollRef,
    activeRoomId,
    messages.length,
    typingStaffName
  );

  // 액션 핸들러들
  const handleSaveRoomPin = async (
    roomId: string,
    text: string,
    sourceMessageId?: string
  ) => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: { text?: string; history?: HqChatNoticeHistoryItem[] };
      }>("/api/hq/messenger", {
        method: "POST",
        body: {
          action: "SET_PIN",
          room_id: roomId,
          text,
          source_message_id: sourceMessageId,
        },
      });
      const trimmed = String(res?.data?.text ?? text).trim();
      setPinsByRoom((prev) => {
        const next = { ...prev };
        if (trimmed) next[roomId] = trimmed;
        else delete next[roomId];
        return next;
      });
      if (Array.isArray(res?.data?.history)) {
        setNoticeHistoryByRoom((prev) => ({
          ...prev,
          [roomId]: res.data!.history!,
        }));
      }
      activeChannelRef.current?.send({
        type: "broadcast",
        event: "pin_updated",
        payload: {
          room_id: roomId,
          text: trimmed,
          history: res?.data?.history,
        },
      });
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "공지 저장에 실패했습니다.");
    }
  };

  const handleDeleteNoticeHistory = async (
    roomId: string,
    noticeId: string
  ) => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: { text?: string; history?: HqChatNoticeHistoryItem[] };
      }>("/api/hq/messenger", {
        method: "POST",
        body: {
          action: "DELETE_NOTICE_HISTORY",
          room_id: roomId,
          notice_id: noticeId,
        },
      });
      const nextText = String(res?.data?.text || "").trim();
      setPinsByRoom((prev) => {
        const next = { ...prev };
        if (nextText) next[roomId] = nextText;
        else delete next[roomId];
        return next;
      });
      if (Array.isArray(res?.data?.history)) {
        setNoticeHistoryByRoom((prev) => ({
          ...prev,
          [roomId]: res.data!.history!,
        }));
      }
      activeChannelRef.current?.send({
        type: "broadcast",
        event: "pin_updated",
        payload: {
          room_id: roomId,
          text: nextText,
          history: res?.data?.history,
        },
      });
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "공지 삭제에 실패했습니다.");
    }
  };

  const handleToggleImportantMessage = async (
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
  };

  const handleToggleTeamHub = async (roomId: string, enabled: boolean) => {
    if (!canPromoteTeamHub) {
      alert("팀 허브 격상 및 해제는 본부 Lv.4 이상 또는 최고관리자만 가능합니다.");
      return;
    }
    const msg = enabled
      ? "이 그룹 대화방을 '🏛️ 팀 허브'로 격상하시겠습니까?"
      : "이 대화방의 '팀 허브' 지정을 해제하고 일반 그룹방으로 되돌리시겠습니까?";
    if (!confirm(msg)) return;

    try {
      const res = await hqFetch<{
        success: boolean;
        data?: { teamHubIds?: string[] };
      }>("/api/hq/messenger", {
        method: "POST",
        body: { action: "TOGGLE_TEAM_HUB", room_id: roomId, enabled },
      });
      if (Array.isArray(res?.data?.teamHubIds)) {
        setTeamHubIds(res.data.teamHubIds);
        if (enabled) {
          setLeftHubOpen(true);
          setTeamHubTab("MEMBERS");
        }
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "team_hub_updated",
          payload: {
            room_id: roomId,
            enabled,
            teamHubIds: res.data.teamHubIds,
          },
        });
      }
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "팀 허브 설정 변경에 실패했습니다."
      );
    }
  };

  const handleTogglePinRoom = async (roomId: string, pinned: boolean) => {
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
  };

  const handleSaveRoomOrder = async (
    section: "TEAM_HUB" | "PINNED" | "NORMAL",
    order: string[]
  ) => {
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
  };

  const handleRenameRoom = async () => {
    if (!activeRoomId) return;
    const nextName = prompt(
      activeRoomType === "GROUP"
        ? "그룹 대화방 이름을 입력하세요 (참여자 전체에게 반영됩니다)."
        : "이 대화방의 이름을 나에게만 보이도록 변경합니다. (빈칸 저장 시 복구)",
      activeRoomName
    );
    if (nextName === null || nextName.trim() === activeRoomName) return;

    try {
      if (activeRoomType === "GROUP" && nextName.trim()) {
        await hqFetch("/api/hq/messenger", {
          method: "POST",
          body: {
            action: "RENAME_ROOM",
            room_id: activeRoomId,
            title: nextName.trim(),
          },
        });
        setActiveRoomName(nextName.trim());
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "room_renamed",
          payload: { room_id: activeRoomId, title: nextName.trim() },
        });
      } else {
        const { error } = await supabase
          .from("internal_chat_member")
          .update({ custom_title: nextName.trim() || null })
          .eq("room_id", activeRoomId)
          .eq("instructor_id", instId);
        if (error) throw error;
        setActiveRoomName(nextName.trim() || activeRoomName);
      }
      void loadRooms();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "방 이름 변경에 실패했습니다.");
    }
  };

  const handleDeleteMessage = async (roomId: string, messageId: string) => {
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
        err instanceof Error ? err.message : "메시지 삭제 중 오류가 발생했습니다."
      );
    }
  };

  const handleDeleteRoom = async (roomId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!confirm("⚠️ 이 대화방을 목록에서 나가시겠습니까?")) return;
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: {
          userPrefs?: HqChatUserRoomPrefs;
          leave_message?: Record<string, unknown> | null;
        };
      }>("/api/hq/messenger", {
        method: "POST",
        body: { action: "LEAVE_ROOM", room_id: roomId },
      });
      if (res?.data?.userPrefs) setUserPrefs(res.data.userPrefs);
      if (String(activeRoomId) === String(roomId)) {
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
        setMessages([]);
      }
      void loadRooms();
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "나가기 처리 중 오류가 발생했습니다."
      );
    }
  };

  const handleCreateOrOpenDirect = async (
    targetInstId: string,
    targetName: string,
    targetPos?: string
  ) => {
    if (!instId) return;
    try {
      if (targetInstId === instId) {
        const { data: myRoomsData } = await supabase
          .from("internal_chat_member")
          .select("room_id")
          .eq("instructor_id", instId);
        const myRoomIds = (myRoomsData || []).map((r: any) => r.room_id);
        if (myRoomIds.length > 0) {
          const { data: selfRoom } = await supabase
            .from("internal_chat_room")
            .select("room_id")
            .in("room_id", myRoomIds)
            .ilike("title", "%(나)%")
            .limit(1)
            .maybeSingle();
          if (selfRoom?.room_id) {
            await openRoom(selfRoom.room_id, `${targetName} (나)`, "DIRECT");
            setRightTab("list");
            return;
          }
        }
        const title = `${targetName} (나)`;
        const payload: any = { room_type: "DIRECT", title };
        if (myDbTenantId) payload.tenant_id = myDbTenantId;
        const { data: created, error } = await supabase
          .from("internal_chat_room")
          .insert(payload)
          .select()
          .single();
        if (error) throw error;
        await supabase
          .from("internal_chat_member")
          .insert([{ room_id: created.room_id, instructor_id: instId }]);
        await openRoom(created.room_id, title, "DIRECT");
        setRightTab("list");
        return;
      }

      const { data: targetRooms } = await supabase
        .from("internal_chat_member")
        .select("room_id")
        .eq("instructor_id", targetInstId);
      const targetIds = (targetRooms || []).map((r: any) => r.room_id);
      let roomId: string | null = null;
      if (targetIds.length > 0) {
        const { data: common } = await supabase
          .from("internal_chat_member")
          .select("room_id, internal_chat_room!inner(room_type)")
          .eq("instructor_id", instId)
          .in("room_id", targetIds)
          .eq("internal_chat_room.room_type", "DIRECT");
        if (common && common.length > 0) roomId = common[0].room_id;
      }

      const displayTitle = `${targetName} ${targetPos || "선생님"}`;
      if (!roomId) {
        const payload: any = { room_type: "DIRECT", title: displayTitle };
        if (myDbTenantId) payload.tenant_id = myDbTenantId;
        const { data: created, error } = await supabase
          .from("internal_chat_room")
          .insert(payload)
          .select()
          .single();
        if (error) throw error;
        roomId = created.room_id;
        await supabase.from("internal_chat_member").insert([
          { room_id: roomId, instructor_id: instId },
          { room_id: roomId, instructor_id: targetInstId },
        ]);
      }

      if (roomId) {
        await openRoom(roomId, displayTitle, "DIRECT");
        setRightTab("list");
      }
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "방 생성 실패");
    }
  };

  const handleStartGroupChat = async () => {
    if (selectedInstIds.length === 0) return;
    if (selectedInstIds.length === 1) {
      const target = allInstructors.find(
        (i) => i.instructor_id === selectedInstIds[0]
      );
      if (target) {
        const hm = hqMembersForTree.find(
          (m) => String(m.instructor_id) === String(target.instructor_id)
        );
        await handleCreateOrOpenDirect(
          target.instructor_id,
          target.name,
          hm?.job_title || target.chat_position || target.position
        );
      }
      setSelectedInstIds([]);
      return;
    }

    const existingTitles = collectExistingRoomTitles(rooms);
    const defaultTitle = resolveUniqueGroupRoomTitle(
      "새 그룹 대화방",
      existingTitles
    );
    const inputName = prompt("새 그룹 대화방 이름을 입력하세요.", defaultTitle);
    if (!inputName?.trim()) return;
    const roomName = resolveUniqueGroupRoomTitle(inputName, existingTitles);
    try {
      const payload: any = { room_type: "GROUP", title: roomName };
      if (myDbTenantId) payload.tenant_id = myDbTenantId;
      const { data: created, error } = await supabase
        .from("internal_chat_room")
        .insert(payload)
        .select()
        .single();
      if (error) throw error;

      const membersToInsert = Array.from(
        new Set([...selectedInstIds, instId])
      ).map((id) => ({
        room_id: created.room_id,
        instructor_id: id,
      }));
      await supabase.from("internal_chat_member").insert(membersToInsert);
      setSelectedInstIds([]);
      await openRoom(created.room_id, roomName, "GROUP");
      setRightTab("list");
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "그룹방 생성 실패");
    }
  };

  const sendMsg = async () => {
    const text = chatInput.trim();
    if (!text || !activeRoomId || !instId) return;
    const encoded = buildChatMessageContent({ text, reply: replyTarget });
    setChatInput("");
    setReplyTarget(null);
    setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    try {
      const { data: newMsg, error } = await supabase
        .from("internal_chat_message")
        .insert({
          room_id: activeRoomId,
          sender_id: instId,
          content: encoded,
        })
        .select()
        .single();
      if (error) throw error;
      if (newMsg) {
        setMessages((prev) =>
          mergeChatMessagesChronologically(prev, [newMsg])
        );
        await supabase
          .from("internal_chat_member")
          .update({ last_read_at: new Date().toISOString() })
          .eq("room_id", activeRoomId)
          .eq("instructor_id", instId);
        void hqFetch("/api/hq/push", {
          method: "POST",
          body: {
            action: "NOTIFY_CHAT_ROOM",
            room_id: activeRoomId,
            message_id: String(newMsg.message_id || ""),
            preview: getChatMessagePreview(encoded, 80),
          },
        }).catch(() => {});
        void loadRooms();
      }
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "메시지 전송 실패");
    }
  };

  const uploadFilesToActiveRoom = async (files: File[]) => {
    if (files.length === 0 || !activeRoomId || !instId) return;
    const currentReply = replyTarget;
    const captionText = chatInput.trim();
    setUploadingFile(true);
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const att = await uploadChatAttachmentFile(file, instId);
        const contentString = buildChatMessageContent({
          attachment: att,
          reply: i === 0 ? currentReply : null,
          text: i === 0 ? captionText : "",
        });
        const { data: newMsg, error } = await supabase
          .from("internal_chat_message")
          .insert({
            room_id: activeRoomId,
            sender_id: instId,
            content: contentString,
          })
          .select()
          .single();
        if (error) throw error;
        if (newMsg) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [newMsg])
          );
          void hqFetch("/api/hq/push", {
            method: "POST",
            body: {
              action: "NOTIFY_CHAT_ROOM",
              room_id: activeRoomId,
              message_id: String(newMsg.message_id || ""),
              preview: getChatMessagePreview(contentString, 80),
            },
          }).catch(() => {});
        }
      }
      if (captionText) setChatInput("");
      if (currentReply) setReplyTarget(null);
      await supabase
        .from("internal_chat_member")
        .update({ last_read_at: new Date().toISOString() })
        .eq("room_id", activeRoomId)
        .eq("instructor_id", instId);
      void loadRooms();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "파일 전송 실패");
    } finally {
      setUploadingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    await uploadFilesToActiveRoom(files);
  };

  const hasDraggedFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types || []).includes("Files");

  const handleChatDragEnter = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsFileDragging(true);
  };

  const handleChatDragOver = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };

  const handleChatDragLeave = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) {
      setIsFileDragging(false);
    }
  };

  const handleChatDrop = async (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsFileDragging(false);
    const droppedFiles = Array.from(e.dataTransfer?.files || []);
    if (droppedFiles.length > 0) {
      await uploadFilesToActiveRoom(droppedFiles);
    }
  };

  // 파생 상태들
  const isActiveTeamHub = Boolean(
    activeRoomId && teamHubIds.includes(String(activeRoomId))
  );
  const activeRoomObj = useMemo(
    () =>
      rooms.find((r) => String(r.room_id) === String(activeRoomId)) || null,
    [rooms, activeRoomId]
  );
  const isActiveGroupRoom = Boolean(
    (activeRoomObj?.internal_chat_room?.room_type || activeRoomType) ===
      "GROUP" ||
      isActiveTeamHub ||
      roomMembers.length > 2
  );
  const activeRoomMembers = useMemo(
    () =>
      isActiveGroupRoom
        ? roomMembers.filter((m: any) => m.is_active !== false)
        : roomMembers,
    [isActiveGroupRoom, roomMembers]
  );
  const isActiveRoomPinned = Boolean(
    activeRoomId && userPrefs.pinnedRoomIds.includes(String(activeRoomId))
  );
  const currentPinText = activeRoomId ? pinsByRoom[activeRoomId] || "" : "";
  const currentNoticeHistory = activeRoomId
    ? noticeHistoryByRoom[activeRoomId] || []
    : [];
  const currentImportantItems = activeRoomId
    ? importantByRoom[activeRoomId] || []
    : [];
  const importantMessageIdSet = useMemo(
    () => new Set(currentImportantItems.map((it) => String(it.message_id))),
    [currentImportantItems]
  );

  const participantList = useMemo<TeamHubParticipantInfo[]>(() => {
    return activeRoomMembers.map((m: any) => {
      const inst = unwrap(m.instructor) as AcademyInstructor | undefined;
      const id = String(m.instructor_id);
      const isMe = id === String(instId);
      const pos = inst?.chat_position || inst?.position || "선생님";
      const dept = inst?.department || "";
      const avatar = resolveProfileUrl(inst?.profile_image_url) || null;
      return {
        id,
        isMe,
        name: inst?.name || "구성원",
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
        rawInst: inst
          ? { ...inst, instructor_id: id, _displayPos: pos }
          : undefined,
      };
    });
  }, [activeRoomMembers, instId]);

  // @멘션 후보 계산
  const mentionCandidates = useMemo(() => {
    const q = mentionState.query.trim().toLowerCase();
    const list: {
      key: string;
      insertName: string;
      displayLabel: string;
      subLabel: string;
      avatar: string | null;
      isAll?: boolean;
    }[] = [
      {
        key: "__all__",
        insertName: "전체",
        displayLabel: "@전체",
        subLabel: "방 참여자 전체에게 알리기",
        avatar: null,
        isAll: true,
      },
      ...participantList.map((p) => ({
        key: p.id,
        insertName: p.name.replace(/\s+/g, ""),
        displayLabel: p.name,
        subLabel: p.pos || p.dept || "참여자",
        avatar: p.avatar,
      })),
    ];
    if (!q) return list;
    return list.filter(
      (c) =>
        c.displayLabel.toLowerCase().includes(q) ||
        c.insertName.toLowerCase().includes(q) ||
        c.subLabel.toLowerCase().includes(q)
    );
  }, [mentionState.query, participantList]);

  const handleChatInputChange = (val: string, caret: number) => {
    setChatInput(val);
    activeChannelRef.current?.send({
      type: "broadcast",
      event: "typing",
      payload: { sender_id: instId, sender_name: instName },
    });

    if (!isActiveGroupRoom) {
      if (mentionState.open) {
        setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
      }
      return;
    }

    const beforeCaret = val.slice(0, caret);
    const match = beforeCaret.match(/(?:^|\s)@([^\s@]*)$/);
    if (match) {
      const startIdx = beforeCaret.lastIndexOf("@");
      setMentionState({
        open: true,
        startIdx,
        query: match[1] || "",
        cursor: 0,
      });
    } else if (mentionState.open) {
      setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    }
  };

  const applyMentionCandidate = (insertName: string) => {
    const el = chatInputRef.current;
    const caret = el?.selectionStart ?? chatInput.length;
    const startIdx =
      mentionState.startIdx >= 0 ? mentionState.startIdx : chatInput.lastIndexOf("@");
    if (startIdx < 0) return;
    const nextVal = `${chatInput.slice(0, startIdx)}@${insertName} ${chatInput.slice(caret)}`;
    const nextCaret = startIdx + insertName.length + 2;
    setChatInput(nextVal);
    setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const triggerMentionButton = () => {
    const el = chatInputRef.current;
    const caret = el?.selectionStart ?? chatInput.length;
    const needsSpace = caret > 0 && !/\s/.test(chatInput[caret - 1]);
    const prefix = needsSpace ? " @" : "@";
    const nextVal = `${chatInput.slice(0, caret)}${prefix}${chatInput.slice(caret)}`;
    const atIndex = caret + (needsSpace ? 1 : 0);
    setChatInput(nextVal);
    setMentionState({ open: true, startIdx: atIndex, query: "", cursor: 0 });
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(atIndex + 1, atIndex + 1);
      }
    });
  };

  const displayedMessages = useMemo(() => {
    if (!msgSearchOpen || !msgSearchQuery.trim()) return messages;
    const q = msgSearchQuery.trim().toLowerCase();
    return messages.filter((m) =>
      getChatMessagePreview(m.content, 500).toLowerCase().includes(q)
    );
  }, [messages, msgSearchOpen, msgSearchQuery]);

  // 일반 대화방 좌측 요약용 공유 파일 목록
  const normalRoomFiles = useMemo(() => {
    const items: { id: string; name: string; sender: string; created_at: string }[] = [];
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      const parsed = parseChatMessageContent(String(m.content || ""));
      if (parsed.attachment) {
        const sender = participantList.find(
          (p) => p.id === String(m.sender_id)
        );
        items.push({
          id: String(m.message_id),
          name: parsed.attachment.name || "첨부파일",
          sender: sender?.name || "구성원",
          created_at: m.created_at,
        });
      }
      if (items.length >= 20) break;
    }
    return items;
  }, [messages, participantList]);

  const teamHubRoomsSummary = useMemo(
    () => rooms.filter((r) => teamHubIds.includes(String(r.room_id))),
    [rooms, teamHubIds]
  );

  if (canUseChat === false) {
    return (
      <div className="flex-1 flex items-center justify-center p-8">
        <div className="max-w-md bg-white rounded-2xl border border-slate-200 p-8 text-center shadow-sm">
          <div className="text-3xl mb-3">🔒</div>
          <h2 className="text-base font-extrabold text-slate-800">
            사내 메신저 접근 권한이 없습니다
          </h2>
          <p className="text-xs text-slate-500 mt-2 leading-relaxed">
            원장님 또는 관리자에게 권한 관리 페이지에서 메신저 사용 권한을 요청해 주세요.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 min-h-0 flex overflow-hidden mx-4 mb-4 rounded-2xl border border-slate-200 bg-white shadow-sm">
      {/* 좌측 패널: 팀 허브 6탭 워크스페이스 OR 일반방 참여자·파일·공지 요약 */}
      {leftHubOpen &&
        (activeRoomId && isActiveTeamHub ? (
          <HqTeamHubPanel
            activeRoomId={activeRoomId}
            activeRoomName={activeRoomName}
            messages={messages}
            participants={participantList}
            myInstId={instId}
            myName={instName}
            pinnedText={currentPinText}
            noticeHistory={currentNoticeHistory}
            importantItems={currentImportantItems}
            activeTab={teamHubTab}
            onChangeTab={setTeamHubTab}
            onSavePinnedText={(text, sourceMessageId) =>
              handleSaveRoomPin(activeRoomId, text, sourceMessageId)
            }
            onDeleteNoticeHistory={(noticeId) =>
              handleDeleteNoticeHistory(activeRoomId, noticeId)
            }
            onToggleImportant={(item) =>
              handleToggleImportantMessage(activeRoomId, item)
            }
            onRefreshContext={() => {
              void loadMessengerMeta();
            }}
            onQuickStartDirect={(inst) => {
              void handleCreateOrOpenDirect(
                inst.instructor_id,
                inst.name,
                inst._displayPos || inst.chat_position || inst.position
              );
            }}
            onInviteMembers={() => setInviteModalOpen(true)}
          />
        ) : (
          <aside className="hidden lg:flex w-[360px] xl:w-[380px] shrink-0 border-r border-slate-200 bg-white flex-col overflow-hidden">
            {activeRoomId ? (
            <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
              <div className="px-4 py-3 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between">
                <div className="min-w-0">
                  <h2 className="text-xs font-extrabold text-slate-800 truncate">
                    대화방 정보
                  </h2>
                  <p className="text-[11px] text-slate-500 truncate mt-0.5">
                    {activeRoomName}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setNoticeModalOpen(true)}
                  className="px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 border border-amber-200 text-amber-800 text-[11px] font-extrabold shrink-0"
                >
                  📌 공지 {currentNoticeHistory.length}
                </button>
              </div>

              <div className="flex-1 overflow-y-auto custom-scroll p-3.5 space-y-4">
                {/* 참여 멤버 */}
                <div>
                  <div className="text-[11px] font-extrabold text-slate-500 mb-2 flex items-center justify-between gap-2">
                    <span>👥 참여 멤버 ({participantList.length}명)</span>
                    <button
                      type="button"
                      onClick={() => setInviteModalOpen(true)}
                      className="px-2 py-0.5 rounded-lg bg-blue-50 hover:bg-blue-100 border border-blue-200 text-brand text-[10.5px] font-extrabold transition-colors"
                    >
                      👤+ 초대
                    </button>
                  </div>
                  <div className="space-y-1">
                    {participantList.map((p) => (
                      <div
                        key={p.id}
                        className="flex items-center gap-2.5 px-2.5 py-2 rounded-xl hover:bg-slate-50 transition-colors"
                      >
                        <div className="w-8 h-8 rounded-full bg-slate-200 flex items-center justify-center text-xs font-bold text-slate-600 overflow-hidden shrink-0">
                          {p.avatar ? (
                            <img
                              src={p.avatar}
                              alt=""
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            p.name.slice(0, 1)
                          )}
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="text-xs font-bold text-slate-800 truncate">
                            {p.name}{" "}
                            {p.isMe && (
                              <span className="text-brand font-extrabold">
                                (나)
                              </span>
                            )}
                          </div>
                          <div className="text-[11px] text-slate-400 truncate">
                            {p.pos}
                          </div>
                        </div>
                        {!p.isMe && p.rawInst && (
                          <button
                            type="button"
                            onClick={() =>
                              void handleCreateOrOpenDirect(
                                p.id,
                                p.name,
                                p.pos
                              )
                            }
                            className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-blue-50 text-[10.5px] font-bold text-slate-600 hover:text-brand"
                          >
                            1:1
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>

                {/* 최근 공유 파일 */}
                <div>
                  <div className="text-[11px] font-extrabold text-slate-500 mb-2">
                    📎 최근 공유 파일 ({normalRoomFiles.length})
                  </div>
                  {normalRoomFiles.length === 0 ? (
                    <div className="text-[11.5px] text-slate-400 bg-slate-50 rounded-xl p-3 text-center">
                      공유된 파일이 없습니다.
                    </div>
                  ) : (
                    <div className="space-y-1.5">
                      {normalRoomFiles.map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => scrollToChatMessageElement(f.id)}
                          className="w-full text-left px-3 py-2 rounded-xl border border-slate-100 hover:border-blue-200 hover:bg-blue-50/40 transition-colors"
                        >
                          <div className="text-xs font-bold text-slate-700 truncate">
                            📄 {f.name}
                          </div>
                          <div className="text-[10.5px] text-slate-400 mt-0.5">
                            {f.sender} ·{" "}
                            {new Date(f.created_at).toLocaleDateString("ko-KR")}
                          </div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col p-4 overflow-y-auto custom-scroll">
              <div className="rounded-2xl bg-indigo-50/70 border border-indigo-100 p-4 mb-4">
                <div className="text-xs font-extrabold text-indigo-800 flex items-center gap-1.5">
                  <span>🏛️</span> 참여 중인 팀 허브 ({teamHubRoomsSummary.length})
                </div>
                <p className="text-[11px] text-indigo-700/80 mt-1 leading-relaxed">
                  본부에서 초대된 팀 허브 대화방을 열면 멤버·파일함·중요·공지 이력·@멘션 기능이 자동으로 열립니다.
                </p>
              </div>
              {teamHubRoomsSummary.length === 0 ? (
                <div className="text-center py-8 text-xs text-slate-400 font-bold">
                  현재 초대된 팀 허브가 없습니다.
                </div>
              ) : (
                <div className="space-y-2">
                  {teamHubRoomsSummary.map((r) => (
                    <button
                      key={r.room_id}
                      type="button"
                      onClick={() =>
                        void openRoom(
                          r.room_id,
                          r.displayTitle,
                          r.internal_chat_room?.room_type
                        )
                      }
                      className="w-full text-left p-3 rounded-xl border border-indigo-200/80 bg-white hover:bg-indigo-50/40 shadow-2xs transition-colors flex items-center gap-2.5"
                    >
                      <span className="w-9 h-9 rounded-xl bg-indigo-100 text-indigo-700 flex items-center justify-center text-base shrink-0">
                        🏛️
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-xs font-extrabold text-slate-800 truncate">
                          {r.displayTitle}
                        </div>
                        <div className="text-[11px] text-slate-400 truncate mt-0.5">
                          {r.latestMsg
                            ? getChatMessagePreview(r.latestMsg.content, 24)
                            : "대화 내역 없음"}
                        </div>
                      </div>
                      {r.unreadCount > 0 && (
                        <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-bold">
                          {r.unreadCount}
                        </span>
                      )}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          </aside>
        ))}

      {/* 중앙: 대화 영역 */}
      <section
        onDragEnter={handleChatDragEnter}
        onDragOver={handleChatDragOver}
        onDragLeave={handleChatDragLeave}
        onDrop={(e) => void handleChatDrop(e)}
        className="flex-1 flex flex-col min-w-0 bg-[#f1f3f5] relative overflow-hidden"
      >
        {activeRoomId && isFileDragging && (
          <div className="absolute inset-0 z-40 bg-brand/15 backdrop-blur-[2px] border-2 border-dashed border-brand m-3 rounded-2xl flex flex-col items-center justify-center pointer-events-none">
            <div className="bg-white/95 px-6 py-4 rounded-2xl shadow-lg border border-blue-200 text-center">
              <div className="text-3xl mb-1.5">📎</div>
              <div className="text-sm font-extrabold text-brand">
                여기에 파일을 놓으면 바로 전송됩니다
              </div>
              <div className="text-[11px] font-bold text-slate-500 mt-0.5">
                이미지·PDF·문서 등 여러 파일을 한 번에 올릴 수 있습니다
              </div>
            </div>
          </div>
        )}
        {activeRoomId ? (
          <>
            {/* 상단 방 헤더 */}
            <div className="bg-white px-4 py-3 border-b border-slate-200 flex items-center justify-between gap-2 shrink-0 z-10 shadow-2xs">
              <div className="flex items-center gap-2 min-w-0">
                <button
                  type="button"
                  onClick={() => setLeftHubOpen((v) => !v)}
                  className="hidden lg:inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-slate-200 hover:bg-slate-50 text-xs font-bold text-slate-600 shrink-0"
                >
                  {leftHubOpen ? "◧ 접기" : "◨ 허브 열기"}
                </button>
                <button
                  type="button"
                  onClick={() => setActiveRoomId(null)}
                  className="md:hidden p-1.5 text-slate-500 hover:bg-slate-100 rounded-lg shrink-0"
                >
                  ←
                </button>
                {isActiveTeamHub && (
                  <span className="px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-700 border border-indigo-200 text-[11px] font-extrabold shrink-0">
                    🏛️ 팀 허브
                  </span>
                )}
                <h1
                  onClick={handleRenameRoom}
                  className="font-extrabold text-slate-800 text-[15px] truncate cursor-pointer hover:text-brand"
                  title="클릭하여 방 이름 변경"
                >
                  {activeRoomName}
                </h1>
                <button
                  type="button"
                  onClick={handleRenameRoom}
                  className="text-slate-400 hover:text-brand text-xs shrink-0"
                  title="방 이름 수정"
                >
                  ✏️
                </button>
                <span className="text-xs font-bold text-slate-400 shrink-0">
                  {activeRoomMembers.length}명
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setInviteModalOpen(true)}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-extrabold border border-blue-200 bg-blue-50/80 hover:bg-blue-100 text-brand transition-colors"
                  title={
                    activeRoomType === "GROUP"
                      ? "현재 대화방에 다른 구성원 초대"
                      : "대화상대를 추가하여 새 그룹 대화방 시작"
                  }
                >
                  👤+ 초대
                </button>
                {canPromoteTeamHub && activeRoomType === "GROUP" && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleToggleTeamHub(activeRoomId, !isActiveTeamHub)
                    }
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-extrabold border transition-colors ${
                      isActiveTeamHub
                        ? "bg-indigo-600 text-white border-indigo-600 hover:bg-indigo-700"
                        : "bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100"
                    }`}
                  >
                    {isActiveTeamHub ? "🏛️ 허브 해제" : "🏛️ 팀 허브 승격"}
                  </button>
                )}
                {!isActiveTeamHub && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleTogglePinRoom(activeRoomId, !isActiveRoomPinned)
                    }
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                      isActiveRoomPinned
                        ? "bg-amber-50 text-amber-700 border-amber-200"
                        : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                    }`}
                    title="대화방 목록 상단에 고정"
                  >
                    {isActiveRoomPinned ? "📌 고정됨" : "📌 고정"}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setNoticeModalOpen(true)}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-bold border border-slate-200 bg-white hover:bg-amber-50 text-slate-600 hover:text-amber-700 transition-colors"
                  title="방 공지 및 이전 공지 이력"
                >
                  📢 공지
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMsgSearchOpen((v) => !v);
                    setMsgSearchQuery("");
                  }}
                  className={`px-2.5 py-1.5 rounded-lg text-xs font-bold border transition-colors ${
                    msgSearchOpen
                      ? "bg-brand text-white border-brand"
                      : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                  }`}
                >
                  🔍 검색
                </button>
              </div>
            </div>

            {/* 방 내 검색바 */}
            {msgSearchOpen && (
              <div className="bg-white border-b border-slate-200 px-4 py-2 flex items-center gap-2 shrink-0">
                <input
                  type="text"
                  value={msgSearchQuery}
                  onChange={(e) => setMsgSearchQuery(e.target.value)}
                  placeholder="이 대화방에서 검색..."
                  className="flex-1 bg-slate-100 rounded-lg px-3 py-1.5 text-xs font-bold text-slate-800 focus:outline-none focus:ring-1 focus:ring-brand"
                  autoFocus
                />
                <span className="text-[11px] font-bold text-slate-400">
                  {displayedMessages.length}건
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setMsgSearchOpen(false);
                    setMsgSearchQuery("");
                  }}
                  className="text-xs font-bold text-slate-400 hover:text-slate-700 px-1.5"
                >
                  닫기
                </button>
              </div>
            )}

            {/* 상단 공지 배너 */}
            {(currentPinText || currentNoticeHistory.length > 0) && (
              <div
                onClick={() => setNoticeModalOpen(true)}
                className="bg-amber-50 hover:bg-amber-100/70 border-b border-amber-200/80 px-4 py-2 flex items-center justify-between gap-3 cursor-pointer transition-colors shrink-0"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="text-xs font-extrabold text-amber-700 shrink-0">
                    📌 공지
                  </span>
                  <span className="text-xs font-bold text-amber-950 truncate">
                    {currentPinText || "이전 공지 이력을 확인하세요"}
                  </span>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <span className="text-[11px] font-bold text-amber-700">
                    {currentNoticeHistory.length > 1
                      ? `이전 공지 ${currentNoticeHistory.length - 1}건 ▾`
                      : "공지 이력 ▾"}
                  </span>
                  {currentPinText && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleSaveRoomPin(activeRoomId, "");
                      }}
                      className="text-[11px] font-bold text-amber-700/80 hover:text-rose-600"
                    >
                      해제
                    </button>
                  )}
                </div>
              </div>
            )}

            {/* 메시지 목록 */}
            <div
              ref={messagesScrollRef}
              className="flex-1 overflow-y-auto overflow-x-hidden p-4 sm:p-5 flex flex-col gap-3 custom-scroll"
            >
              {displayedMessages.length === 0 ? (
                <div className="text-center text-slate-400 font-bold text-sm mt-20">
                  {msgSearchOpen && msgSearchQuery.trim()
                    ? `'${msgSearchQuery}' 검색 결과가 없습니다.`
                    : "대화를 시작해보세요."}
                </div>
              ) : (
                displayedMessages.map((msg) => {
                  if (isSystemChatMessage(msg.content)) {
                    return (
                      <div
                        key={msg.message_id}
                        id={`chat-msg-${msg.message_id}`}
                        className="flex justify-center my-1.5"
                      >
                        <span className="px-3.5 py-1 rounded-full bg-slate-900/8 text-[11.5px] font-bold text-slate-500 text-center">
                          {extractSystemChatText(msg.content)}
                        </span>
                      </div>
                    );
                  }
                  const isMe = String(msg.sender_id) === String(instId);
                  const msgTimeMs = new Date(msg.created_at).getTime();
                  const unreadBy = activeRoomMembers.filter(
                    (m: any) =>
                      String(m.instructor_id) !== String(msg.sender_id) &&
                      new Date(
                        m.last_read_at || "1970-01-01T00:00:00Z"
                      ).getTime() < msgTimeMs
                  ).length;
                  const senderInfo = resolveMessageSenderMeta({
                    senderId: String(msg.sender_id),
                    roomMembers,
                    allInstructors,
                    hqMembers: hqMembersForTree,
                  });
                  const avatarUrl = resolveProfileUrl(
                    senderInfo.profile_image_url || undefined
                  );
                  const isFlagged = importantMessageIdSet.has(
                    String(msg.message_id)
                  );

                  return (
                    <div
                      key={msg.message_id}
                      id={`chat-msg-${msg.message_id}`}
                      className={`group/msg flex w-full mb-1 transition-all ${
                        isMe ? "justify-end" : "justify-start"
                      }`}
                    >
                      {!isMe && (
                        <div className="relative w-9 h-9 bg-slate-300 rounded-full flex justify-center items-center text-white text-xs shrink-0 overflow-hidden shadow-2xs mr-2">
                          <span className="absolute z-0 font-bold text-[14px]">
                            {senderInfo?.name?.slice(0, 1) || "T"}
                          </span>
                          {avatarUrl && (
                            <img
                              src={avatarUrl}
                              alt=""
                              className="absolute w-full h-full object-cover z-10"
                              onError={(e) => {
                                e.currentTarget.style.display = "none";
                              }}
                            />
                          )}
                        </div>
                      )}
                      <div
                        className={`flex flex-col max-w-[78%] ${
                          isMe ? "items-end" : "items-start"
                        }`}
                      >
                        {!isMe && (
                          <span className="text-[12px] font-bold text-slate-600 mb-1 ml-1">
                            {senderInfo?.name || "구성원"}{" "}
                            <span className="font-normal text-xs text-slate-400 ml-0.5">
                              {senderInfo?.chat_position ||
                                senderInfo?.position ||
                                ""}
                            </span>
                          </span>
                        )}
                        <div
                          className={`flex items-end gap-1.5 ${
                            isMe ? "flex-row-reverse" : "flex-row"
                          }`}
                        >
                          <div
                            className={`px-4 py-2.5 rounded-2xl shadow-2xs text-[14px] leading-relaxed break-words font-medium ${
                              isMe
                                ? "bg-slate-800 text-white rounded-tr-sm"
                                : "bg-white text-slate-800 rounded-tl-sm border border-slate-100"
                            } ${isFlagged ? "ring-2 ring-rose-400/80" : ""}`}
                          >
                            <ChatBubbleBody
                              content={String(msg.content || "")}
                              tone={isMe ? "dark" : "light"}
                              onJumpToMessage={scrollToChatMessageElement}
                            />
                          </div>
                          <div
                            className={`flex flex-col shrink-0 text-xs text-slate-500 font-bold ${
                              isMe ? "items-end" : "items-start"
                            }`}
                          >
                            <div className="opacity-0 group-hover/msg:opacity-100 flex items-center gap-1 mb-0.5 transition-opacity">
                              <button
                                type="button"
                                onClick={() => {
                                  setReplyTarget({
                                    id: String(msg.message_id),
                                    sender: isMe
                                      ? instName
                                      : senderInfo?.name || "구성원",
                                    text: getChatMessagePreview(msg.content, 60),
                                  });
                                  chatInputRef.current?.focus();
                                }}
                                title="답장"
                                className="text-[11px] text-slate-400 hover:text-brand px-1"
                              >
                                ↩ 답장
                              </button>
                              {isActiveTeamHub && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleToggleImportantMessage(
                                      activeRoomId,
                                      {
                                        message_id: String(msg.message_id),
                                        content: String(msg.content || ""),
                                        sender_id: String(msg.sender_id || ""),
                                        sender_name: isMe
                                          ? instName
                                          : senderInfo?.name || "구성원",
                                        message_created_at: String(
                                          msg.created_at || ""
                                        ),
                                      }
                                    )
                                  }
                                  title={
                                    isFlagged
                                      ? "중요 설정 해제"
                                      : "중요 설정 (참여자 전원 공유)"
                                  }
                                  className={`text-[11px] px-0.5 ${
                                    isFlagged
                                      ? "text-rose-600"
                                      : "text-slate-400 hover:text-rose-500"
                                  }`}
                                >
                                  🚩
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() =>
                                  void handleSaveRoomPin(
                                    activeRoomId,
                                    getChatMessagePreview(msg.content, 160),
                                    String(msg.message_id)
                                  )
                                }
                                title="이 메시지를 공지로 고정"
                                className="text-[11px] text-slate-400 hover:text-amber-600 px-0.5"
                              >
                                📌
                              </button>
                              {isMe && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    void handleDeleteMessage(
                                      activeRoomId,
                                      String(msg.message_id)
                                    )
                                  }
                                  title="내가 보낸 메시지 삭제"
                                  className="text-[11px] text-slate-400 hover:text-rose-600 px-0.5"
                                >
                                  🗑️ 삭제
                                </button>
                              )}
                            </div>
                            {isActiveTeamHub && isFlagged && (
                              <button
                                type="button"
                                onClick={() => {
                                  setLeftHubOpen(true);
                                  setTeamHubTab("IMPORTANT");
                                }}
                                className="text-[10.5px] font-extrabold text-rose-600 mb-0.5 hover:underline"
                              >
                                🚩 중요
                              </button>
                            )}
                            {unreadBy > 0 && (
                              <span className="text-amber-600 font-extrabold mb-0.5 tabular-nums">
                                {unreadBy}
                              </span>
                            )}
                            <span className="whitespace-nowrap">
                              {new Date(msg.created_at).toLocaleTimeString(
                                "ko-KR",
                                { hour: "2-digit", minute: "2-digit" }
                              )}
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}

              {typingStaffName && (
                <div className="flex justify-start w-full mb-1 mt-2">
                  <div className="px-4 py-2 rounded-2xl bg-white text-slate-400 text-xs font-bold border border-slate-200 animate-pulse">
                    {typingStaffName}님이 메시지를 입력 중입니다...
                  </div>
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            {replyTarget && (
              <div className="bg-slate-50 border-t border-slate-200 px-5 py-2 flex items-center justify-between gap-3 z-10">
                <div className="min-w-0 flex-1 border-l-2 border-brand pl-3">
                  <div className="text-xs font-extrabold text-brand truncate">
                    ↩ {replyTarget.sender}님에게 답장
                  </div>
                  <div className="text-xs text-slate-500 truncate">
                    {replyTarget.text}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setReplyTarget(null)}
                  className="text-xs font-extrabold text-slate-400 hover:text-slate-700 px-2 py-1"
                >
                  ✕
                </button>
              </div>
            )}

            {/* 입력창 + @멘션 자동완성 (그룹 대화방 전용) */}
            <div className="bg-white p-4 border-t border-slate-200 flex items-end gap-2 z-10 relative">
              {isActiveGroupRoom &&
                mentionState.open &&
                mentionCandidates.length > 0 && (
                <div className="absolute left-4 right-4 bottom-full mb-2 max-w-sm rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden z-30">
                  <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-100 text-[10.5px] font-extrabold text-slate-500 flex items-center justify-between">
                    <span>@ 멘션 대상 선택</span>
                    <span className="text-slate-400">↑↓ 이동 · Enter 선택</span>
                  </div>
                  <div className="max-h-56 overflow-y-auto custom-scroll py-1">
                    {mentionCandidates.map((cand, idx) => {
                      const active = idx === mentionState.cursor;
                      return (
                        <button
                          key={cand.key}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyMentionCandidate(cand.insertName);
                          }}
                          className={`w-full px-3 py-2 flex items-center gap-2.5 text-left transition-colors ${
                            active
                              ? "bg-blue-50 text-brand"
                              : "hover:bg-slate-50 text-slate-800"
                          }`}
                        >
                          {cand.isAll ? (
                            <span className="w-7 h-7 rounded-full bg-indigo-100 text-indigo-700 font-black text-xs flex items-center justify-center shrink-0">
                              @
                            </span>
                          ) : (
                            <span className="relative w-7 h-7 rounded-full bg-slate-200 text-slate-700 font-extrabold text-[11px] flex items-center justify-center overflow-hidden shrink-0">
                              <span>{cand.displayLabel.slice(0, 1)}</span>
                              {cand.avatar && (
                                <img
                                  src={cand.avatar}
                                  alt=""
                                  className="absolute inset-0 w-full h-full object-cover"
                                  onError={(e) => {
                                    e.currentTarget.style.display = "none";
                                  }}
                                />
                              )}
                            </span>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="text-xs font-extrabold truncate">
                              {cand.displayLabel}
                            </div>
                            <div className="text-[10.5px] text-slate-400 truncate">
                              {cand.subLabel}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={handleFileSelect}
              />
              <button
                type="button"
                disabled={uploadingFile}
                onClick={() => fileInputRef.current?.click()}
                title="사진·파일 첨부"
                className="w-11 h-11 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-200 text-slate-600 flex items-center justify-center shrink-0 transition-colors disabled:opacity-50"
              >
                {uploadingFile ? (
                  <span className="w-4 h-4 rounded-full border-2 border-brand border-t-transparent animate-spin" />
                ) : (
                  <span className="text-lg">📎</span>
                )}
              </button>
              {isActiveGroupRoom && (
                <button
                  type="button"
                  onClick={triggerMentionButton}
                  title="@ 멤버 멘션"
                  className="w-11 h-11 rounded-xl bg-slate-100 hover:bg-blue-50 border border-slate-200 hover:border-blue-200 text-slate-600 hover:text-brand font-black text-base flex items-center justify-center shrink-0 transition-colors"
                >
                  @
                </button>
              )}
              <textarea
                ref={chatInputRef}
                rows={2}
                value={chatInput}
                onChange={(e) =>
                  handleChatInputChange(
                    e.target.value,
                    e.target.selectionStart ?? e.target.value.length
                  )
                }
                onKeyDown={(e) => {
                  if (
                    isActiveGroupRoom &&
                    mentionState.open &&
                    mentionCandidates.length > 0
                  ) {
                    if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setMentionState((prev) => ({
                        ...prev,
                        cursor: (prev.cursor + 1) % mentionCandidates.length,
                      }));
                      return;
                    }
                    if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setMentionState((prev) => ({
                        ...prev,
                        cursor:
                          (prev.cursor - 1 + mentionCandidates.length) %
                          mentionCandidates.length,
                      }));
                      return;
                    }
                    if (
                      (e.key === "Enter" && !e.shiftKey) ||
                      e.key === "Tab"
                    ) {
                      e.preventDefault();
                      const chosen =
                        mentionCandidates[mentionState.cursor] ||
                        mentionCandidates[0];
                      if (chosen) applyMentionCandidate(chosen.insertName);
                      return;
                    }
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setMentionState({
                        open: false,
                        startIdx: -1,
                        query: "",
                        cursor: 0,
                      });
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    void sendMsg();
                  }
                }}
                className="flex-1 bg-slate-100 rounded-xl px-4 py-3 text-[14px] font-bold text-slate-800 resize-none focus:outline-none focus:ring-2 focus:ring-slate-300 custom-scroll"
                placeholder={
                  isActiveGroupRoom
                    ? "메시지를 입력하세요 (@ 멘션 · Shift+Enter 줄바꿈)"
                    : "메시지를 입력하세요 (Shift+Enter 줄바꿈)"
                }
              />
              <button
                type="button"
                onClick={() => void sendMsg()}
                disabled={!chatInput.trim()}
                className="px-5 py-3.5 bg-brand text-white rounded-xl hover:bg-blue-900 font-bold text-xs transition-colors shadow-sm disabled:opacity-50 shrink-0"
              >
                전송
              </button>
            </div>
          </>
        ) : (
          <div className="flex-1 flex flex-col items-center justify-center text-slate-400 p-6 text-center relative">
            {!leftHubOpen && (
              <button
                type="button"
                onClick={() => setLeftHubOpen(true)}
                className="hidden lg:inline-flex absolute left-4 top-4 px-3 py-1.5 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-bold text-slate-600 shadow-2xs"
              >
                ◨ 허브 열기
              </button>
            )}
            <div className="max-w-sm bg-white/95 rounded-3xl border border-slate-200/80 p-8 shadow-xs">
              <div className="w-14 h-14 mx-auto bg-indigo-50 text-indigo-600 rounded-2xl border border-indigo-100 flex items-center justify-center mb-3.5 text-2xl">
                💬
              </div>
              <p className="font-extrabold text-sm text-slate-800">
                사내 메신저 · 팀 허브 워크스페이스
              </p>
              <p className="text-xs text-slate-500 mt-1.5 leading-relaxed break-keep">
                우측 대화방 목록에서 참여 중인 팀 허브나 대화방을 선택하거나, 전사 조직도에서 본부·지점 구성원과 바로 대화를 시작하세요.
              </p>
            </div>
          </div>
        )}
      </section>

      {/* 우측 패널: 대화방 목록 (3섹션 드래그) | 전사 조직도 */}
      <aside
        className={`${
          activeRoomId ? "hidden md:flex" : "flex"
        } w-full md:w-[340px] flex-col bg-white border-l border-slate-200 shrink-0 z-10`}
      >
        <div className="flex px-4 pt-3 bg-slate-50 border-b border-slate-200 gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setRightTab("list")}
            className={`flex-1 py-2.5 text-[13px] font-extrabold border-b-2 transition-colors ${
              rightTab === "list"
                ? "border-brand text-brand"
                : "border-transparent text-slate-400 hover:text-slate-600"
            }`}
          >
            대화방 목록 ({rooms.length})
          </button>
          <button
            type="button"
            onClick={() => setRightTab("org")}
            className={`flex-1 py-2.5 text-[13px] font-extrabold border-b-2 transition-colors ${
              rightTab === "org"
                ? "border-brand text-brand"
                : "border-transparent text-slate-400 hover:text-slate-600"
            }`}
          >
            전사 조직도
          </button>
        </div>

        {rightTab === "list" ? (
          <div className="flex-1 overflow-y-auto custom-scroll p-3 bg-slate-50/40">
            <HqDraggableRoomList
              rooms={rooms}
              activeRoomId={activeRoomId}
              teamHubIds={teamHubIds}
              userPrefs={userPrefs}
              onOpenRoom={(roomId, displayTitle) => {
                const matched = rooms.find((r) => r.room_id === roomId);
                void openRoom(
                  roomId,
                  displayTitle,
                  matched?.internal_chat_room?.room_type
                );
              }}
              onDeleteRoom={handleDeleteRoom}
              onTogglePinRoom={handleTogglePinRoom}
              onSaveSectionOrder={handleSaveRoomOrder}
              onStartNewChat={() => setRightTab("org")}
            />
          </div>
        ) : (
          <div className="flex-1 flex flex-col min-h-0 relative bg-slate-50/40">
            <div className="p-3 bg-white border-b border-slate-200 shrink-0">
              <input
                type="text"
                value={orgSearchKeyword}
                onChange={(e) => setOrgSearchKeyword(e.target.value)}
                placeholder="이름·부서·지점 검색"
                className="w-full bg-slate-100 rounded-xl px-3.5 py-2 text-xs font-bold text-slate-700 focus:outline-none focus:ring-1 focus:ring-brand"
              />
            </div>
            <div className="flex-1 overflow-y-auto custom-scroll p-3 pb-20">
              {isDirLoading && allInstructors.length === 0 ? (
                <div className="text-center py-10 text-xs font-bold text-slate-400">
                  조직도를 불러오는 중...
                </div>
              ) : (
                <HqOrgAccordionTree
                  key={myTenantName || "academy"}
                  variant="drawer"
                  instructors={allInstructors}
                  hqMembers={hqMembersForTree}
                  orgNodes={orgNodesForTree}
                  myInstId={instId}
                  myMember={null}
                  viewerIsItStrategy={viewerIsItStrategy}
                  searchKeyword={orgSearchKeyword}
                  selectedInstIds={selectedInstIds}
                  onToggleSelect={(id) =>
                    setSelectedInstIds((prev) =>
                      prev.includes(id)
                        ? prev.filter((x) => x !== id)
                        : [...prev, id]
                    )
                  }
                  onDirectChat={(inst) =>
                    void handleCreateOrOpenDirect(
                      inst.instructor_id,
                      inst.name,
                      inst._displayPos || inst.chat_position || inst.position
                    )
                  }
                  preferredTenantName={myTenantName}
                  expandAllMyTenantBranches={true}
                />
              )}
            </div>
            <div className="absolute bottom-0 left-0 right-0 p-3 bg-white border-t border-slate-200 shadow-[0_-4px_12px_rgba(0,0,0,0.04)] z-20">
              <button
                type="button"
                disabled={selectedInstIds.length === 0}
                onClick={() => void handleStartGroupChat()}
                className={`w-full py-2.5 rounded-xl font-extrabold text-xs transition-colors ${
                  selectedInstIds.length > 0
                    ? "bg-brand text-white hover:bg-blue-900 shadow-sm"
                    : "bg-slate-200 text-slate-400 cursor-not-allowed"
                }`}
              >
                {selectedInstIds.length > 0
                  ? `${selectedInstIds.length}명과 대화 시작`
                  : "대화 상대를 선택하세요"}
              </button>
            </div>
          </div>
        )}
      </aside>

      {activeRoomId && (
        <HqRoomNoticeHistoryModal
          isOpen={noticeModalOpen}
          roomName={activeRoomName}
          currentPin={currentPinText}
          history={currentNoticeHistory}
          onClose={() => setNoticeModalOpen(false)}
          onSavePin={(text, sourceMessageId) =>
            void handleSaveRoomPin(activeRoomId, text, sourceMessageId)
          }
          onDeleteHistory={(noticeId) =>
            void handleDeleteNoticeHistory(activeRoomId, noticeId)
          }
        />
      )}

      {activeRoomId && (
        <ChatRoomInviteModal
          isOpen={inviteModalOpen}
          onClose={() => setInviteModalOpen(false)}
          roomId={activeRoomId}
          roomName={activeRoomName}
          isGroupRoom={isActiveGroupRoom}
          existingMemberIds={activeRoomMembers.map((m: any) =>
            String(m.instructor_id)
          )}
          myInstId={instId}
          hqMembers={hqMembersForTree}
          orgNodes={orgNodesForTree}
          allInstructors={allInstructors}
          viewerIsItStrategy={viewerIsItStrategy}
          preferredTenantName={myTenantName}
          defaultNewGroupTitle={resolveUniqueGroupRoomTitle(
            "새 그룹 대화방",
            collectExistingRoomTitles(rooms)
          )}
          onInvited={(result: InviteMembersResult) => {
            if (result.mode === "CREATED_GROUP") {
              void loadRooms();
              void openRoom(result.room_id, result.title, "GROUP");
              return;
            }
            if (result.new_message) {
              setMessages((prev) =>
                mergeChatMessagesChronologically(prev, [result.new_message])
              );
            }
            void supabase
              .from("internal_chat_member")
              .select(
                "instructor_id, is_active, last_read_at, instructor(name, position, chat_position, profile_image_url)"
              )
              .eq("room_id", result.room_id)
              .then(({ data }) => {
                if (data) setRoomMembers(data);
              });
            void loadRooms();
          }}
        />
      )}
    </div>
  );
}

export default function AcademyMessengerPage() {
  return (
    <Suspense
      fallback={
        <div className="flex-1 flex items-center justify-center text-sm font-bold text-slate-400">
          메신저를 불러오는 중...
        </div>
      }
    >
      <AcademyMessengerWorkspace />
    </Suspense>
  );
}
