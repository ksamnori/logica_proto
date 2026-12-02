// src/components/hq/HqChatDrawer.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { useHqShell } from "./HqShellContext";
import ChatBubbleBody from "./messenger/ChatBubbleBody";
import HqDraggableRoomList from "./messenger/HqDraggableRoomList";
import HqOrgAccordionTree from "./messenger/HqOrgAccordionTree";
import HqRoomNoticeHistoryModal from "./messenger/HqRoomNoticeHistoryModal";
import ChatRoomInviteModal, {
  type InviteMembersResult,
} from "./messenger/ChatRoomInviteModal";
import HqTeamHubPanel, {
  type TeamHubParticipantInfo,
  type TeamHubTabKey,
} from "./messenger/HqTeamHubPanel";
import {
  EMPTY_USER_ROOM_PREFS,
  type HqChatImportantItem,
  type HqChatNoticeHistoryItem,
  type HqChatUserRoomPrefs,
} from "@/lib/hq/messengerHubTypes";
import {
  buildChatMessageContent,
  type ChatReplyMeta,
  collectExistingRoomTitles,
  computeSafeReadIso,
  extractSystemChatText,
  getChatMessagePreview,
  isChatRoomVisibleOnScreen,
  isSystemChatMessage,
  reactivateDirectRoomIfNeeded,
  resolveMessageSenderMeta,
  resolveUniqueGroupRoomTitle,
  ROOM_PINS_STORAGE_KEY,
  scrollToChatMessageElement,
  fetchLatestRoomMessages,
  mergeChatMessagesChronologically,
  uploadChatAttachmentFile,
  useChatAutoScrollToBottom,
  useSyncActiveChatRoomForPush,
} from "@/lib/hq/chatMessageHelper";
import { isHqAppActivelyVisible } from "@/lib/hq/hqAndroidBridge";
import { hqFetch, resolveStoragePublicUrl } from "@/lib/hq/clientApi";
import { fetchHqMessengerDirectory } from "@/lib/hq/messengerDirectoryClient";
import { useHqHref } from "@/lib/hq/hqRoutes";
import { toCanonicalHqPath } from "@/lib/hq/hqRouteUtils";

function formatShortTime(iso?: string | null): string {
  if (!iso) return "";
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  const now = new Date();
  const sameDay =
    dt.getFullYear() === now.getFullYear() &&
    dt.getMonth() === now.getMonth() &&
    dt.getDate() === now.getDate();
  if (sameDay) {
    return dt.toLocaleTimeString("ko-KR", {
      hour: "2-digit",
      minute: "2-digit",
    });
  }
  return `${dt.getMonth() + 1}.${dt.getDate()}`;
}

function formatDateDivider(iso: string): string {
  const dt = new Date(iso);
  if (Number.isNaN(dt.getTime())) return "";
  return dt.toLocaleDateString("ko-KR", {
    year: "numeric",
    month: "long",
    day: "numeric",
    weekday: "short",
  });
}

export default function HqChatDrawer() {
  const pathname = usePathname();
  const canonicalPath = toCanonicalHqPath(pathname);
  const router = useRouter();
  const hqHref = useHqHref();

  const {
    instId,
    me,
    members: hqMembers,
    companySettings,
    unreadChatCount,
    chatDrawerOpen,
    closeChatDrawer,
    refreshChatUnread,
  } = useHqShell();

  const instName = me?.name || "본부 구성원";

  const [tab, setTab] = useState<"list" | "new">("list");
  const [rooms, setRooms] = useState<any[]>([]);
  const [loadingRooms, setLoadingRooms] = useState(false);

  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [activeRoomName, setActiveRoomName] = useState("");
  const [messages, setMessages] = useState<any[]>([]);
  const [roomMembers, setRoomMembers] = useState<any[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [typingStaffName, setTypingStaffName] = useState<string | null>(null);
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
  const [canPromoteTeamHub, setCanPromoteTeamHub] = useState(false);
  const [hubDrawerOpen, setHubDrawerOpen] = useState(false);
  const [hubDrawerTab, setHubDrawerTab] = useState<TeamHubTabKey>("MEMBERS");
  const [noticeModalOpen, setNoticeModalOpen] = useState(false);
  const [mentionState, setMentionState] = useState<{
    open: boolean;
    startIdx: number;
    query: string;
    cursor: number;
  }>({ open: false, startIdx: -1, query: "", cursor: 0 });
  const [replyTarget, setReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [isFileDragging, setIsFileDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [allInstructors, setAllInstructors] = useState<any[]>([]);
  const [viewerIsItStrategy, setViewerIsItStrategy] = useState<
    boolean | undefined
  >(undefined);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [selectedInstIds, setSelectedInstIds] = useState<string[]>([]);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);

  const activeRoomIdRef = useRef<string | null>(null);
  const drawerOpenRef = useRef<boolean>(false);
  const activeChannelRef = useRef<any>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const typingTimerRef = useRef<any>(null);
  const hasAutoSelectedTabRef = useRef(false);

  useSyncActiveChatRoomForPush(activeRoomId, chatDrawerOpen);

  useEffect(() => {
    activeRoomIdRef.current = activeRoomId;
  }, [activeRoomId]);

  useEffect(() => {
    drawerOpenRef.current = chatDrawerOpen;
  }, [chatDrawerOpen]);

  // 전체화면 메신저 페이지 진입 시 미니 드로어 자동 닫기
  useEffect(() => {
    if (canonicalPath === "/hq/messenger" && chatDrawerOpen) {
      closeChatDrawer();
    }
  }, [canonicalPath, chatDrawerOpen, closeChatDrawer]);

  // ESC 키로 닫기
  useEffect(() => {
    if (!chatDrawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeChatDrawer();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [chatDrawerOpen, closeChatDrawer]);

  useChatAutoScrollToBottom(
    messagesScrollRef,
    chatDrawerOpen ? activeRoomId : null,
    messages.length,
    `${typingStaffName || ""}-${hubDrawerOpen}`
  );

  const loadRooms = useCallback(async () => {
    if (!instId) return;
    setLoadingRooms(true);
    try {
      const { data } = await supabase
        .from("internal_chat_member")
        .select(
          "room_id, internal_chat_room(title, room_type, created_at), last_read_at"
        )
        .eq("instructor_id", instId)
        .eq("is_active", true);

      const roomsWithData = await Promise.all(
        (data || []).map(async (r: any) => {
          const { data: msgs } = await supabase
            .from("internal_chat_message")
            .select("message_id, content, created_at, sender_id")
            .eq("room_id", r.room_id)
            .order("created_at", { ascending: false })
            .limit(40);

          let displayTitle = r.internal_chat_room?.title || "대화방";
          let displayAvatar: string | null = null;

          if (r.internal_chat_room?.room_type === "DIRECT") {
            const { data: otherMember } = await supabase
              .from("internal_chat_member")
              .select("instructor_id")
              .eq("room_id", r.room_id)
              .neq("instructor_id", instId)
              .maybeSingle();

            if (otherMember?.instructor_id) {
              const { data: instData } = await supabase
                .from("instructor")
                .select("name, position, chat_position, profile_image_url")
                .eq("instructor_id", otherMember.instructor_id)
                .maybeSingle();

              if (instData) {
                displayTitle = `${instData.name} ${
                  instData.chat_position || instData.position || "님"
                }`;
                displayAvatar = resolveStoragePublicUrl(
                  instData.profile_image_url
                );
              }
            }
          }

          const isRoomActive =
            drawerOpenRef.current &&
            isChatRoomVisibleOnScreen() &&
            String(r.room_id) === String(activeRoomIdRef.current);

          const unread = (msgs || []).filter(
            (m: any) =>
              m.sender_id !== instId &&
              !isSystemChatMessage(m.content) &&
              new Date(m.created_at) >
                new Date(r.last_read_at || "1970-01-01T00:00:00Z")
          ).length;

          return {
            ...r,
            displayTitle,
            displayAvatar,
            unreadCount: isRoomActive ? 0 : unread,
            latestMsg: msgs && msgs.length > 0 ? msgs[0] : null,
          };
        })
      );

      roomsWithData.sort((a, b) => {
        const aTime = a.latestMsg
          ? new Date(a.latestMsg.created_at).getTime()
          : new Date(a.internal_chat_room?.created_at || 0).getTime();
        const bTime = b.latestMsg
          ? new Date(b.latestMsg.created_at).getTime()
          : new Date(b.internal_chat_room?.created_at || 0).getTime();
        return bTime - aTime;
      });

      setRooms(roomsWithData);
      if (!hasAutoSelectedTabRef.current) {
        hasAutoSelectedTabRef.current = true;
        setTab(roomsWithData.length > 0 ? "list" : "new");
      }
      refreshChatUnread();
    } catch {
      // ignore
    } finally {
      setLoadingRooms(false);
    }
  }, [instId, refreshChatUnread]);

  const loadDirectory = useCallback(async () => {
    if (!instId) return;
    try {
      const res = await fetchHqMessengerDirectory({
        myInstId: instId,
        myMember: me,
      });
      setAllInstructors(res.instructors);
      setViewerIsItStrategy(res.callerIsItStrategy);
    } catch {
      // ignore
    }
  }, [instId, me]);

  useEffect(() => {
    if (!chatDrawerOpen || !instId) return;
    loadRooms();
    if (allInstructors.length === 0) {
      loadDirectory();
    }

    const unsubMsg = subscribePostgresChanges(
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
          loadRooms();
          return;
        }
        if (!payload.new) return;
        setTypingStaffName(null);
        const isCurrentOpenRoom =
          drawerOpenRef.current &&
          String(activeRoomIdRef.current) === String(payload.new.room_id);

        if (isCurrentOpenRoom) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [payload.new])
          );
          if (isChatRoomVisibleOnScreen() && payload.new.sender_id !== instId) {
            const readIso = computeSafeReadIso([payload.new.created_at]);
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
                room_id: payload.new.room_id,
                instructor_id: instId,
                last_read_at: readIso,
              },
            });
            await supabase
              .from("internal_chat_member")
              .update({ last_read_at: readIso })
              .eq("room_id", payload.new.room_id)
              .eq("instructor_id", instId);
          }
        }

        await reactivateDirectRoomIfNeeded(
          String(payload.new.room_id),
          instId,
          payload.new.content
        );

        loadRooms();
      }
    );

    const unsubMember = subscribePostgresChanges(
      { table: "internal_chat_member", events: ["INSERT", "UPDATE", "DELETE"] },
      (payload) => {
        if (payload.eventType === "UPDATE" && payload.new) {
          if (String(activeRoomIdRef.current) === String(payload.new.room_id)) {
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
          void supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, is_active, last_read_at, instructor(name, position, chat_position, profile_image_url)"
            )
            .eq("room_id", curId)
            .then(({ data }) => {
              if (data && String(activeRoomIdRef.current) === String(curId)) {
                setRoomMembers(data);
              }
            });
        }
        loadRooms();
      }
    );

    return () => {
      unsubMsg();
      unsubMember();
    };
  }, [chatDrawerOpen, instId, allInstructors.length, loadRooms, loadDirectory]);

  const loadMessengerMeta = useCallback(async () => {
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
        if (res.data.pinsByRoom) {
          setPinnedByRoom((prev) => ({ ...prev, ...res.data!.pinsByRoom! }));
        }
        if (Array.isArray(res.data.teamHubIds)) setTeamHubIds(res.data.teamHubIds);
        if (res.data.noticeHistoryByRoom)
          setNoticeHistoryByRoom(res.data.noticeHistoryByRoom);
        if (res.data.importantByRoom) setImportantByRoom(res.data.importantByRoom);
        if (res.data.userPrefs) setUserPrefs(res.data.userPrefs);
        if (typeof res.data.canPromoteTeamHub === "boolean") {
          setCanPromoteTeamHub(res.data.canPromoteTeamHub);
        }
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (!chatDrawerOpen) return;
    try {
      const raw = localStorage.getItem(ROOM_PINS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") setPinnedByRoom(parsed);
      }
    } catch {
      // ignore
    }
    void loadMessengerMeta();
  }, [chatDrawerOpen, loadMessengerMeta]);

  const handleSaveRoomPin = async (
    roomId: string,
    rawText: string,
    sourceMessageId?: string
  ) => {
    const cleanText = getChatMessagePreview(rawText, 240);
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: { text?: string; history?: HqChatNoticeHistoryItem[] };
      }>("/api/hq/messenger", {
        method: "POST",
        body: {
          action: "SET_PIN",
          room_id: roomId,
          text: cleanText,
          source_message_id: sourceMessageId,
        },
      });
      const finalText = String(res?.data?.text ?? cleanText).trim();
      setPinnedByRoom((prev) => {
        const next = { ...prev };
        if (finalText) next[roomId] = finalText;
        else delete next[roomId];
        try {
          localStorage.setItem(ROOM_PINS_STORAGE_KEY, JSON.stringify(next));
        } catch {
          // ignore
        }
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
          text: finalText,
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
      setPinnedByRoom((prev) => {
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
      alert("팀 허브 격상 및 해제는 Lv.4 이상 임원 또는 최고관리자만 가능합니다.");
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
          setHubDrawerOpen(true);
          setHubDrawerTab("MEMBERS");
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

  // 드로어가 닫힐 때 브로드캐스트 채널 정리
  useEffect(() => {
    if (!chatDrawerOpen && activeChannelRef.current) {
      supabase.removeChannel(activeChannelRef.current);
      activeChannelRef.current = null;
    }
  }, [chatDrawerOpen]);

  // 창 포커스/가시성 복귀 시 열려 있는 드로어 대화방 메시지 재동기화 및 읽음 갱신
  useEffect(() => {
    if (!chatDrawerOpen || !instId) return;
    const syncDrawerOnResume = async () => {
      const rId = activeRoomIdRef.current;
      if (!rId) {
        loadRooms();
        return;
      }
      const [latestMsgs, memRes] = await Promise.all([
        fetchLatestRoomMessages<any>(rId, 500),
        supabase
          .from("internal_chat_member")
          .select(
            "instructor_id, is_active, last_read_at, instructor(name, position, chat_position, profile_image_url)"
          )
          .eq("room_id", rId),
      ]);
      let syncedMembers = memRes.data || [];
      if (isChatRoomVisibleOnScreen()) {
        const readIso = computeSafeReadIso(
          latestMsgs.map((m: any) => m.created_at)
        );
        syncedMembers = syncedMembers.map((m: any) =>
          String(m.instructor_id) === String(instId)
            ? { ...m, last_read_at: readIso, is_active: true }
            : m
        );
        await supabase
          .from("internal_chat_member")
          .update({ last_read_at: readIso, is_active: true })
          .eq("room_id", rId)
          .eq("instructor_id", instId);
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
      refreshChatUnread();
      loadRooms();
    };
    const onVisible = () => {
      if (isChatRoomVisibleOnScreen()) void syncDrawerOnResume();
    };
    const onResumed = () => void syncDrawerOnResume();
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
  }, [chatDrawerOpen, instId, loadRooms, refreshChatUnread]);

  const openRoom = async (roomId: string, roomName: string) => {
    setActiveRoomId(roomId);
    setActiveRoomName(roomName);
    setMessages([]);
    setRooms((prev) =>
      prev.map((r: any) =>
        r.room_id === roomId ? { ...r, unreadCount: 0 } : r
      )
    );

    if (activeChannelRef.current) {
      supabase.removeChannel(activeChannelRef.current);
    }

    const roomChannelName = `staff_room_${roomId}`;
    supabase.getChannels().forEach((ch) => {
      if (ch.topic.includes(roomChannelName)) supabase.removeChannel(ch);
    });

    setReplyTarget(null);
    setHubDrawerOpen(false);
    setNoticeModalOpen(false);
    setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    void loadMessengerMeta();
    activeChannelRef.current = supabase
      .channel(roomChannelName, { config: { broadcast: { self: false } } })
      .on("broadcast", { event: "typing" }, (payload: any) => {
        if (payload.payload?.sender_id !== instId) {
          setTypingStaffName(payload.payload?.sender_name || "상대방");
          clearTimeout(typingTimerRef.current);
          typingTimerRef.current = setTimeout(
            () => setTypingStaffName(null),
            3000
          );
        }
      })
      .on("broadcast", { event: "pin_updated" }, (payload: any) => {
        const p = payload?.payload;
        if (!p?.room_id) return;
        setPinnedByRoom((prev) => {
          const next = { ...prev };
          if (p.text) next[p.room_id] = p.text;
          else delete next[p.room_id];
          return next;
        });
        if (Array.isArray(p.history)) {
          setNoticeHistoryByRoom((prev) => ({
            ...prev,
            [String(p.room_id)]: p.history,
          }));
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
        if (p?.room_id && Array.isArray(p?.list)) {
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
          setActiveRoomName(p.title);
          loadRooms();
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
        loadRooms();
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
          loadRooms();
        }
      })
      .subscribe();

    try {
      const [latestMsgs, memRes] = await Promise.all([
        fetchLatestRoomMessages<any>(roomId, 500),
        supabase
          .from("internal_chat_member")
          .select(
            "instructor_id, is_active, last_read_at, instructor(name, position, chat_position, profile_image_url)"
          )
          .eq("room_id", roomId),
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
      const initialMembers = (memRes.data || []).map((m: any) =>
        String(m.instructor_id) === String(instId)
          ? {
              ...m,
              is_active: true,
              ...(visibleNow ? { last_read_at: readIso } : {}),
            }
          : m
      );
      setMessages((prev) => mergeChatMessagesChronologically(prev, latestMsgs));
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
      refreshChatUnread();
      loadRooms();
      setTimeout(() => inputRef.current?.focus(), 80);
    } catch {
      // ignore
    }
  };

  const startDirectWith = async (target: any) => {
    if (!target || !instId) return;
    const targetInstId = target.instructor_id;
    const targetName = target.name;
    const targetPos = target.chat_position || target.position;

    try {
      if (targetInstId === instId) {
        const { data: myRooms } = await supabase
          .from("internal_chat_member")
          .select("room_id")
          .eq("instructor_id", instId);
        const myRoomIds = myRooms?.map((r: any) => r.room_id) || [];
        if (myRoomIds.length > 0) {
          const { data: selfRoom } = await supabase
            .from("internal_chat_room")
            .select("room_id")
            .in("room_id", myRoomIds)
            .ilike("title", "%(나)%")
            .limit(1)
            .maybeSingle();
          if (selfRoom) {
            openRoom(selfRoom.room_id, `${targetName} (나)`);
            return;
          }
        }
        const titleWithPos = `${targetName} (나)`;
        const { data: newRoom } = await supabase
          .from("internal_chat_room")
          .insert({
            room_type: "DIRECT",
            title: titleWithPos,
            created_by: instId,
          })
          .select()
          .single();
        if (newRoom) {
          await supabase
            .from("internal_chat_member")
            .insert([{ room_id: newRoom.room_id, instructor_id: instId }]);
          openRoom(newRoom.room_id, titleWithPos);
        }
        return;
      }

      const { data: targetRooms } = await supabase
        .from("internal_chat_member")
        .select("room_id")
        .eq("instructor_id", targetInstId);

      let rId: string | null = null;
      if (targetRooms && targetRooms.length > 0) {
        const { data: commonMembers } = await supabase
          .from("internal_chat_member")
          .select("room_id, internal_chat_room!inner(room_type)")
          .eq("instructor_id", instId)
          .in(
            "room_id",
            targetRooms.map((r: any) => r.room_id)
          )
          .eq("internal_chat_room.room_type", "DIRECT");
        if (commonMembers && commonMembers.length > 0) {
          rId = commonMembers[0].room_id;
        }
      }

      if (!rId) {
        const titleWithPos = `${targetName} ${targetPos || "님"}`;
        const { data: newRoom } = await supabase
          .from("internal_chat_room")
          .insert({
            room_type: "DIRECT",
            title: titleWithPos,
            created_by: instId,
          })
          .select()
          .single();
        if (newRoom) {
          rId = newRoom.room_id;
          await supabase.from("internal_chat_member").insert([
            { room_id: rId, instructor_id: instId },
            { room_id: rId, instructor_id: targetInstId },
          ]);
        }
      }

      if (rId) {
        setSelectedInstIds([]);
        openRoom(rId, `${targetName} ${targetPos || "님"}`);
      }
    } catch {
      alert("대화방 생성 중 오류가 발생했습니다.");
    }
  };

  const handleStartSelectedChat = async () => {
    if (selectedInstIds.length === 0) return;
    if (selectedInstIds.length === 1) {
      const target = allInstructors.find(
        (i: any) => i.instructor_id === selectedInstIds[0]
      );
      if (target) await startDirectWith(target);
      return;
    }

    const existingTitles = collectExistingRoomTitles(rooms);
    const defaultTitle = resolveUniqueGroupRoomTitle(
      "새 그룹 대화방",
      existingTitles
    );
    const inputName = prompt(
      "새 그룹 대화방 이름을 입력하세요.",
      defaultTitle
    );
    if (!inputName || !inputName.trim()) return;
    const roomName = resolveUniqueGroupRoomTitle(inputName, existingTitles);

    try {
      const { data: newRoom } = await supabase
        .from("internal_chat_room")
        .insert({ room_type: "GROUP", title: roomName, created_by: instId })
        .select()
        .single();
      const membersToInsert = selectedInstIds.map((id) => ({
        room_id: newRoom.room_id,
        instructor_id: id,
      }));
      if (!selectedInstIds.includes(instId)) {
        membersToInsert.push({
          room_id: newRoom.room_id,
          instructor_id: instId,
        });
      }
      await supabase.from("internal_chat_member").insert(membersToInsert);
      setSelectedInstIds([]);
      openRoom(newRoom.room_id, roomName);
    } catch (e: any) {
      alert("그룹방 생성 오류: " + e.message);
    }
  };

  const sendMsg = async () => {
    const text = chatInput.trim();
    if (!text || !activeRoomId) return;
    const currentReply = replyTarget;
    setChatInput("");
    setReplyTarget(null);
    const encodedContent = buildChatMessageContent({
      text,
      reply: currentReply,
    });
    try {
      const { data: newMsg, error } = await supabase
        .from("internal_chat_message")
        .insert({
          room_id: activeRoomId,
          sender_id: instId,
          content: encodedContent,
        })
        .select()
        .single();
      if (error) throw error;
      if (newMsg) {
        setMessages((prev) =>
          prev.find((m: any) => m.message_id === newMsg.message_id)
            ? prev
            : [...prev, newMsg]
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
            message_id: String(newMsg.message_id),
            preview: getChatMessagePreview(encodedContent, 80),
          },
        }).catch(() => {});
        loadRooms();
      }
    } catch (e: any) {
      alert("메시지 전송 오류: " + e.message);
    }
  };

  const uploadFilesToDrawerRoom = async (files: File[]) => {
    if (files.length === 0 || !activeRoomId || !instId) return;
    const currentReply = replyTarget;
    const captionText = chatInput.trim();
    setUploadingFile(true);
    try {
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i];
        const att = await uploadChatAttachmentFile(file, instId);
        const encoded = buildChatMessageContent({
          attachment: att,
          reply: i === 0 ? currentReply : null,
          text: i === 0 ? captionText : "",
        });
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
            prev.find((m: any) => m.message_id === newMsg.message_id)
              ? prev
              : [...prev, newMsg]
          );
          void hqFetch("/api/hq/push", {
            method: "POST",
            body: {
              action: "NOTIFY_CHAT_ROOM",
              room_id: activeRoomId,
              message_id: String(newMsg.message_id),
              preview: getChatMessagePreview(encoded, 80),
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
      loadRooms();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "첨부파일 전송 실패");
    } finally {
      setUploadingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    await uploadFilesToDrawerRoom(Array.from(fileList));
  };

  const hasDraggedFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types || []).includes("Files");

  const handleDrawerDragEnter = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsFileDragging(true);
  };
  const handleDrawerDragOver = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };
  const handleDrawerDragLeave = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsFileDragging(false);
  };
  const handleDrawerDrop = async (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsFileDragging(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) await uploadFilesToDrawerRoom(files);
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
      loadRooms();
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "메시지 삭제 중 오류가 발생했습니다."
      );
    }
  };

  const leaveRoom = async (roomId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!confirm("이 대화방을 목록에서 나가기 하시겠습니까?")) return;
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
      }
      loadRooms();
    } catch (err: unknown) {
      alert(
        err instanceof Error
          ? err.message
          : "대화방 나가기 중 오류가 발생했습니다."
      );
    }
  };

  const currentRoomObj = rooms.find((r) => r.room_id === activeRoomId);
  const isActiveTeamHub = Boolean(
    activeRoomId && teamHubIds.includes(String(activeRoomId))
  );
  const isActiveGroupRoom = Boolean(
    currentRoomObj?.internal_chat_room?.room_type === "GROUP" ||
      isActiveTeamHub ||
      roomMembers.length > 2
  );
  const activeRoomMembers = useMemo(
    () =>
      isActiveGroupRoom
        ? roomMembers.filter((m) => m.is_active !== false)
        : roomMembers,
    [isActiveGroupRoom, roomMembers]
  );
  const isActiveRoomPinned = Boolean(
    activeRoomId && userPrefs.pinnedRoomIds.includes(String(activeRoomId))
  );
  const currentPinText = activeRoomId ? pinnedByRoom[activeRoomId] || "" : "";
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

  const drawerHubParticipants = useMemo<TeamHubParticipantInfo[]>(() => {
    return activeRoomMembers.map((m: any) => {
      const instRaw = m.instructor;
      const inst = Array.isArray(instRaw) ? instRaw[0] : instRaw;
      const id = String(m.instructor_id);
      const isMe = id === String(instId);
      const pos = inst?.chat_position || inst?.position || "구성원";
      const avatar = resolveStoragePublicUrl(inst?.profile_image_url) || null;
      return {
        id,
        isMe,
        name: inst?.name || "구성원",
        pos,
        dept: "",
        orgPath: pos,
        avatar,
        status: {
          label: isMe ? "접속 중" : "참여 중",
          cls: isMe
            ? "bg-emerald-50 text-emerald-700 border-emerald-200"
            : "bg-slate-50 text-slate-600 border-slate-200",
          dot: isMe ? "bg-emerald-500" : "bg-slate-400",
          detail: pos,
        },
        rawInst: inst ? { ...inst, instructor_id: id } : undefined,
      };
    });
  }, [activeRoomMembers, instId]);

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
      ...drawerHubParticipants.map((p) => ({
        key: p.id,
        insertName: p.name.replace(/\s+/g, ""),
        displayLabel: p.name,
        subLabel: p.pos || "참여자",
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
  }, [mentionState.query, drawerHubParticipants]);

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
      setMentionState({
        open: true,
        startIdx: beforeCaret.lastIndexOf("@"),
        query: match[1] || "",
        cursor: 0,
      });
    } else if (mentionState.open) {
      setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    }
  };

  const applyMentionCandidate = (insertName: string) => {
    const el = inputRef.current;
    const caret = el?.selectionStart ?? chatInput.length;
    const startIdx =
      mentionState.startIdx >= 0
        ? mentionState.startIdx
        : chatInput.lastIndexOf("@");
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
    const el = inputRef.current;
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

  if (!chatDrawerOpen) return null;

  return (
    <>
    <aside className="print:hidden fixed top-16 right-0 bottom-0 w-full sm:w-[396px] bg-white border-l border-slate-200 shadow-2xl z-40 flex flex-col overflow-hidden">
      {/* 상단 드로어 헤더 */}
      <div className="px-3.5 py-3 bg-slate-900 text-white flex items-center justify-between gap-2 shrink-0">
        {activeRoomId ? (
          <div className="flex items-center gap-2 min-w-0">
            <button
              type="button"
              onClick={() => {
                setActiveRoomId(null);
                setHubDrawerOpen(false);
                setTab("list");
                loadRooms();
              }}
              className="w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center text-xs font-extrabold shrink-0"
              title="대화방 목록으로"
            >
              ←
            </button>
            <div className="relative w-7 h-7 rounded-full bg-white/15 flex items-center justify-center text-xs font-bold overflow-hidden shrink-0">
              <span>{isActiveTeamHub ? "🏛️" : "💬"}</span>
              {!isActiveTeamHub && currentRoomObj?.displayAvatar && (
                <img
                  src={currentRoomObj.displayAvatar}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover"
                />
              )}
            </div>
            <div className="min-w-0">
              <div className="text-xs font-extrabold truncate flex items-center gap-1">
                {isActiveTeamHub && (
                  <span className="px-1 py-0.5 rounded bg-indigo-500/80 text-[9.5px] font-extrabold shrink-0">
                    허브
                  </span>
                )}
                <span className="truncate">{activeRoomName}</span>
              </div>
              {activeRoomMembers.length > 0 && (
                <div className="text-[10px] text-slate-300">
                  참여 {activeRoomMembers.length}명
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-sm font-extrabold">💬 사내 메신저</span>
            {unreadChatCount > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold">
                안 읽음 {unreadChatCount > 99 ? "99+" : unreadChatCount}
              </span>
            )}
          </div>
        )}

        <div className="flex items-center gap-1 shrink-0">
          {activeRoomId && (
            <button
              type="button"
              onClick={() => setInviteModalOpen(true)}
              title={
                isActiveGroupRoom
                  ? "대화상대 초대"
                  : "대화상대 추가 (새 그룹 대화방)"
              }
              className="px-2 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white text-[11px] font-extrabold transition-colors"
            >
              👤+
            </button>
          )}
          {activeRoomId && isActiveTeamHub && (
            <button
              type="button"
              onClick={() => setHubDrawerOpen((v) => !v)}
              title="팀 허브 멤버·파일함·중요·공지·멘션 열기"
              className={`px-2 py-1 rounded-lg text-[11px] font-extrabold transition-colors ${
                hubDrawerOpen
                  ? "bg-indigo-500 text-white"
                  : "bg-indigo-500/25 hover:bg-indigo-500/40 text-indigo-100 border border-indigo-400/40"
              }`}
            >
              📎 허브
            </button>
          )}
          {activeRoomId && !isActiveTeamHub && (
            <button
              type="button"
              onClick={() =>
                void handleTogglePinRoom(activeRoomId, !isActiveRoomPinned)
              }
              title={isActiveRoomPinned ? "상단 고정 해제" : "대화방 상단 고정"}
              className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs transition-colors ${
                isActiveRoomPinned
                  ? "bg-amber-400/30 text-amber-200"
                  : "bg-white/10 hover:bg-white/20 text-slate-300"
              }`}
            >
              📌
            </button>
          )}
          {activeRoomId && canPromoteTeamHub && isActiveGroupRoom && (
            <button
              type="button"
              onClick={() =>
                void handleToggleTeamHub(activeRoomId, !isActiveTeamHub)
              }
              title={isActiveTeamHub ? "팀 허브 해제" : "팀 허브로 격상"}
              className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs transition-colors ${
                isActiveTeamHub
                  ? "bg-indigo-500/40 text-indigo-100"
                  : "bg-white/10 hover:bg-indigo-500/40 text-slate-200"
              }`}
            >
              🏛️
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              if (activeRoomId) {
                const roomTitle =
                  activeRoomName || currentRoomObj?.displayTitle || "대화방";
                const handoffPayload = {
                  roomId: activeRoomId,
                  roomName: roomTitle,
                  draftText: chatInput || "",
                };
                try {
                  sessionStorage.setItem(
                    "hq_messenger_open_room",
                    JSON.stringify(handoffPayload)
                  );
                } catch {
                  // ignore storage error
                }
                window.dispatchEvent(
                  new CustomEvent("hq:open-messenger-room", {
                    detail: handoffPayload,
                  })
                );
                closeChatDrawer();
                router.push(
                  `${hqHref("/hq/messenger")}?roomId=${encodeURIComponent(
                    activeRoomId
                  )}`
                );
                return;
              }
              closeChatDrawer();
              router.push(hqHref("/hq/messenger"));
            }}
            className="px-2 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-bold text-slate-200 hover:text-white transition-colors"
            title="메신저 전체화면으로 열기"
          >
            전체화면 ↗
          </button>
          <button
            type="button"
            onClick={closeChatDrawer}
            className="w-7 h-7 rounded-lg hover:bg-white/15 flex items-center justify-center text-sm font-bold text-slate-300 hover:text-white"
            title="대화창 닫기 (ESC)"
          >
            ✕
          </button>
        </div>
      </div>

      {/* 본문: 대화방 진입 상태 vs 목록/조직도 */}
      {activeRoomId ? (
        <div
          onDragEnter={handleDrawerDragEnter}
          onDragOver={handleDrawerDragOver}
          onDragLeave={handleDrawerDragLeave}
          onDrop={(e) => void handleDrawerDrop(e)}
          className="flex-1 flex flex-col min-h-0 relative overflow-hidden"
        >
          {isFileDragging && (
            <div className="absolute inset-0 z-40 bg-brand/20 backdrop-blur-[2px] border-2 border-dashed border-brand m-2 rounded-xl flex items-center justify-center pointer-events-none">
              <div className="bg-white/95 px-4 py-3 rounded-xl shadow-lg border border-blue-200 text-center">
                <div className="text-xl mb-1">📎</div>
                <div className="text-xs font-extrabold text-brand">여기에 파일을 놓으면 바로 전송됩니다</div>
              </div>
            </div>
          )}
          {(currentPinText || currentNoticeHistory.length > 0) && (
            <div
              onClick={() => setNoticeModalOpen(true)}
              className="bg-amber-50/95 hover:bg-amber-100/80 border-b border-amber-200 px-3.5 py-2 flex items-center justify-between gap-2 text-xs shrink-0 cursor-pointer transition-colors"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-extrabold text-amber-800 shrink-0">
                  📌 공지
                </span>
                <span className="text-slate-700 font-semibold truncate">
                  {currentPinText || "이전 공지 히스토리 보기"}
                </span>
              </div>
              <div className="flex items-center gap-1.5 shrink-0">
                <span className="text-[10px] font-extrabold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded-full">
                  이력 {currentNoticeHistory.length}
                </span>
                {currentPinText && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleSaveRoomPin(activeRoomId, "");
                    }}
                    className="text-[11px] font-bold text-amber-700 hover:text-rose-600 shrink-0"
                  >
                    해제
                  </button>
                )}
              </div>
            </div>
          )}
          <div
            ref={messagesScrollRef}
            className="flex-1 overflow-y-auto overflow-x-hidden p-3.5 bg-[#eef2f6] flex flex-col gap-2.5 custom-scroll"
          >
            {messages.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center text-slate-400 py-16">
                <div className="text-2xl mb-1.5">👋</div>
                <p className="text-xs font-bold">첫 메시지를 보내 대화를 시작하세요.</p>
              </div>
            ) : (
              messages.map((msg, idx) => {
                const isMe = String(msg.sender_id) === String(instId);
                const prevMsg = idx > 0 ? messages[idx - 1] : null;
                const showDate =
                  !prevMsg ||
                  String(prevMsg.created_at).slice(0, 10) !==
                    String(msg.created_at).slice(0, 10);

                if (isSystemChatMessage(msg.content)) {
                  return (
                    <React.Fragment key={msg.message_id}>
                      {showDate && (
                        <div className="flex justify-center my-1.5">
                          <span className="px-2.5 py-0.5 rounded-full bg-slate-300/60 text-slate-600 text-[10px] font-bold">
                            {formatDateDivider(msg.created_at)}
                          </span>
                        </div>
                      )}
                      <div
                        id={`chat-msg-${msg.message_id}`}
                        className="flex justify-center my-1"
                      >
                        <span className="px-3 py-0.5 rounded-full bg-slate-900/8 text-[11px] font-bold text-slate-500 text-center">
                          {extractSystemChatText(msg.content)}
                        </span>
                      </div>
                    </React.Fragment>
                  );
                }

                const msgTimeMs = new Date(msg.created_at).getTime();
                const unreadBy = activeRoomMembers.filter(
                  (m) =>
                    String(m.instructor_id) !== String(msg.sender_id) &&
                    new Date(
                      m.last_read_at || "1970-01-01T00:00:00Z"
                    ).getTime() < msgTimeMs
                ).length;

                const sender = resolveMessageSenderMeta({
                  senderId: String(msg.sender_id),
                  roomMembers,
                  allInstructors,
                  hqMembers,
                });
                const avatarUrl = resolveStoragePublicUrl(
                  sender.profile_image_url
                );

                return (
                  <React.Fragment key={msg.message_id}>
                    {showDate && (
                      <div className="flex justify-center my-1.5">
                        <span className="px-2.5 py-0.5 rounded-full bg-slate-300/60 text-slate-600 text-[10px] font-bold">
                          {formatDateDivider(msg.created_at)}
                        </span>
                      </div>
                    )}
                    <div
                      id={`chat-msg-${msg.message_id}`}
                      className={`group/msg flex w-full transition-all ${
                        isMe ? "justify-end" : "justify-start"
                      }`}
                    >
                      {!isMe && (
                        <div className="relative w-8 h-8 bg-slate-300 rounded-full flex items-center justify-center text-white text-xs font-bold shrink-0 overflow-hidden mr-2 mt-0.5">
                          <span>{sender?.name?.slice(0, 1) || "구"}</span>
                          {avatarUrl && (
                            <img
                              src={avatarUrl}
                              alt=""
                              className="absolute inset-0 w-full h-full object-cover"
                              onError={(e) => {
                                e.currentTarget.style.display = "none";
                              }}
                            />
                          )}
                        </div>
                      )}

                      <div
                        className={`flex flex-col min-w-0 ${
                          isMe ? "max-w-full items-end" : "max-w-[calc(100%-40px)] items-start"
                        }`}
                      >
                        {!isMe && (
                          <span className="text-[11px] font-bold text-slate-600 mb-0.5 ml-1">
                            {sender?.name || "구성원"}{" "}
                            <span className="font-normal text-slate-400">
                              {sender?.chat_position || sender?.position || ""}
                            </span>
                          </span>
                        )}
                        <div
                          className={`flex items-end gap-1.5 max-w-full min-w-0 ${
                            isMe ? "flex-row-reverse" : "flex-row"
                          }`}
                        >
                          <div
                            className={`min-w-0 px-3 py-2 rounded-2xl shadow-xs text-[13px] leading-relaxed break-words font-medium ${
                              isMe
                                ? "bg-slate-800 text-white rounded-tr-sm"
                                : "bg-white text-slate-800 rounded-tl-sm border border-slate-100"
                            } ${
                              importantMessageIdSet.has(String(msg.message_id))
                                ? "ring-2 ring-rose-400/80"
                                : ""
                            }`}
                          >
                            {importantMessageIdSet.has(String(msg.message_id)) && (
                              <div
                                className={`text-[10px] font-extrabold mb-0.5 ${
                                  isMe ? "text-rose-200" : "text-rose-600"
                                }`}
                              >
                                🚩 중요
                              </div>
                            )}
                            <ChatBubbleBody
                              compact
                              content={String(msg.content || "")}
                              tone={isMe ? "dark" : "light"}
                              onJumpToMessage={scrollToChatMessageElement}
                            />
                          </div>
                          <div
                            className={`flex flex-col shrink-0 text-[10px] text-slate-400 font-bold ${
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
                                      : sender?.name || "구성원",
                                    text: getChatMessagePreview(msg.content, 50),
                                  });
                                  inputRef.current?.focus();
                                }}
                                title="답장"
                                className="text-[10px] text-slate-400 hover:text-brand"
                              >
                                ↩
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
                                          : sender?.name || "구성원",
                                        message_created_at: String(
                                          msg.created_at || ""
                                        ),
                                      }
                                    )
                                  }
                                  title={
                                    importantMessageIdSet.has(
                                      String(msg.message_id)
                                    )
                                      ? "중요 해제"
                                      : "중요 설정"
                                  }
                                  className={`text-[10px] ${
                                    importantMessageIdSet.has(
                                      String(msg.message_id)
                                    )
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
                                    msg.content,
                                    String(msg.message_id)
                                  )
                                }
                                title="공지 고정"
                                className="text-[10px] text-slate-400 hover:text-amber-600"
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
                                  title="메시지 삭제"
                                  className="text-[10px] text-slate-400 hover:text-rose-600"
                                >
                                  🗑️
                                </button>
                              )}
                            </div>
                            {unreadBy > 0 && (
                              <span className="text-amber-600 font-extrabold leading-none mb-0.5 tabular-nums">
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
                  </React.Fragment>
                );
              })
            )}

            {typingStaffName && (
              <div className="flex justify-start">
                <div className="px-3 py-1.5 rounded-2xl bg-white text-slate-400 text-[11px] font-bold border border-slate-200 animate-pulse">
                  {typingStaffName}님이 입력 중...
                </div>
              </div>
            )}
            <div ref={messagesEndRef} />
          </div>

          {/* 팀 허브 서랍 오버레이 (드로어 내부에서 멤버·파일함·중요·공지·멘션·검색 바로 이용) */}
          {isActiveTeamHub && hubDrawerOpen && (
            <div className="absolute inset-0 z-30 bg-white flex flex-col overflow-hidden">
              <HqTeamHubPanel
                embedded
                activeRoomId={activeRoomId}
                activeRoomName={activeRoomName}
                messages={messages}
                participants={drawerHubParticipants}
                myInstId={instId}
                myName={instName}
                pinnedText={currentPinText}
                noticeHistory={currentNoticeHistory}
                importantItems={currentImportantItems}
                activeTab={hubDrawerTab}
                onChangeTab={setHubDrawerTab}
                onSavePinnedText={(text, sourceMessageId) =>
                  void handleSaveRoomPin(activeRoomId, text, sourceMessageId)
                }
                onDeleteNoticeHistory={(noticeId) =>
                  void handleDeleteNoticeHistory(activeRoomId, noticeId)
                }
                onToggleImportant={(item) =>
                  void handleToggleImportantMessage(activeRoomId, item)
                }
                onRefreshContext={() => {
                  void loadMessengerMeta();
                }}
                onQuickStartDirect={(inst) => {
                  setHubDrawerOpen(false);
                  void startDirectWith(inst);
                }}
                onCloseDrawer={() => setHubDrawerOpen(false)}
                onJumpToMessage={(messageId) => {
                  setHubDrawerOpen(false);
                  setTimeout(() => scrollToChatMessageElement(messageId), 120);
                }}
                onInviteMembers={() => setInviteModalOpen(true)}
              />
            </div>
          )}

          {replyTarget && (
            <div className="bg-slate-50 border-t border-slate-200 px-3 py-1.5 flex items-center justify-between gap-2 shrink-0">
              <div className="min-w-0 flex-1 border-l-2 border-brand pl-2">
                <div className="text-[11px] font-extrabold text-brand truncate">
                  ↩ {replyTarget.sender}님에게 답장
                </div>
                <div className="text-[11px] text-slate-500 truncate">
                  {replyTarget.text}
                </div>
              </div>
              <button
                type="button"
                onClick={() => setReplyTarget(null)}
                className="text-xs font-bold text-slate-400 hover:text-slate-700 px-1"
              >
                ✕
              </button>
            </div>
          )}
          <div className="p-3 bg-white border-t border-slate-200 flex items-end gap-1.5 shrink-0 relative">
            {isActiveGroupRoom &&
              mentionState.open &&
              mentionCandidates.length > 0 && (
              <div className="absolute left-3 right-3 bottom-full mb-1.5 rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden z-30">
                <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-100 text-[10px] font-extrabold text-slate-500 flex items-center justify-between">
                  <span>@ 멘션 대상 선택</span>
                  <span className="text-slate-400">↑↓ · Enter</span>
                </div>
                <div className="max-h-44 overflow-y-auto custom-scroll py-1">
                  {mentionCandidates.map((cand, idx) => (
                    <button
                      key={cand.key}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyMentionCandidate(cand.insertName);
                      }}
                      className={`w-full px-3 py-1.5 flex items-center gap-2 text-left transition-colors ${
                        idx === mentionState.cursor
                          ? "bg-blue-50 text-brand"
                          : "hover:bg-slate-50 text-slate-800"
                      }`}
                    >
                      <span className="w-6 h-6 rounded-full bg-slate-200 text-slate-700 font-extrabold text-[10px] flex items-center justify-center shrink-0 overflow-hidden">
                        {cand.isAll ? "@" : cand.displayLabel.slice(0, 1)}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[11.5px] font-extrabold truncate">
                          {cand.displayLabel}
                        </div>
                        <div className="text-[10px] text-slate-400 truncate">
                          {cand.subLabel}
                        </div>
                      </div>
                    </button>
                  ))}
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
              className="w-9 h-9 rounded-xl bg-slate-100 hover:bg-slate-200 border border-slate-200 text-slate-600 flex items-center justify-center shrink-0 disabled:opacity-50"
            >
              {uploadingFile ? (
                <span className="w-3.5 h-3.5 rounded-full border-2 border-brand border-t-transparent animate-spin" />
              ) : (
                <span className="text-sm">📎</span>
              )}
            </button>
            {isActiveGroupRoom && (
              <button
                type="button"
                onClick={triggerMentionButton}
                title="@ 멤버 멘션"
                className="w-9 h-9 rounded-xl bg-slate-100 hover:bg-blue-50 border border-slate-200 hover:border-blue-200 text-slate-600 hover:text-brand font-black text-sm flex items-center justify-center shrink-0"
              >
                @
              </button>
            )}
            <textarea
              ref={inputRef}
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
                  if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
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
                  sendMsg();
                }
              }}
              placeholder={
                isActiveGroupRoom
                  ? "메시지 입력 (@ 멘션 · Shift+Enter 줄바꿈)"
                  : "메시지 입력 (Shift+Enter 줄바꿈)"
              }
              className="flex-1 bg-slate-100 rounded-xl px-3 py-2 text-xs font-bold text-slate-800 resize-none focus:outline-none focus:ring-2 focus:ring-brand/40 custom-scroll"
            />
            <button
              type="button"
              onClick={sendMsg}
              disabled={!chatInput.trim()}
              className="px-3.5 py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-extrabold disabled:opacity-40 shrink-0 transition-colors"
            >
              전송
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* 탭 바 (좌: 전사 조직도 · 새 대화 / 우: 대화방 목록) */}
          <div className="flex px-3 pt-2 bg-slate-50 border-b border-slate-200 gap-1 shrink-0">
            <button
              type="button"
              onClick={() => {
                setTab("new");
                if (allInstructors.length === 0) loadDirectory();
              }}
              className={`flex-1 py-2 text-xs font-extrabold border-b-2 transition-colors ${
                tab === "new"
                  ? "border-brand text-brand"
                  : "border-transparent text-slate-500 hover:text-slate-700"
              }`}
            >
              전사 조직도 · 새 대화
            </button>
            <button
              type="button"
              onClick={() => {
                setTab("list");
                loadRooms();
              }}
              className={`flex-1 py-2 text-xs font-extrabold border-b-2 transition-colors flex items-center justify-center gap-1.5 ${
                tab === "list"
                  ? "border-brand text-brand"
                  : "border-transparent text-slate-500 hover:text-slate-700"
              }`}
            >
              <span>대화방 목록</span>
              {unreadChatCount > 0 && (
                <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] leading-none">
                  {unreadChatCount > 99 ? "99+" : unreadChatCount}
                </span>
              )}
            </button>
          </div>

          {tab === "list" ? (
            <div className="flex-1 flex flex-col min-h-0 bg-slate-50/40">
              <div className="flex-1 overflow-y-auto p-3 custom-scroll">
                {loadingRooms && rooms.length === 0 ? (
                  <div className="py-16 text-center text-xs font-bold text-slate-400">
                    대화 목록을 불러오는 중입니다...
                  </div>
                ) : (
                  <HqDraggableRoomList
                    rooms={rooms}
                    activeRoomId={activeRoomId}
                    teamHubIds={teamHubIds}
                    userPrefs={userPrefs}
                    onOpenRoom={(roomId, displayTitle) =>
                      openRoom(roomId, displayTitle)
                    }
                    onDeleteRoom={leaveRoom}
                    onTogglePinRoom={handleTogglePinRoom}
                    onSaveSectionOrder={handleSaveRoomOrder}
                    onStartNewChat={() => setTab("new")}
                  />
                )}
              </div>

              <div className="p-3 border-t border-slate-200 bg-slate-50 shrink-0">
                <button
                  type="button"
                  onClick={() => setTab("new")}
                  className="w-full py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold transition-colors"
                >
                  + 새 1:1 · 그룹 대화 시작
                </button>
              </div>
            </div>
          ) : (
            <div className="flex-1 flex flex-col min-h-0 bg-slate-50 relative">
              <div className="p-3 bg-white border-b border-slate-200 shrink-0">
                <input
                  type="text"
                  value={searchKeyword}
                  onChange={(e) => setSearchKeyword(e.target.value)}
                  placeholder="구성원 이름 · 부서 · 지점 검색"
                  className="w-full bg-slate-100 rounded-xl px-3.5 py-2 text-xs font-bold text-slate-700 focus:outline-none focus:ring-2 focus:ring-brand/40"
                />
              </div>

              <div className="flex-1 overflow-y-auto custom-scroll p-3 pb-16">
                <HqOrgAccordionTree
                  variant="drawer"
                  instructors={allInstructors}
                  hqMembers={hqMembers}
                  orgNodes={companySettings?.extra_settings?.org_chart_nodes}
                  myInstId={instId}
                  myMember={me}
                  viewerIsItStrategy={viewerIsItStrategy}
                  searchKeyword={searchKeyword}
                  selectedInstIds={selectedInstIds}
                  onToggleSelect={(id) =>
                    setSelectedInstIds((p) =>
                      p.includes(id)
                        ? p.filter((x) => x !== id)
                        : [...p, id]
                    )
                  }
                  onDirectChat={(inst) => startDirectWith(inst)}
                />
              </div>

              {selectedInstIds.length > 0 && (
                <div className="absolute bottom-3 left-3 right-3">
                  <button
                    type="button"
                    onClick={handleStartSelectedChat}
                    className="w-full py-2.5 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-extrabold shadow-lg transition-colors"
                  >
                    💬 선택한 {selectedInstIds.length}명과{" "}
                    {selectedInstIds.length > 1 ? "그룹 대화" : "1:1 대화"} 시작
                  </button>
                </div>
              )}
            </div>
          )}
        </>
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
        myMember={me}
        hqMembers={hqMembers}
        orgNodes={companySettings?.extra_settings?.org_chart_nodes}
        allInstructors={allInstructors}
        viewerIsItStrategy={viewerIsItStrategy}
        preferredTenantName="본사"
        defaultNewGroupTitle={resolveUniqueGroupRoomTitle(
          "새 그룹 대화방",
          collectExistingRoomTitles(rooms)
        )}
        onInvited={(result: InviteMembersResult) => {
          if (result.mode === "CREATED_GROUP") {
            void loadRooms();
            void openRoom(result.room_id, result.title);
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
    </>
  );
}
