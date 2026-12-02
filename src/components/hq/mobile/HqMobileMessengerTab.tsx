// src/components/hq/mobile/HqMobileMessengerTab.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { useHqShell } from "@/components/hq/HqShellContext";
import ChatBubbleBody from "@/components/hq/messenger/ChatBubbleBody";
import HqOrgAccordionTree from "@/components/hq/messenger/HqOrgAccordionTree";
import HqRoomNoticeHistoryModal from "@/components/hq/messenger/HqRoomNoticeHistoryModal";
import ChatRoomInviteModal, {
  type InviteMembersResult,
} from "@/components/hq/messenger/ChatRoomInviteModal";
import HqTeamHubPanel, {
  type TeamHubParticipantInfo,
  type TeamHubTabKey,
} from "@/components/hq/messenger/HqTeamHubPanel";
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
  fetchLatestRoomMessages,
  getChatMessagePreview,
  isChatRoomVisibleOnScreen,
  isSystemChatMessage,
  mergeChatMessagesChronologically,
  reactivateDirectRoomIfNeeded,
  resolveMessageSenderMeta,
  resolveUniqueGroupRoomTitle,
  ROOM_PINS_STORAGE_KEY,
  scrollToChatMessageElement,
  uploadChatAttachmentFile,
  useChatAutoScrollToBottom,
  useSyncActiveChatRoomForPush,
} from "@/lib/hq/chatMessageHelper";
import {
  dismissDeliveredChatRoomNotifications,
  dismissReadChatRoomsNotifications,
  isHqAppActivelyVisible,
} from "@/lib/hq/hqAndroidBridge";
import { hqFetch, resolveStoragePublicUrl } from "@/lib/hq/clientApi";
import {
  type DirectoryInstructorRow,
  fetchHqMessengerDirectory,
} from "@/lib/hq/messengerDirectoryClient";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { supabase } from "@/lib/supabase";

interface Props {
  onChatRoomOpenChange?: (isOpen: boolean) => void;
  onActiveRoomIdChange?: (roomId: string | null) => void;
  initialOpenRoom?: { roomId: string; roomName?: string; seq: number } | null;
  subTab?: "new" | "list";
  onSubTabChange?: (next: "new" | "list") => void;
}

interface ChatMessageItem {
  message_id: string;
  room_id: string;
  sender_id: string;
  content: string;
  created_at: string;
}

interface ChatRoomMeta {
  title?: string;
  room_type?: string;
  created_at?: string;
}

interface ChatRoomItem {
  room_id: string;
  last_read_at?: string | null;
  internal_chat_room?: ChatRoomMeta | null;
  displayTitle: string;
  displayAvatar: string | null;
  unreadCount: number;
  latestMsg: ChatMessageItem | null;
}

interface ChatSenderInfo {
  name?: string;
  position?: string;
  chat_position?: string;
  profile_image_url?: string | null;
}

interface ChatRoomMemberItem {
  instructor_id: string;
  is_active?: boolean | null;
  last_read_at?: string | null;
  instructor?: ChatSenderInfo | ChatSenderInfo[] | null;
}

type DirectoryInstructorItem = DirectoryInstructorRow;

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

export default function HqMobileMessengerTab({
  onChatRoomOpenChange,
  onActiveRoomIdChange,
  initialOpenRoom,
  subTab,
  onSubTabChange,
}: Props) {
  const {
    instId,
    me,
    members: hqMembers,
    companySettings,
    refreshChatUnread,
  } = useHqShell();

  const instName = me?.name || "본부 구성원";

  // 좌측 탭: 조직도 · 새 대화("new"), 우측 탭: 내 대화방("list") — 기본 진입은 내 대화방("list")
  const [internalTab, setInternalTab] = useState<"new" | "list">("list");
  const tab = subTab ?? internalTab;
  const changeTab = useCallback(
    (next: "new" | "list") => {
      setInternalTab(next);
      onSubTabChange?.(next);
    },
    [onSubTabChange]
  );
  const [rooms, setRooms] = useState<ChatRoomItem[]>([]);
  const [loadingRooms, setLoadingRooms] = useState(true);

  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [activeRoomName, setActiveRoomName] = useState("");
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [roomMembers, setRoomMembers] = useState<ChatRoomMemberItem[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [typingStaffName, setTypingStaffName] = useState<string | null>(null);

  // 공지 핀 · 답장 · 파일 첨부 · 그룹방 정보/이름변경 · 팀 허브 모달 상태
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
  const [hubSheetOpen, setHubSheetOpen] = useState(false);
  const [hubSheetTab, setHubSheetTab] = useState<TeamHubTabKey>("MEMBERS");
  const [noticeModalOpen, setNoticeModalOpen] = useState(false);
  const [reorderMode, setReorderMode] = useState(false);
  const [mentionState, setMentionState] = useState<{
    open: boolean;
    startIdx: number;
    query: string;
  }>({ open: false, startIdx: -1, query: "" });
  const [pinExpanded, setPinExpanded] = useState(false);
  const [replyTarget, setReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [activeActionMsgId, setActiveActionMsgId] = useState<string | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [roomInfoOpen, setRoomInfoOpen] = useState(false);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [renameDraft, setRenameDraft] = useState("");
  const [renamingBusy, setRenamingBusy] = useState(false);

  const [allInstructors, setAllInstructors] = useState<
    DirectoryInstructorItem[]
  >([]);
  const [viewerIsItStrategy, setViewerIsItStrategy] = useState<
    boolean | undefined
  >(undefined);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [selectedInstIds, setSelectedInstIds] = useState<string[]>([]);

  const activeRoomIdRef = useRef<string | null>(null);
  const activeRoomNameRef = useRef<string>("");
  const activeChannelRef = useRef<RealtimeChannel | null>(null);
  const messagesContainerRef = useRef<HTMLDivElement>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const chatTextareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useSyncActiveChatRoomForPush(activeRoomId, Boolean(activeRoomId));

  useEffect(() => {
    activeRoomNameRef.current = activeRoomName;
  }, [activeRoomName]);

  useEffect(() => {
    activeRoomIdRef.current = activeRoomId;
    onChatRoomOpenChange?.(Boolean(activeRoomId));
    onActiveRoomIdChange?.(activeRoomId);
    if (activeRoomId && isHqAppActivelyVisible()) {
      void dismissDeliveredChatRoomNotifications(
        activeRoomId,
        activeRoomName || activeRoomNameRef.current
      );
    }
  }, [activeRoomId, activeRoomName, onActiveRoomIdChange, onChatRoomOpenChange]);

  useEffect(() => {
    return () => {
      onChatRoomOpenChange?.(false);
      onActiveRoomIdChange?.(null);
      if (activeChannelRef.current) {
        supabase.removeChannel(activeChannelRef.current);
        activeChannelRef.current = null;
      }
      if (typingTimerRef.current) {
        clearTimeout(typingTimerRef.current);
      }
    };
  }, [onChatRoomOpenChange]);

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
          setPinnedByRoom((prev) => {
            const merged: Record<string, string> = {
              ...prev,
              ...res.data!.pinsByRoom!,
            };
            try {
              localStorage.setItem(
                ROOM_PINS_STORAGE_KEY,
                JSON.stringify(merged)
              );
            } catch {
              // ignore
            }
            return merged;
          });
        }
        if (Array.isArray(res.data.teamHubIds)) {
          setTeamHubIds(res.data.teamHubIds);
        }
        if (res.data.noticeHistoryByRoom) {
          setNoticeHistoryByRoom(res.data.noticeHistoryByRoom);
        }
        if (res.data.importantByRoom) {
          setImportantByRoom(res.data.importantByRoom);
        }
        if (res.data.userPrefs) {
          setUserPrefs(res.data.userPrefs);
        }
        if (typeof res.data.canPromoteTeamHub === "boolean") {
          setCanPromoteTeamHub(res.data.canPromoteTeamHub);
        }
      }
    } catch {
      // ignore
    }
  }, []);

  // 공지 핀·팀 허브 메타 초기 로드 (localStorage + 서버 공유 원장 동기화)
  useEffect(() => {
    try {
      const raw = localStorage.getItem(ROOM_PINS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as Record<string, string>;
        if (parsed && typeof parsed === "object") {
          setPinnedByRoom(parsed);
        }
      }
    } catch {
      // ignore
    }
    void loadMessengerMeta();
  }, [loadMessengerMeta]);

  const handleSaveRoomPin = useCallback(
    async (roomId: string, rawText: string, sourceMessageId?: string) => {
      const cleanText = getChatMessagePreview(rawText, 240);
      setPinExpanded(false);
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
    },
    []
  );

  const handleDeleteNoticeHistory = useCallback(
    async (roomId: string, noticeId: string) => {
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
    },
    []
  );

  const handleToggleImportantMessage = useCallback(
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
          setImportantByRoom((prev) => ({
            ...prev,
            [roomId]: res.data!.list!,
          }));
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

  const handleToggleTeamHub = useCallback(
    async (roomId: string, enabled: boolean) => {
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
            setRoomInfoOpen(false);
            setHubSheetTab("MEMBERS");
            setHubSheetOpen(true);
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
    },
    [canPromoteTeamHub]
  );

  const handleTogglePinRoom = useCallback(
    async (roomId: string, pinned: boolean) => {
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
    },
    []
  );

  const handleSaveRoomOrder = useCallback(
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

  useChatAutoScrollToBottom(
    messagesContainerRef,
    activeRoomId,
    messages.length,
    `${typingStaffName || ""}-${hubSheetOpen}`
  );

  const fetchRooms = useCallback(async () => {
    if (!instId) return;
    try {
      const { data } = await supabase
        .from("internal_chat_member")
        .select(
          "room_id, internal_chat_room(title, room_type, created_at), last_read_at"
        )
        .eq("instructor_id", instId)
        .eq("is_active", true);

      const rawList = (data || []) as Array<{
        room_id: string;
        last_read_at?: string | null;
        internal_chat_room?: ChatRoomMeta | ChatRoomMeta[] | null;
      }>;

      const roomsWithData: ChatRoomItem[] = await Promise.all(
        rawList.map(async (r) => {
          const roomMeta = Array.isArray(r.internal_chat_room)
            ? r.internal_chat_room[0]
            : r.internal_chat_room;

          const { data: msgsData } = await supabase
            .from("internal_chat_message")
            .select("message_id, room_id, content, created_at, sender_id")
            .eq("room_id", r.room_id)
            .order("created_at", { ascending: false })
            .limit(40);

          const msgs = (msgsData || []) as ChatMessageItem[];
          let displayTitle = roomMeta?.title || "대화방";
          let displayAvatar: string | null = null;

          if (roomMeta?.room_type === "DIRECT") {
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
            String(r.room_id) === String(activeRoomIdRef.current) &&
            isChatRoomVisibleOnScreen();
          const unread = msgs.filter(
            (m) =>
              m.sender_id !== instId &&
              !isSystemChatMessage(m.content) &&
              new Date(m.created_at) >
                new Date(r.last_read_at || "1970-01-01T00:00:00Z")
          ).length;

          return {
            room_id: String(r.room_id),
            last_read_at: r.last_read_at,
            internal_chat_room: roomMeta || null,
            displayTitle,
            displayAvatar,
            unreadCount: isRoomActive ? 0 : unread,
            latestMsg: msgs.length > 0 ? msgs[0] : null,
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
      if (activeRoomIdRef.current) {
        const cur = roomsWithData.find(
          (rm) => String(rm.room_id) === String(activeRoomIdRef.current)
        );
        if (cur?.displayTitle) {
          setActiveRoomName(cur.displayTitle);
        }
      }
      // 화면이 열려 있을 때 이미 읽은(미읽음 0건) 대화방의 잔여 상단바 알림 자동 소거
      if (isHqAppActivelyVisible() && roomsWithData.length > 0) {
        const readRoomList = roomsWithData
          .filter((rm) => (rm.unreadCount || 0) === 0)
          .map((rm) => ({
            roomId: String(rm.room_id),
            roomName: rm.displayTitle,
          }));
        const allRead = roomsWithData.every((rm) => (rm.unreadCount || 0) === 0);
        void dismissReadChatRoomsNotifications(readRoomList, allRead);
      }
      void refreshChatUnread();
    } catch {
      // ignore
    } finally {
      setLoadingRooms(false);
    }
  }, [instId, refreshChatUnread]);

  const fetchDirectory = useCallback(async () => {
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
    if (!instId) return;
    const initTimer = window.setTimeout(() => {
      void fetchRooms();
      void fetchDirectory();
    }, 0);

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
            setActiveActionMsgId((prev) =>
              prev && String(prev) === deletedId ? null : prev
            );
          }
          void fetchRooms();
          return;
        }
        const incoming = payload.new as ChatMessageItem | undefined;
        if (!incoming) return;
        setTypingStaffName(null);
        const isCurrentOpenRoom =
          String(activeRoomIdRef.current) === String(incoming.room_id);

        if (isCurrentOpenRoom) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [incoming])
          );
          // 홈 버튼 등으로 앱이 백그라운드에 있을 때는 읽음(last_read_at) 처리를 하지 않음
          if (incoming.sender_id !== instId && isChatRoomVisibleOnScreen()) {
            const readIso = computeSafeReadIso([incoming.created_at]);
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
                room_id: incoming.room_id,
                instructor_id: instId,
                last_read_at: readIso,
              },
            });
            await supabase
              .from("internal_chat_member")
              .update({ last_read_at: readIso })
              .eq("room_id", incoming.room_id)
              .eq("instructor_id", instId);
            void dismissDeliveredChatRoomNotifications(
              String(incoming.room_id),
              activeRoomNameRef.current
            );
          }
        }

        await reactivateDirectRoomIfNeeded(
          String(incoming.room_id),
          instId,
          incoming.content
        );

        void fetchRooms();
      }
    );

    const unsubMember = subscribePostgresChanges(
      { table: "internal_chat_member", events: ["INSERT", "UPDATE", "DELETE"] },
      (payload) => {
        const updated = payload.new as
          | {
              room_id?: string;
              instructor_id?: string;
              is_active?: boolean;
              last_read_at?: string;
            }
          | undefined;
        if (payload.eventType === "UPDATE" && updated) {
          if (String(activeRoomIdRef.current) === String(updated.room_id)) {
            setRoomMembers((prev) =>
              prev.map((m) =>
                String(m.instructor_id) === String(updated.instructor_id)
                  ? {
                      ...m,
                      last_read_at: updated.last_read_at,
                      ...(typeof updated.is_active === "boolean"
                        ? { is_active: updated.is_active }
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
                setRoomMembers(data as ChatRoomMemberItem[]);
              }
            });
        }
        void fetchRooms();
      }
    );

    return () => {
      window.clearTimeout(initTimer);
      unsubMsg();
      unsubMember();
    };
  }, [instId, fetchRooms, fetchDirectory]);

  const openRoom = useCallback(
    async (roomId: string, roomName: string) => {
      setActiveRoomId(roomId);
      setActiveRoomName(roomName);
      setMessages([]);
      setReplyTarget(null);
      setActiveActionMsgId(null);
      setRoomInfoOpen(false);
      setHubSheetOpen(false);
      setNoticeModalOpen(false);
      setMentionState({ open: false, startIdx: -1, query: "" });
      setPinExpanded(false);
      void loadMessengerMeta();
      setRooms((prev) =>
        prev.map((r) => (r.room_id === roomId ? { ...r, unreadCount: 0 } : r))
      );

      if (activeChannelRef.current) {
        supabase.removeChannel(activeChannelRef.current);
      }

      const roomChannelName = `staff_room_${roomId}`;
      supabase.getChannels().forEach((ch) => {
        if (ch.topic.includes(roomChannelName)) supabase.removeChannel(ch);
      });

      activeChannelRef.current = supabase
        .channel(roomChannelName, { config: { broadcast: { self: false } } })
        .on(
          "broadcast",
          { event: "typing" },
          (payload: {
            payload?: { sender_id?: string; sender_name?: string };
          }) => {
            if (payload.payload?.sender_id !== instId) {
              setTypingStaffName(payload.payload?.sender_name || "상대방");
              if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
              typingTimerRef.current = setTimeout(
                () => setTypingStaffName(null),
                3000
              );
            }
          }
        )
        .on(
          "broadcast",
          { event: "pin_updated" },
          (payload: {
            payload?: {
              room_id?: string;
              text?: string;
              history?: HqChatNoticeHistoryItem[];
            };
          }) => {
            const targetRoomId = payload?.payload?.room_id;
            const nextPinText = payload?.payload?.text || "";
            if (!targetRoomId) return;
            setPinnedByRoom((prev) => {
              const next = { ...prev };
              if (nextPinText) next[targetRoomId] = nextPinText;
              else delete next[targetRoomId];
              try {
                localStorage.setItem(
                  ROOM_PINS_STORAGE_KEY,
                  JSON.stringify(next)
                );
              } catch {
                // ignore
              }
              return next;
            });
            if (Array.isArray(payload?.payload?.history)) {
              setNoticeHistoryByRoom((prev) => ({
                ...prev,
                [String(targetRoomId)]: payload.payload!.history!,
              }));
            }
          }
        )
        .on(
          "broadcast",
          { event: "team_hub_updated" },
          (payload: { payload?: { teamHubIds?: string[] } }) => {
            if (Array.isArray(payload?.payload?.teamHubIds)) {
              setTeamHubIds(payload.payload.teamHubIds.map(String));
            } else {
              void loadMessengerMeta();
            }
          }
        )
        .on(
          "broadcast",
          { event: "important_updated" },
          (payload: {
            payload?: { room_id?: string; list?: HqChatImportantItem[] };
          }) => {
            if (
              payload?.payload?.room_id &&
              Array.isArray(payload.payload.list)
            ) {
              setImportantByRoom((prev) => ({
                ...prev,
                [String(payload.payload!.room_id)]: payload.payload!.list!,
              }));
            }
          }
        )
        .on(
          "broadcast",
          { event: "room_renamed" },
          (payload: { payload?: { room_id?: string; title?: string } }) => {
            const p = payload?.payload;
            if (
              p?.room_id &&
              p.title &&
              String(p.room_id) === String(activeRoomIdRef.current)
            ) {
              setActiveRoomName(p.title);
              void fetchRooms();
            }
          }
        )
        .on(
          "broadcast",
          { event: "message_deleted" },
          (payload: {
            payload?: {
              room_id?: string;
              message_id?: string;
              importantList?: HqChatImportantItem[];
            };
          }) => {
            const p = payload?.payload;
            if (!p?.message_id) return;
            const delId = String(p.message_id);
            setMessages((prev) =>
              prev.filter((m) => String(m.message_id) !== delId)
            );
            setReplyTarget((prev) =>
              prev && String(prev.id) === delId ? null : prev
            );
            setActiveActionMsgId((prev) =>
              prev && String(prev) === delId ? null : prev
            );
            if (p.room_id && Array.isArray(p.importantList)) {
              setImportantByRoom((prev) => ({
                ...prev,
                [String(p.room_id)]: p.importantList!,
              }));
            }
            void fetchRooms();
          }
        )
        .on(
          "broadcast",
          { event: "room_read" },
          (payload: {
            payload?: {
              room_id?: string;
              instructor_id?: string;
              last_read_at?: string;
            };
          }) => {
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
          }
        )
        .on(
          "broadcast",
          { event: "member_left" },
          (payload: {
            payload?: {
              room_id?: string;
              instructor_id?: string;
              leave_message?: ChatMessageItem | null;
            };
          }) => {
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
                  mergeChatMessagesChronologically(prev, [p.leave_message!])
                );
              }
              void fetchRooms();
            }
          }
        )
        .subscribe();

      try {
        const [latestMsgs, memRes] = await Promise.all([
          fetchLatestRoomMessages<ChatMessageItem>(roomId, 500),
          supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, is_active, last_read_at, instructor(name, position, chat_position, profile_image_url)"
            )
            .eq("room_id", roomId),
        ]);
        const visibleNow = isChatRoomVisibleOnScreen();
        const readIso = computeSafeReadIso(
          latestMsgs.map((m) => m.created_at)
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
        const initialMembers = ((memRes.data || []) as ChatRoomMemberItem[]).map(
          (m) =>
            String(m.instructor_id) === String(instId)
              ? {
                  ...m,
                  is_active: true,
                  ...(visibleNow ? { last_read_at: readIso } : {}),
                }
              : m
        );
        setMessages((prev) =>
          mergeChatMessagesChronologically(prev, latestMsgs)
        );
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
          void dismissDeliveredChatRoomNotifications(roomId, roomName);
        }
        void refreshChatUnread();
        void fetchRooms();
      } catch {
        // ignore
      }
    },
    [instId, refreshChatUnread, fetchRooms]
  );

  const closeRoom = useCallback(() => {
    setActiveRoomId(null);
    setActiveRoomName("");
    setTypingStaffName(null);
    setReplyTarget(null);
    setActiveActionMsgId(null);
    setRoomInfoOpen(false);
    if (activeChannelRef.current) {
      supabase.removeChannel(activeChannelRef.current);
      activeChannelRef.current = null;
    }
    void fetchRooms();
  }, [fetchRooms]);

  // 백그라운드(홈 버튼·화면 꺼짐·네트워크 슬립)에서 돌아왔을 때 누락된 메시지 보충 조회 및 실제 열람 시점 읽음 처리
  const syncActiveRoomMessagesAndRead = useCallback(
    async (markReadIfVisible: boolean) => {
      if (!instId) return;
      const currentRoomId = activeRoomIdRef.current;
      if (!currentRoomId) {
        void fetchRooms();
        return;
      }
      try {
        const [latestMsgs, memRes] = await Promise.all([
          fetchLatestRoomMessages<ChatMessageItem>(currentRoomId, 500),
          supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, is_active, last_read_at, instructor(name, position, chat_position, profile_image_url)"
            )
            .eq("room_id", currentRoomId),
        ]);

        const visibleNow = markReadIfVisible && isChatRoomVisibleOnScreen();
        let syncedMembers = (memRes.data || []) as ChatRoomMemberItem[];
        if (visibleNow) {
          const readIso = computeSafeReadIso(
            latestMsgs.map((m) => m.created_at)
          );
          syncedMembers = syncedMembers.map((m) =>
            String(m.instructor_id) === String(instId)
              ? { ...m, last_read_at: readIso, is_active: true }
              : m
          );
          await supabase
            .from("internal_chat_member")
            .update({ last_read_at: readIso, is_active: true })
            .eq("room_id", currentRoomId)
            .eq("instructor_id", instId);
          activeChannelRef.current?.send({
            type: "broadcast",
            event: "room_read",
            payload: {
              room_id: currentRoomId,
              instructor_id: instId,
              last_read_at: readIso,
            },
          });
          void dismissDeliveredChatRoomNotifications(
            currentRoomId,
            activeRoomNameRef.current
          );
        }

        if (String(activeRoomIdRef.current) === String(currentRoomId)) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, latestMsgs)
          );
          setRoomMembers(syncedMembers);
        }
        void refreshChatUnread();
        void fetchRooms();
      } catch {
        // ignore transient network error
      }
    },
    [instId, fetchRooms, refreshChatUnread]
  );

  useEffect(() => {
    if (!instId) return;
    const handleResumeOrVisible = () => {
      if (isHqAppActivelyVisible()) {
        void syncActiveRoomMessagesAndRead(true);
      }
    };
    const handleRealtimeResumed = () => {
      void syncActiveRoomMessagesAndRead(isHqAppActivelyVisible());
    };

    document.addEventListener("visibilitychange", handleResumeOrVisible);
    window.addEventListener("focus", handleResumeOrVisible);
    window.addEventListener("pageshow", handleResumeOrVisible);
    window.addEventListener("online", handleRealtimeResumed);
    window.addEventListener("hq:app-visibility-change", handleResumeOrVisible);
    window.addEventListener("logica:realtime-resumed", handleRealtimeResumed);

    // 대화방이 화면에 열려 있는 동안 소켓 일시 지연으로 누락된 메시지가 없도록 가벼운 보정 동기화 수행
    const safetyPoll = window.setInterval(() => {
      if (activeRoomIdRef.current && isHqAppActivelyVisible()) {
        void syncActiveRoomMessagesAndRead(true);
      }
    }, 10_000);

    return () => {
      window.clearInterval(safetyPoll);
      document.removeEventListener("visibilitychange", handleResumeOrVisible);
      window.removeEventListener("focus", handleResumeOrVisible);
      window.removeEventListener("pageshow", handleResumeOrVisible);
      window.removeEventListener("online", handleRealtimeResumed);
      window.removeEventListener(
        "hq:app-visibility-change",
        handleResumeOrVisible
      );
      window.removeEventListener(
        "logica:realtime-resumed",
        handleRealtimeResumed
      );
    };
  }, [instId, syncActiveRoomMessagesAndRead]);

  useEffect(() => {
    const onBack = () => {
      if (roomInfoOpen) {
        setRoomInfoOpen(false);
        return;
      }
      if (activeRoomIdRef.current) {
        closeRoom();
      }
    };
    window.addEventListener("hq:android-back", onBack);
    return () => window.removeEventListener("hq:android-back", onBack);
  }, [closeRoom, roomInfoOpen]);

  useEffect(() => {
    if (!initialOpenRoom?.roomId || !instId) return;
    const matched = rooms.find(
      (r) => String(r.room_id) === String(initialOpenRoom.roomId)
    );
    const title =
      initialOpenRoom.roomName || matched?.displayTitle || "대화방";
    void openRoom(String(initialOpenRoom.roomId), title);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialOpenRoom?.seq, instId]);

  const startDirectWith = async (target: DirectoryInstructorItem) => {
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
        const myRoomIds =
          (myRooms as Array<{ room_id: string }> | null)?.map(
            (r) => r.room_id
          ) || [];
        if (myRoomIds.length > 0) {
          const { data: selfRoom } = await supabase
            .from("internal_chat_room")
            .select("room_id")
            .in("room_id", myRoomIds)
            .ilike("title", "%(나)%")
            .limit(1)
            .maybeSingle();
          if (selfRoom) {
            await openRoom(String(selfRoom.room_id), `${targetName} (나)`);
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
          await openRoom(String(newRoom.room_id), titleWithPos);
        }
        return;
      }

      const { data: targetRooms } = await supabase
        .from("internal_chat_member")
        .select("room_id")
        .eq("instructor_id", targetInstId);
      const targetRoomIds =
        (targetRooms as Array<{ room_id: string }> | null)?.map(
          (r) => r.room_id
        ) || [];

      let existingRoomId: string | null = null;
      if (targetRoomIds.length > 0) {
        const { data: common } = await supabase
          .from("internal_chat_member")
          .select("room_id, internal_chat_room!inner(room_type)")
          .eq("instructor_id", instId)
          .in("room_id", targetRoomIds)
          .eq("internal_chat_room.room_type", "DIRECT");
        const commonList =
          (common as Array<{ room_id: string }> | null) || [];
        if (commonList.length > 0) {
          existingRoomId = String(commonList[0].room_id);
        }
      }

      if (!existingRoomId) {
        const titleWithPos = `${targetName} ${targetPos || "님"}`;
        const { data: newRoom, error: roomErr } = await supabase
          .from("internal_chat_room")
          .insert({
            room_type: "DIRECT",
            title: titleWithPos,
            created_by: instId,
          })
          .select()
          .single();
        if (roomErr) throw roomErr;
        if (newRoom) {
          existingRoomId = String(newRoom.room_id);
          await supabase.from("internal_chat_member").insert([
            { room_id: existingRoomId, instructor_id: instId },
            { room_id: existingRoomId, instructor_id: targetInstId },
          ]);
        }
      }

      if (existingRoomId) {
        await openRoom(existingRoomId, `${targetName} ${targetPos || "님"}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "오류 발생";
      alert("대화방 열기 실패: " + msg);
    }
  };

  const handleStartSelectedChat = async () => {
    if (selectedInstIds.length === 0 || !instId) return;
    if (selectedInstIds.length === 1) {
      const target = allInstructors.find(
        (i) => i.instructor_id === selectedInstIds[0]
      );
      setSelectedInstIds([]);
      if (target) await startDirectWith(target);
      return;
    }

    const existingTitles = collectExistingRoomTitles(rooms);
    const suggestedTitle = resolveUniqueGroupRoomTitle(
      "새 그룹 대화방",
      existingTitles
    );
    const customTitle = prompt(
      "새 그룹 대화방 이름을 입력해 주세요:",
      suggestedTitle
    );
    if (customTitle === null) return;

    try {
      const selectedNames = allInstructors
        .filter((i) => selectedInstIds.includes(i.instructor_id))
        .map((i) => i.name);
      const defaultTitle =
        selectedNames.slice(0, 3).join(", ") +
        (selectedNames.length > 3 ? ` 외 ${selectedNames.length - 3}명` : "");
      const rawTitle = customTitle.trim() || defaultTitle || "새 그룹 대화방";
      const roomName = resolveUniqueGroupRoomTitle(rawTitle, existingTitles);

      const { data: newRoom, error: roomErr } = await supabase
        .from("internal_chat_room")
        .insert({ room_type: "GROUP", title: roomName, created_by: instId })
        .select()
        .single();
      if (roomErr) throw roomErr;

      const memberIds = Array.from(new Set([...selectedInstIds, instId]));
      await supabase.from("internal_chat_member").insert(
        memberIds.map((uid) => ({
          room_id: newRoom.room_id,
          instructor_id: uid,
        }))
      );

      setSelectedInstIds([]);
      await openRoom(String(newRoom.room_id), roomName);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "오류 발생";
      alert("그룹방 생성 오류: " + msg);
    }
  };

  const activeRoomObj = useMemo(
    () => rooms.find((r) => String(r.room_id) === String(activeRoomId)) || null,
    [rooms, activeRoomId]
  );

  const isActiveTeamHub = Boolean(
    activeRoomId && teamHubIds.includes(String(activeRoomId))
  );

  const isGroupRoom = Boolean(
    activeRoomObj?.internal_chat_room?.room_type === "GROUP" ||
      isActiveTeamHub ||
      roomMembers.length > 2
  );

  const activeRoomMembers = useMemo(
    () =>
      isGroupRoom
        ? roomMembers.filter((rm) => rm.is_active !== false)
        : roomMembers,
    [isGroupRoom, roomMembers]
  );

  const handleInputChange = (val: string, caret?: number) => {
    setChatInput(val);
    if (activeChannelRef.current && activeRoomId) {
      activeChannelRef.current.send({
        type: "broadcast",
        event: "typing",
        payload: { sender_id: instId, sender_name: instName },
      });
    }
    if (!isGroupRoom) {
      if (mentionState.open) {
        setMentionState({ open: false, startIdx: -1, query: "" });
      }
      return;
    }
    const pos = caret ?? val.length;
    const beforeCaret = val.slice(0, pos);
    const match = beforeCaret.match(/(?:^|\s)@([^\s@]*)$/);
    if (match) {
      setMentionState({
        open: true,
        startIdx: beforeCaret.lastIndexOf("@"),
        query: match[1] || "",
      });
    } else if (mentionState.open) {
      setMentionState({ open: false, startIdx: -1, query: "" });
    }
  };

  const sendMsg = async (keepKeyboard = true) => {
    const el = chatTextareaRef.current;
    const rawText = el ? el.value : chatInput;
    const text = rawText.trim();
    if (!text || !activeRoomId) {
      if (keepKeyboard && el) {
        el.focus({ preventScroll: true });
      }
      return;
    }
    const currentReply = replyTarget;
    if (el) {
      // 한글(IME) 조합 중 전송 버튼을 터치했을 때 조합 잔여 문자가 남지 않도록 즉시 초기화하되 포커스는 유지
      el.value = "";
    }
    setChatInput("");
    setReplyTarget(null);
    if (keepKeyboard && el) {
      el.focus({ preventScroll: true });
      requestAnimationFrame(() => {
        chatTextareaRef.current?.focus({ preventScroll: true });
      });
    }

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
        const typedMsg = newMsg as ChatMessageItem;
        setMessages((prev) =>
          mergeChatMessagesChronologically(prev, [typedMsg])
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
            message_id: String(typedMsg.message_id || ""),
            preview: getChatMessagePreview(encodedContent, 80),
          },
        }).catch(() => {});
        void fetchRooms();
      }
    } catch {
      alert("메시지 전송에 실패했습니다.");
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0 || !activeRoomId || !instId) return;
    const files = Array.from(fileList);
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
          const typedMsg = newMsg as ChatMessageItem;
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [typedMsg])
          );
          void hqFetch("/api/hq/push", {
            method: "POST",
            body: {
              action: "NOTIFY_CHAT_ROOM",
              room_id: activeRoomId,
              message_id: String(typedMsg.message_id || ""),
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
      void fetchRooms();
    } catch (err: unknown) {
      alert(
        err instanceof Error
          ? err.message
          : "첨부파일 전송 중 오류가 발생했습니다."
      );
    } finally {
      setUploadingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const currentRoomPin = activeRoomId ? pinnedByRoom[activeRoomId] || "" : "";
  const isActiveRoomPinned = Boolean(
    activeRoomId && userPrefs.pinnedRoomIds.includes(String(activeRoomId))
  );
  const currentNoticeHistory = useMemo(
    () => (activeRoomId ? noticeHistoryByRoom[activeRoomId] || [] : []),
    [activeRoomId, noticeHistoryByRoom]
  );
  const currentImportantItems = useMemo(
    () => (activeRoomId ? importantByRoom[activeRoomId] || [] : []),
    [activeRoomId, importantByRoom]
  );
  const importantMessageIdSet = useMemo(
    () => new Set(currentImportantItems.map((it) => String(it.message_id))),
    [currentImportantItems]
  );

  const mobileHubParticipants = useMemo<TeamHubParticipantInfo[]>(() => {
    return activeRoomMembers.map((rm) => {
      const info = Array.isArray(rm.instructor)
        ? rm.instructor[0]
        : rm.instructor;
      const id = String(rm.instructor_id);
      const isMe = id === String(instId);
      const name = isMe
        ? me?.name || info?.name || "나"
        : info?.name || "구성원";
      const pos =
        info?.chat_position ||
        info?.position ||
        (isMe ? me?.job_title || "구성원" : "구성원");
      const avatar =
        resolveStoragePublicUrl(
          info?.profile_image_url || (isMe ? me?.profile_image_url : null)
        ) || null;
      return {
        id,
        isMe,
        name,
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
        rawInst: info ? { ...info, instructor_id: id } : undefined,
      };
    });
  }, [activeRoomMembers, instId, me]);

  const mentionCandidates = useMemo(() => {
    const q = mentionState.query.trim().toLowerCase();
    const list: {
      key: string;
      insertName: string;
      displayLabel: string;
      subLabel: string;
      isAll?: boolean;
    }[] = [
      {
        key: "__all__",
        insertName: "전체",
        displayLabel: "@전체",
        subLabel: "방 참여자 전체에게 알리기",
        isAll: true,
      },
      ...mobileHubParticipants.map((p) => ({
        key: p.id,
        insertName: p.name.replace(/\s+/g, ""),
        displayLabel: p.name,
        subLabel: p.pos || "참여자",
      })),
    ];
    if (!q) return list;
    return list.filter(
      (c) =>
        c.displayLabel.toLowerCase().includes(q) ||
        c.insertName.toLowerCase().includes(q) ||
        c.subLabel.toLowerCase().includes(q)
    );
  }, [mentionState.query, mobileHubParticipants]);

  const applyMentionCandidate = (insertName: string) => {
    const el = chatTextareaRef.current;
    const caret = el?.selectionStart ?? chatInput.length;
    const startIdx =
      mentionState.startIdx >= 0
        ? mentionState.startIdx
        : chatInput.lastIndexOf("@");
    if (startIdx < 0) return;
    const nextVal = `${chatInput.slice(0, startIdx)}@${insertName} ${chatInput.slice(caret)}`;
    const nextCaret = startIdx + insertName.length + 2;
    setChatInput(nextVal);
    setMentionState({ open: false, startIdx: -1, query: "" });
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCaret, nextCaret);
      }
    });
  };

  const triggerMentionButton = () => {
    const el = chatTextareaRef.current;
    const caret = el?.selectionStart ?? chatInput.length;
    const needsSpace = caret > 0 && !/\s/.test(chatInput[caret - 1]);
    const prefix = needsSpace ? " @" : "@";
    const nextVal = `${chatInput.slice(0, caret)}${prefix}${chatInput.slice(caret)}`;
    const atIndex = caret + (needsSpace ? 1 : 0);
    setChatInput(nextVal);
    setMentionState({ open: true, startIdx: atIndex, query: "" });
    requestAnimationFrame(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(atIndex + 1, atIndex + 1);
      }
    });
  };

  // 모바일 대화방 3섹션(팀 허브 / 상단 고정 / 일반) 정렬 (PC와 동일 순서 동기화)
  const { teamHubRooms, pinnedRooms, normalRooms } = useMemo(() => {
    const teamHubSet = new Set(teamHubIds.map(String));
    const pinnedSet = new Set((userPrefs.pinnedRoomIds || []).map(String));
    const hubs: ChatRoomItem[] = [];
    const pins: ChatRoomItem[] = [];
    const normals: ChatRoomItem[] = [];

    rooms.forEach((r) => {
      const id = String(r.room_id);
      if (teamHubSet.has(id)) hubs.push(r);
      else if (pinnedSet.has(id)) pins.push(r);
      else normals.push(r);
    });

    const sortByOrder = (
      list: ChatRoomItem[],
      customOrder: string[],
      fallbackOrder?: string[]
    ) => {
      const rank = new Map<string, number>();
      customOrder.forEach((id, i) => rank.set(String(id), i));
      const fb = new Map<string, number>();
      (fallbackOrder || []).forEach((id, i) => fb.set(String(id), i));
      return [...list].sort((a, b) => {
        const aId = String(a.room_id);
        const bId = String(b.room_id);
        const aR = rank.has(aId) ? rank.get(aId)! : Number.MAX_SAFE_INTEGER;
        const bR = rank.has(bId) ? rank.get(bId)! : Number.MAX_SAFE_INTEGER;
        if (aR !== bR) return aR - bR;
        if (fb.size > 0) {
          const aF = fb.has(aId) ? fb.get(aId)! : Number.MAX_SAFE_INTEGER;
          const bF = fb.has(bId) ? fb.get(bId)! : Number.MAX_SAFE_INTEGER;
          if (aF !== bF) return aF - bF;
        }
        const aTime = a.latestMsg
          ? new Date(a.latestMsg.created_at).getTime()
          : new Date(a.internal_chat_room?.created_at || 0).getTime();
        const bTime = b.latestMsg
          ? new Date(b.latestMsg.created_at).getTime()
          : new Date(b.internal_chat_room?.created_at || 0).getTime();
        return bTime - aTime;
      });
    };

    return {
      teamHubRooms: sortByOrder(hubs, userPrefs.teamHubOrder || [], teamHubIds),
      pinnedRooms: sortByOrder(
        pins,
        userPrefs.pinnedOrder || [],
        userPrefs.pinnedRoomIds || []
      ),
      normalRooms: sortByOrder(normals, userPrefs.normalOrder || []),
    };
  }, [rooms, teamHubIds, userPrefs]);

  const handleMoveRoomInSection = (
    section: "TEAM_HUB" | "PINNED" | "NORMAL",
    sectionList: ChatRoomItem[],
    idx: number,
    delta: -1 | 1
  ) => {
    const targetIdx = idx + delta;
    if (targetIdx < 0 || targetIdx >= sectionList.length) return;
    const ids = sectionList.map((r) => String(r.room_id));
    const [moved] = ids.splice(idx, 1);
    ids.splice(targetIdx, 0, moved);
    void handleSaveRoomOrder(section, ids);
  };

  const totalUnreadRoomsBadge = useMemo(
    () => rooms.reduce((acc, r) => acc + (r.unreadCount || 0), 0),
    [rooms]
  );

  const handleRenameGroupRoom = async () => {
    if (!activeRoomId) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      alert("변경할 대화방 이름을 입력해 주세요.");
      return;
    }
    setRenamingBusy(true);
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
      setRooms((prev) =>
        prev.map((rm) =>
          String(rm.room_id) === String(activeRoomId)
            ? {
                ...rm,
                displayTitle: updatedTitle,
                internal_chat_room: {
                  ...rm.internal_chat_room,
                  title: updatedTitle,
                },
              }
            : rm
        )
      );
      activeChannelRef.current?.send({
        type: "broadcast",
        event: "room_renamed",
        payload: { room_id: activeRoomId, title: updatedTitle },
      });
      setRoomInfoOpen(false);
    } catch (err: unknown) {
      alert(
        err instanceof Error
          ? err.message
          : "대화방 이름 변경 중 오류가 발생했습니다."
      );
    } finally {
      setRenamingBusy(false);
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
      setActiveActionMsgId((prev) =>
        prev && String(prev) === String(messageId) ? null : prev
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
      void fetchRooms();
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "메시지 삭제 중 오류가 발생했습니다."
      );
    }
  };

  const handleLeaveRoom = async (roomId: string) => {
    if (!roomId) return;
    if (!confirm("⚠️ 이 대화방을 나가시겠습니까?")) return;
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: {
          userPrefs?: HqChatUserRoomPrefs;
          leave_message?: ChatMessageItem | null;
        };
      }>("/api/hq/messenger", {
        method: "POST",
        body: { action: "LEAVE_ROOM", room_id: roomId },
      });
      if (res?.data?.userPrefs) {
        setUserPrefs(res.data.userPrefs);
      }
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
        closeRoom();
      } else {
        void fetchRooms();
      }
    } catch (err: unknown) {
      alert(
        err instanceof Error
          ? err.message
          : "대화방 나가기 중 오류가 발생했습니다."
      );
    }
  };

  if (activeRoomId) {
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[#dbeafe]/35 relative">
        {/* 상단 대화방 헤더 (그룹방 이름 터치 시 참여자 목록 + 방 이름 변경 시트 오픈) */}
        <div className="h-14 bg-white border-b border-slate-200 px-3 flex items-center justify-between gap-2 shrink-0 z-20">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            <button
              type="button"
              onClick={closeRoom}
              className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-700 font-extrabold text-[17px] flex items-center justify-center shrink-0"
            >
              ←
            </button>
            <button
              type="button"
              onClick={() => {
                setRenameDraft(activeRoomName);
                setRoomInfoOpen(true);
              }}
              className="min-w-0 flex-1 text-left rounded-xl px-2 py-1 hover:bg-slate-50 active:bg-slate-100 transition-colors"
            >
              <div className="flex items-center gap-1.5 min-w-0">
                {isActiveTeamHub && (
                  <span className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10.5px] font-extrabold shrink-0">
                    🏛️ 허브
                  </span>
                )}
                <span className="text-[15px] font-extrabold text-slate-900 truncate">
                  {activeRoomName}
                </span>
                <span className="text-[11.5px] font-extrabold text-slate-400 shrink-0">
                  ▾
                </span>
              </div>
              <div className="text-[11px] text-slate-500 font-semibold truncate">
                참여자 {activeRoomMembers.length}명
                {isGroupRoom
                  ? " · 터치하여 정보/설정"
                  : " · 참여자 보기"}
              </div>
            </button>
          </div>
          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => setInviteModalOpen(true)}
              className="px-2.5 py-1.5 rounded-xl bg-blue-50 active:bg-blue-100 border border-blue-200 text-brand text-[12px] font-extrabold shrink-0"
            >
              👤+ 초대
            </button>
            {isActiveTeamHub && (
              <button
                type="button"
                onClick={() => setHubSheetOpen(true)}
                className="px-2.5 py-1.5 rounded-xl bg-indigo-50 active:bg-indigo-100 border border-indigo-200 text-indigo-700 text-[12px] font-extrabold shrink-0 flex items-center gap-1"
              >
                📎 허브
              </button>
            )}
          </div>
        </div>

        {/* 상단 고정 공지 핀 배너 (터치 시 이전 공지 이력 모달 열기) */}
        {(currentRoomPin || currentNoticeHistory.length > 0) && (
          <div className="bg-amber-50/95 border-b border-amber-200/80 px-3.5 py-2 flex items-center justify-between gap-2 shrink-0 z-10">
            <button
              type="button"
              onClick={() => setNoticeModalOpen(true)}
              className="flex items-center gap-2 min-w-0 flex-1 text-left"
            >
              <span className="text-[12px] font-extrabold text-amber-800 shrink-0">
                📌 공지
              </span>
              <span className="text-[13px] text-slate-800 font-semibold truncate flex-1">
                {currentRoomPin || "이전 공지 이력 확인하기"}
              </span>
              <span className="px-1.5 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[10.5px] font-extrabold shrink-0">
                이력 {currentNoticeHistory.length}
              </span>
            </button>
            {currentRoomPin && (
              <button
                type="button"
                onClick={() => void handleSaveRoomPin(activeRoomId, "")}
                className="text-[11.5px] font-extrabold text-amber-800/80 active:text-rose-600 shrink-0 px-1.5 py-0.5 rounded"
              >
                해제
              </button>
            )}
          </div>
        )}

        {/* 메시지 목록 (빈 영역 터치 시 선택된 메시지 액션 닫기) */}
        <div
          ref={messagesContainerRef}
          onClick={() => setActiveActionMsgId(null)}
          className="flex-1 overflow-y-auto overflow-x-hidden px-3.5 py-3 space-y-3"
        >
          {messages.length === 0 ? (
            <div className="py-16 text-center text-[13.5px] font-bold text-slate-400">
              첫 메시지를 보내 대화를 시작해 보세요 💬
            </div>
          ) : (
            messages.map((msg, idx) => {
              const isMe = String(msg.sender_id) === String(instId);
              const prev = idx > 0 ? messages[idx - 1] : null;
              const showDateDivider =
                !prev ||
                String(prev.created_at || "").slice(0, 10) !==
                  String(msg.created_at || "").slice(0, 10);

              if (isSystemChatMessage(msg.content)) {
                return (
                  <React.Fragment key={msg.message_id || idx}>
                    {showDateDivider && msg.created_at && (
                      <div className="flex justify-center my-2">
                        <span className="px-3 py-0.5 rounded-full bg-slate-900/10 text-[11.5px] font-bold text-slate-600">
                          {formatDateDivider(msg.created_at)}
                        </span>
                      </div>
                    )}
                    <div
                      id={`chat-msg-${msg.message_id}`}
                      className="flex justify-center my-1.5"
                    >
                      <span className="px-3 py-1 rounded-full bg-slate-900/8 text-[11.5px] font-bold text-slate-600 text-center">
                        {extractSystemChatText(msg.content)}
                      </span>
                    </div>
                  </React.Fragment>
                );
              }

              const senderMeta = resolveMessageSenderMeta({
                senderId: String(msg.sender_id),
                roomMembers,
                allInstructors,
                hqMembers,
              });
              const senderName = isMe ? instName : senderMeta.name;
              const senderPos = senderMeta.position;
              const senderAvatar = resolveStoragePublicUrl(
                senderMeta.profile_image_url
              );

              const msgTimeMs = new Date(msg.created_at).getTime();
              const unreadCount = activeRoomMembers.filter(
                (rm) =>
                  String(rm.instructor_id) !== String(msg.sender_id) &&
                  new Date(
                    rm.last_read_at || "1970-01-01T00:00:00Z"
                  ).getTime() < msgTimeMs
              ).length;
              const isActionOpen = activeActionMsgId === msg.message_id;

              return (
                <React.Fragment key={msg.message_id || idx}>
                  {showDateDivider && msg.created_at && (
                    <div className="flex justify-center my-2">
                      <span className="px-3 py-0.5 rounded-full bg-slate-900/10 text-[11.5px] font-bold text-slate-600">
                        {formatDateDivider(msg.created_at)}
                      </span>
                    </div>
                  )}

                  <div
                    id={`chat-msg-${msg.message_id}`}
                    className={`flex items-end gap-1.5 transition-all ${
                      isMe ? "justify-end" : "justify-start"
                    }`}
                  >
                    {!isMe && (
                      <div className="w-8.5 h-8.5 rounded-full bg-slate-200 border border-slate-300 flex items-center justify-center text-[13.5px] font-bold text-slate-600 overflow-hidden shrink-0 self-start mt-0.5">
                        {senderAvatar ? (
                          <img
                            src={senderAvatar}
                            alt={senderName}
                            className="w-full h-full object-cover"
                          />
                        ) : (
                          <span>{senderName.slice(0, 1)}</span>
                        )}
                      </div>
                    )}

                    {isMe && (
                      <div className="text-right text-[11px] leading-tight shrink-0 space-y-1">
                        {isActionOpen && (
                          <div
                            onClick={(e: React.MouseEvent) => e.stopPropagation()}
                            className="inline-flex items-center gap-1 rounded-full bg-white/95 border border-slate-200 shadow-md px-2 py-1 mb-0.5"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setReplyTarget({
                                  id: msg.message_id,
                                  sender: senderName,
                                  text: getChatMessagePreview(msg.content, 60),
                                });
                                setActiveActionMsgId(null);
                                chatTextareaRef.current?.focus();
                              }}
                              className="px-1.5 py-0.5 rounded-full text-[11.5px] text-slate-700 active:bg-slate-100 font-extrabold"
                            >
                              ↩ 답장
                            </button>
                            {isActiveTeamHub && (
                              <>
                                <span className="text-slate-200">|</span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    void handleToggleImportantMessage(
                                      activeRoomId,
                                      {
                                        message_id: String(msg.message_id),
                                        content: String(msg.content || ""),
                                        sender_id: String(msg.sender_id || ""),
                                        sender_name: senderName,
                                        message_created_at: String(
                                          msg.created_at || ""
                                        ),
                                      }
                                    );
                                    setActiveActionMsgId(null);
                                  }}
                                  className={`px-1.5 py-0.5 rounded-full text-[11.5px] font-extrabold ${
                                    importantMessageIdSet.has(
                                      String(msg.message_id)
                                    )
                                      ? "text-rose-600 bg-rose-50"
                                      : "text-rose-600 active:bg-rose-50"
                                  }`}
                                >
                                  🚩{" "}
                                  {importantMessageIdSet.has(
                                    String(msg.message_id)
                                  )
                                    ? "해제"
                                    : "중요"}
                                </button>
                              </>
                            )}
                            <span className="text-slate-200">|</span>
                            <button
                              type="button"
                              onClick={() => {
                                void handleSaveRoomPin(
                                  activeRoomId,
                                  msg.content,
                                  String(msg.message_id)
                                );
                                setActiveActionMsgId(null);
                              }}
                              className="px-1.5 py-0.5 rounded-full text-[11.5px] text-amber-700 active:bg-amber-50 font-extrabold"
                            >
                              📌 공지
                            </button>
                            <span className="text-slate-200">|</span>
                            <button
                              type="button"
                              onClick={() => {
                                setActiveActionMsgId(null);
                                void handleDeleteMessage(
                                  activeRoomId,
                                  String(msg.message_id)
                                );
                              }}
                              className="px-1.5 py-0.5 rounded-full text-[11.5px] text-rose-600 active:bg-rose-50 font-extrabold"
                            >
                              🗑️ 삭제
                            </button>
                          </div>
                        )}
                        {unreadCount > 0 && (
                          <div className="font-extrabold text-amber-600">
                            {unreadCount}
                          </div>
                        )}
                        <div className="text-slate-400">
                          {formatShortTime(msg.created_at)}
                        </div>
                      </div>
                    )}

                    <div
                      className={`max-w-[75%] flex flex-col space-y-1 ${
                        isMe ? "items-end" : "items-start"
                      }`}
                    >
                      {!isMe && (
                        <div className="text-[12.5px] font-bold text-slate-600 pl-0.5">
                          {senderName}{" "}
                          <span className="text-slate-400 font-medium">
                            {senderPos}
                          </span>
                        </div>
                      )}
                      <div
                        onClick={(e: React.MouseEvent) => {
                          e.stopPropagation();
                          setActiveActionMsgId((prevId) =>
                            prevId === msg.message_id ? null : msg.message_id
                          );
                        }}
                        className={`rounded-2xl px-3.5 py-2.5 text-[14.5px] leading-relaxed shadow-xs cursor-pointer transition-all ${
                          isMe
                            ? "bg-[#fee500] text-[#191919] font-semibold rounded-br-sm"
                            : "bg-white text-slate-800 border border-slate-200/80 font-medium rounded-bl-sm"
                        } ${isActionOpen ? "ring-2 ring-brand/35" : ""} ${
                          importantMessageIdSet.has(String(msg.message_id))
                            ? "ring-2 ring-rose-400/85"
                            : ""
                        }`}
                      >
                        {importantMessageIdSet.has(String(msg.message_id)) && (
                          <div className="text-[10.5px] font-extrabold text-rose-600 mb-0.5">
                            🚩 중요
                          </div>
                        )}
                        <ChatBubbleBody
                          content={msg.content}
                          tone={isMe ? "yellow" : "light"}
                          onJumpToMessage={scrollToChatMessageElement}
                        />
                      </div>
                    </div>

                    {!isMe && (
                      <div className="text-left text-[11px] leading-tight shrink-0 space-y-1">
                        {isActionOpen && (
                          <div
                            onClick={(e: React.MouseEvent) => e.stopPropagation()}
                            className="inline-flex items-center gap-1 rounded-full bg-white/95 border border-slate-200 shadow-md px-2 py-1 mb-0.5"
                          >
                            <button
                              type="button"
                              onClick={() => {
                                setReplyTarget({
                                  id: msg.message_id,
                                  sender: senderName,
                                  text: getChatMessagePreview(msg.content, 60),
                                });
                                setActiveActionMsgId(null);
                                chatTextareaRef.current?.focus();
                              }}
                              className="px-1.5 py-0.5 rounded-full text-[11.5px] text-slate-700 active:bg-slate-100 font-extrabold"
                            >
                              ↩ 답장
                            </button>
                            {isActiveTeamHub && (
                              <>
                                <span className="text-slate-200">|</span>
                                <button
                                  type="button"
                                  onClick={() => {
                                    void handleToggleImportantMessage(
                                      activeRoomId,
                                      {
                                        message_id: String(msg.message_id),
                                        content: String(msg.content || ""),
                                        sender_id: String(msg.sender_id || ""),
                                        sender_name: senderName,
                                        message_created_at: String(
                                          msg.created_at || ""
                                        ),
                                      }
                                    );
                                    setActiveActionMsgId(null);
                                  }}
                                  className={`px-1.5 py-0.5 rounded-full text-[11.5px] font-extrabold ${
                                    importantMessageIdSet.has(
                                      String(msg.message_id)
                                    )
                                      ? "text-rose-600 bg-rose-50"
                                      : "text-rose-600 active:bg-rose-50"
                                  }`}
                                >
                                  🚩{" "}
                                  {importantMessageIdSet.has(
                                    String(msg.message_id)
                                  )
                                    ? "해제"
                                    : "중요"}
                                </button>
                              </>
                            )}
                            <span className="text-slate-200">|</span>
                            <button
                              type="button"
                              onClick={() => {
                                void handleSaveRoomPin(
                                  activeRoomId,
                                  msg.content,
                                  String(msg.message_id)
                                );
                                setActiveActionMsgId(null);
                              }}
                              className="px-1.5 py-0.5 rounded-full text-[11.5px] text-amber-700 active:bg-amber-50 font-extrabold"
                            >
                              📌 공지
                            </button>
                          </div>
                        )}
                        {unreadCount > 0 && (
                          <div className="font-extrabold text-amber-600">
                            {unreadCount}
                          </div>
                        )}
                        <div className="text-slate-400">
                          {formatShortTime(msg.created_at)}
                        </div>
                      </div>
                    )}
                  </div>
                </React.Fragment>
              );
            })
          )}

          {typingStaffName && (
            <div className="text-[12.5px] font-bold text-slate-500 pl-2 animate-pulse">
              ✍️ {typingStaffName}님이 입력 중...
            </div>
          )}
          <div ref={messagesEndRef} />
        </div>

        {/* 카카오톡 스타일 답장 프리뷰 바 */}
        {replyTarget && (
          <div className="bg-slate-50 border-t border-slate-200 px-3.5 py-2 flex items-center justify-between gap-2 shrink-0">
            <div className="min-w-0 flex-1 border-l-2 border-brand pl-2.5">
              <div className="text-[12px] font-extrabold text-brand truncate">
                ↩ {replyTarget.sender}님에게 답장
              </div>
              <div className="text-[12px] text-slate-500 truncate">
                {replyTarget.text}
              </div>
            </div>
            <button
              type="button"
              tabIndex={-1}
              onPointerDown={(e) => e.preventDefault()}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setReplyTarget(null)}
              className="w-7 h-7 rounded-full bg-slate-200/80 text-slate-600 text-[12px] font-extrabold flex items-center justify-center shrink-0"
            >
              ✕
            </button>
          </div>
        )}

        {/* 하단 입력 바 (📎 파일/사진 첨부 + 그룹방 @멘션 + 메시지 입력 + 전송) */}
        <div className="bg-white border-t border-slate-200 p-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] flex items-end gap-1.5 shrink-0 relative">
          {isGroupRoom &&
            mentionState.open &&
            mentionCandidates.length > 0 && (
            <div className="absolute left-2.5 right-2.5 bottom-full mb-1.5 rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden z-30">
              <div className="px-3 py-1.5 bg-slate-50 border-b border-slate-100 text-[11px] font-extrabold text-slate-500 flex items-center justify-between">
                <span>@ 멘션 대상 선택</span>
                <button
                  type="button"
                  onClick={() =>
                    setMentionState({ open: false, startIdx: -1, query: "" })
                  }
                  className="text-slate-400 font-bold"
                >
                  닫기
                </button>
              </div>
              <div className="max-h-48 overflow-y-auto py-1">
                {mentionCandidates.map((cand) => (
                  <button
                    key={cand.key}
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      applyMentionCandidate(cand.insertName);
                    }}
                    onClick={() => applyMentionCandidate(cand.insertName)}
                    className="w-full px-3.5 py-2 flex items-center gap-2.5 text-left active:bg-blue-50"
                  >
                    <span className="w-7 h-7 rounded-full bg-indigo-50 text-indigo-700 font-black text-xs flex items-center justify-center shrink-0">
                      {cand.isAll ? "@" : cand.displayLabel.slice(0, 1)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[13px] font-extrabold text-slate-800 truncate">
                        {cand.displayLabel}
                      </div>
                      <div className="text-[11px] text-slate-400 truncate">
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
            className="w-10 h-10 rounded-2xl bg-slate-100 active:bg-slate-200 border border-slate-200/80 text-slate-600 flex items-center justify-center shrink-0 disabled:opacity-50"
          >
            {uploadingFile ? (
              <span className="w-4 h-4 rounded-full border-2 border-brand border-t-transparent animate-spin" />
            ) : (
              <span className="text-[18px] leading-none">📎</span>
            )}
          </button>
          {isGroupRoom && (
            <button
              type="button"
              onClick={triggerMentionButton}
              title="@ 멘션"
              className="w-10 h-10 rounded-2xl bg-slate-100 active:bg-blue-50 border border-slate-200/80 text-slate-600 font-black text-[16px] flex items-center justify-center shrink-0"
            >
              @
            </button>
          )}

          <textarea
            ref={chatTextareaRef}
            rows={1}
            value={chatInput}
            onFocus={() => {
              const sc = messagesContainerRef.current;
              if (!sc) return;
              const wasNearBottom =
                sc.scrollHeight - sc.scrollTop - sc.clientHeight <= 180;
              if (!wasNearBottom) return;
              const snap = () => {
                const el = messagesContainerRef.current;
                if (el) el.scrollTop = el.scrollHeight;
              };
              requestAnimationFrame(snap);
              window.setTimeout(snap, 140);
              window.setTimeout(snap, 300);
              window.setTimeout(snap, 450);
            }}
            onChange={(e) =>
              handleInputChange(
                e.target.value,
                e.target.selectionStart ?? e.target.value.length
              )
            }
            onKeyDown={(e) => {
              if (
                e.key === "Enter" &&
                !e.shiftKey &&
                !e.nativeEvent.isComposing
              ) {
                e.preventDefault();
                void sendMsg();
              }
            }}
            placeholder={
              isGroupRoom
                ? "메시지를 입력하세요 (@ 멘션)"
                : "메시지를 입력하세요"
            }
            className="flex-1 max-h-24 rounded-2xl bg-slate-100 px-3.5 py-2.5 text-[14.5px] font-medium text-slate-800 outline-none resize-none"
          />
          <button
            type="button"
            tabIndex={-1}
            aria-disabled={!chatInput.trim() || uploadingFile}
            onPointerDown={(e) => {
              // 모바일 터치 시 textarea 포커스 해제(키보드 닫힘) 방지
              e.preventDefault();
            }}
            onMouseDown={(e) => {
              e.preventDefault();
            }}
            onClick={() => {
              if (uploadingFile) return;
              void sendMsg(true);
            }}
            className={`px-4 py-2.5 rounded-2xl text-[13.5px] font-extrabold shrink-0 transition-colors select-none ${
              chatInput.trim() && !uploadingFile
                ? "bg-[#fee500] text-[#191919] active:brightness-95"
                : "bg-slate-200 text-slate-400"
            }`}
          >
            전송
          </button>
        </div>

        {/* 그룹 대화방 참여자 리스트 & 대화방 이름 변경 바텀 시트 */}
        {roomInfoOpen && (
          <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-end sm:items-center justify-center">
            <div
              onClick={() => setRoomInfoOpen(false)}
              className="fixed inset-0"
            />
            <div className="relative z-10 w-full max-w-lg rounded-t-3xl sm:rounded-3xl bg-white border-t sm:border border-slate-200 shadow-2xl max-h-[82dvh] flex flex-col overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between shrink-0">
                <div>
                  <div className="text-[16px] font-extrabold text-slate-900">
                    {isGroupRoom ? "👥 그룹 대화방 정보" : "💬 대화방 참여자"}
                  </div>
                  <div className="text-[12.5px] text-slate-500 mt-0.5">
                    참여 중인 구성원 {activeRoomMembers.length}명
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setRoomInfoOpen(false)}
                  className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-bold text-[13.5px]"
                >
                  ✕
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-5">
                {/* 대화방 빠른 설정 (팀 허브 승격/해제 · 상단 고정 · 공지 이력) */}
                <div className="grid grid-cols-2 gap-2">
                  {canPromoteTeamHub && isGroupRoom && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleToggleTeamHub(activeRoomId, !isActiveTeamHub)
                      }
                      className={`col-span-2 py-2.5 px-3.5 rounded-xl text-[13px] font-extrabold border flex items-center justify-center gap-1.5 ${
                        isActiveTeamHub
                          ? "bg-indigo-600 text-white border-indigo-600"
                          : "bg-indigo-50 text-indigo-700 border-indigo-200"
                      }`}
                    >
                      🏛️ {isActiveTeamHub ? "팀 허브 해제" : "팀 허브로 격상"}
                    </button>
                  )}
                  {!isActiveTeamHub && (
                    <button
                      type="button"
                      onClick={() =>
                        void handleTogglePinRoom(
                          activeRoomId,
                          !isActiveRoomPinned
                        )
                      }
                      className={`py-2.5 px-3 rounded-xl text-[12.5px] font-extrabold border ${
                        isActiveRoomPinned
                          ? "bg-amber-50 text-amber-800 border-amber-200"
                          : "bg-slate-50 text-slate-700 border-slate-200"
                      }`}
                    >
                      📌 {isActiveRoomPinned ? "상단 고정됨" : "목록 상단 고정"}
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setRoomInfoOpen(false);
                      setNoticeModalOpen(true);
                    }}
                    className={`${
                      isActiveTeamHub ? "col-span-2" : ""
                    } py-2.5 px-3 rounded-xl text-[12.5px] font-extrabold border bg-amber-50/70 text-amber-800 border-amber-200`}
                  >
                    📢 공지 이력 ({currentNoticeHistory.length})
                  </button>
                </div>

                {isGroupRoom && (
                  <div className="space-y-2">
                    <label className="block text-[12.5px] font-extrabold text-slate-600">
                      ✏️ 그룹 대화방 이름 변경
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        placeholder="새 그룹 대화방 이름 입력..."
                        maxLength={60}
                        className="flex-1 rounded-xl border border-slate-200 bg-slate-50 px-3.5 py-2.5 text-[14px] font-bold text-slate-900 outline-none focus:border-brand focus:bg-white"
                      />
                      <button
                        type="button"
                        disabled={renamingBusy || !renameDraft.trim()}
                        onClick={() => void handleRenameGroupRoom()}
                        className="px-4 py-2.5 rounded-xl bg-brand text-white text-[13.5px] font-extrabold disabled:opacity-40 shrink-0"
                      >
                        {renamingBusy ? "저장 중" : "변경"}
                      </button>
                    </div>
                  </div>
                )}

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[12.5px] font-extrabold text-slate-600">
                      참여 구성원 ({activeRoomMembers.length}명)
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        setRoomInfoOpen(false);
                        setInviteModalOpen(true);
                      }}
                      className="px-3 py-1 rounded-xl bg-blue-50 active:bg-blue-100 border border-blue-200 text-brand text-[12px] font-extrabold"
                    >
                      👤+ 대화상대 초대
                    </button>
                  </div>
                  <div className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-white overflow-hidden">
                    {activeRoomMembers.map((rm) => {
                      const info = Array.isArray(rm.instructor)
                        ? rm.instructor[0]
                        : rm.instructor;
                      const isSelf =
                        String(rm.instructor_id) === String(instId);
                      const mName = isSelf
                        ? me?.name || info?.name || "나"
                        : info?.name || "구성원";
                      const mPos =
                        info?.chat_position ||
                        info?.position ||
                        (isSelf ? me?.job_title || "" : "");
                      const mAvatar = resolveStoragePublicUrl(
                        info?.profile_image_url ||
                          (isSelf ? me?.profile_image_url : null)
                      );

                      return (
                        <div
                          key={rm.instructor_id}
                          className="px-3.5 py-3 flex items-center gap-3"
                        >
                          <div className="w-9 h-9 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center text-[13.5px] font-extrabold text-slate-600 overflow-hidden shrink-0">
                            {mAvatar ? (
                              <img
                                src={mAvatar}
                                alt={mName}
                                className="w-full h-full object-cover"
                              />
                            ) : (
                              <span>{mName.slice(0, 1)}</span>
                            )}
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[14px] font-extrabold text-slate-900 truncate">
                                {mName}
                              </span>
                              {isSelf && (
                                <span className="px-1.5 py-0.5 rounded-md bg-blue-50 text-brand text-[11px] font-extrabold">
                                  나
                                </span>
                              )}
                            </div>
                            {mPos && (
                              <div className="text-[12px] text-slate-500 font-medium truncate">
                                {mPos}
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 대화방 나가기 버튼 */}
                <div className="pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => void handleLeaveRoom(activeRoomId)}
                    className="w-full py-3 px-4 rounded-2xl border border-rose-200 bg-rose-50/80 active:bg-rose-100 text-rose-600 text-[13.5px] font-extrabold flex items-center justify-center gap-1.5 transition-colors"
                  >
                    <span>🚪</span>
                    <span>대화방 나가기</span>
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* 모바일 전체화면 팀 허브 시트 (멤버·파일함·중요·공지·멘션·검색) */}
        {isActiveTeamHub && hubSheetOpen && (
          <div className="fixed inset-0 z-50 bg-white flex flex-col overflow-hidden">
            <HqTeamHubPanel
              embedded
              activeRoomId={activeRoomId}
              activeRoomName={activeRoomName}
              messages={messages}
              participants={mobileHubParticipants}
              myInstId={instId}
              myName={instName}
              pinnedText={currentRoomPin}
              noticeHistory={currentNoticeHistory}
              importantItems={currentImportantItems}
              activeTab={hubSheetTab}
              onChangeTab={setHubSheetTab}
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
                setHubSheetOpen(false);
                void startDirectWith(inst as DirectoryInstructorItem);
              }}
              onCloseDrawer={() => setHubSheetOpen(false)}
              onJumpToMessage={(messageId) => {
                setHubSheetOpen(false);
                setTimeout(() => scrollToChatMessageElement(messageId), 150);
              }}
              onInviteMembers={() => setInviteModalOpen(true)}
            />
          </div>
        )}

        {/* 공지 히스토리 모달 */}
        <HqRoomNoticeHistoryModal
          isOpen={noticeModalOpen}
          roomName={activeRoomName}
          currentPin={currentRoomPin}
          history={currentNoticeHistory}
          onClose={() => setNoticeModalOpen(false)}
          onSavePin={(text, sourceMessageId) =>
            void handleSaveRoomPin(activeRoomId, text, sourceMessageId)
          }
          onDeleteHistory={(noticeId) =>
            void handleDeleteNoticeHistory(activeRoomId, noticeId)
          }
        />

        <ChatRoomInviteModal
          isOpen={inviteModalOpen}
          onClose={() => setInviteModalOpen(false)}
          roomId={activeRoomId}
          roomName={activeRoomName}
          isGroupRoom={isGroupRoom}
          existingMemberIds={activeRoomMembers.map((rm) =>
            String(rm.instructor_id)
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
              void fetchRooms();
              void openRoom(result.room_id, result.title);
              return;
            }
            if (result.new_message) {
              setMessages((prev) =>
                mergeChatMessagesChronologically(prev, [
                  result.new_message as ChatMessageItem,
                ])
              );
            }
            void supabase
              .from("internal_chat_member")
              .select(
                "instructor_id, is_active, last_read_at, instructor(name, position, chat_position, profile_image_url)"
              )
              .eq("room_id", result.room_id)
              .then(({ data }) => {
                if (data) setRoomMembers(data as ChatRoomMemberItem[]);
              });
            void fetchRooms();
          }}
        />
      </div>
    );
  }

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* 상단 서브탭 (좌: 조직도 · 새 대화 / 우: 내 대화방 — 위치 교체) */}
      <div className="bg-white border-b border-slate-200 px-4 py-2.5 shrink-0">
        <div className="grid grid-cols-2 rounded-xl bg-slate-100 p-1">
          <button
            type="button"
            onClick={() => changeTab("new")}
            className={`py-2 rounded-lg text-[13.5px] font-extrabold transition-all ${
              tab === "new"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-500"
            }`}
          >
            🏢 조직도 · 새 대화
          </button>
          <button
            type="button"
            onClick={() => changeTab("list")}
            className={`py-2 rounded-lg text-[13.5px] font-extrabold transition-all flex items-center justify-center gap-1.5 ${
              tab === "list"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-500"
            }`}
          >
            <span>💬 내 대화방 ({rooms.length})</span>
            {totalUnreadRoomsBadge > 0 && (
              <span className="min-w-[19px] h-[19px] px-1 rounded-full bg-rose-600 text-white text-[11px] font-extrabold flex items-center justify-center">
                {totalUnreadRoomsBadge > 99 ? "99+" : totalUnreadRoomsBadge}
              </span>
            )}
          </button>
        </div>
      </div>

      {tab === "list" ? (
        <div className="flex-1 flex flex-col min-h-0 bg-white">
          {rooms.length > 0 && (
            <div className="px-4 py-2 bg-slate-50/80 border-b border-slate-100 flex items-center justify-between shrink-0">
              <span className="text-[11.5px] font-bold text-slate-500">
                {reorderMode
                  ? "▲▼ 순서 변경 · 📌 고정 · 🚪 나가기"
                  : "팀 허브 · 상단 고정 · 일반 대화방"}
              </span>
              <button
                type="button"
                onClick={() => setReorderMode((v) => !v)}
                className={`px-2.5 py-1 rounded-lg text-[11.5px] font-extrabold border transition-colors ${
                  reorderMode
                    ? "bg-brand text-white border-brand"
                    : "bg-white text-slate-600 border-slate-200"
                }`}
              >
                {reorderMode ? "✓ 완료" : "⚙️ 편집·나가기"}
              </button>
            </div>
          )}

          <div className="flex-1 overflow-y-auto bg-white">
            {loadingRooms ? (
              <div className="py-16 text-center text-[13.5px] font-bold text-slate-400">
                대화방을 불러오는 중입니다...
              </div>
            ) : rooms.length === 0 ? (
              <div className="p-10 text-center space-y-2.5">
                <div className="text-2xl">💬</div>
                <p className="text-[13.5px] font-bold text-slate-500">
                  진행 중인 대화가 없습니다.
                </p>
                <button
                  type="button"
                  onClick={() => changeTab("new")}
                  className="px-4 py-2 rounded-xl bg-brand text-white text-[13.5px] font-extrabold"
                >
                  조직도에서 동료 선택하기
                </button>
              </div>
            ) : (
              (
                [
                  {
                    key: "TEAM_HUB" as const,
                    label: "🏛️ 팀 허브",
                    list: teamHubRooms,
                    badgeCls:
                      "bg-gradient-to-r from-indigo-100/95 via-indigo-50 to-blue-100/85 text-indigo-800 border-indigo-200/90",
                  },
                  {
                    key: "PINNED" as const,
                    label: "📌 상단 고정",
                    list: pinnedRooms,
                    badgeCls: "bg-amber-50 text-amber-800 border-amber-100",
                  },
                  {
                    key: "NORMAL" as const,
                    label: "💬 일반 대화방",
                    list: normalRooms,
                    badgeCls: "bg-slate-50 text-slate-600 border-slate-100",
                  },
                ] as const
              )
                .filter((sec) => sec.list.length > 0)
                .map((sec) => (
                  <div
                    key={sec.key}
                    className={
                      sec.key === "TEAM_HUB"
                        ? "border-b border-indigo-200/70 bg-indigo-50/35"
                        : "border-b border-slate-100 last:border-b-0"
                    }
                  >
                    <div
                      className={`px-4 py-1.5 text-[11.5px] font-extrabold border-b flex items-center justify-between ${sec.badgeCls}`}
                    >
                      <span>
                        {sec.label} ({sec.list.length})
                      </span>
                      {sec.key === "TEAM_HUB" && (
                        <span className="px-2 py-0.5 rounded-full bg-indigo-600/12 text-indigo-700 text-[10px] font-extrabold">
                          핵심 협업방
                        </span>
                      )}
                    </div>
                    <div
                      className={
                        sec.key === "TEAM_HUB"
                          ? "p-2.5 space-y-2"
                          : "divide-y divide-slate-100"
                      }
                    >
                      {sec.list.map((r, idx) => {
                        const previewText = r.latestMsg
                          ? getChatMessagePreview(r.latestMsg.content, 36)
                          : "대화 내용이 없습니다.";
                        const isHub = sec.key === "TEAM_HUB";
                        const isPinned = sec.key === "PINNED";

                        return (
                          <div
                            key={r.room_id}
                            onClick={() => {
                              if (!reorderMode) {
                                void openRoom(r.room_id, r.displayTitle);
                              }
                            }}
                            className={`w-full flex items-center gap-3 text-left transition-all ${
                              isHub
                                ? reorderMode
                                  ? "px-3.5 py-3 rounded-2xl border border-indigo-300 bg-gradient-to-r from-indigo-50/95 via-white to-blue-50/80 shadow-xs"
                                  : "px-3.5 py-3 rounded-2xl border border-indigo-200/95 bg-gradient-to-r from-indigo-50/95 via-white to-blue-50/80 shadow-xs cursor-pointer active:from-indigo-100/90 active:to-blue-100/75 active:border-indigo-300"
                                : reorderMode
                                  ? "px-4 py-3 bg-white"
                                  : "px-4 py-3 cursor-pointer active:bg-slate-50"
                            }`}
                          >
                            <div
                              className={`w-11 h-11 rounded-2xl border flex items-center justify-center text-[16px] font-extrabold overflow-hidden shrink-0 ${
                                isHub
                                  ? "bg-gradient-to-br from-indigo-600 to-blue-600 border-indigo-500 text-white shadow-xs"
                                  : "bg-slate-100 border-slate-200 text-slate-600"
                              }`}
                            >
                              {!isHub && r.displayAvatar ? (
                                <img
                                  src={r.displayAvatar}
                                  alt={r.displayTitle}
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <span>
                                  {isHub
                                    ? "🏛️"
                                    : r.internal_chat_room?.room_type === "GROUP"
                                      ? "👥"
                                      : r.displayTitle?.slice(0, 1) || "H"}
                                </span>
                              )}
                            </div>

                            <div className="flex-1 min-w-0">
                              <div className="flex items-center justify-between gap-2">
                                <span
                                  className={`text-[14px] font-extrabold truncate flex items-center gap-1.5 ${
                                    isHub ? "text-indigo-950" : "text-slate-900"
                                  }`}
                                >
                                  {isHub && (
                                    <span className="px-1.5 py-0.5 rounded-md bg-indigo-600 text-white text-[10px] font-extrabold shrink-0 shadow-2xs">
                                      팀 허브
                                    </span>
                                  )}
                                  <span className="truncate">
                                    {r.displayTitle}
                                  </span>
                                </span>
                                {!reorderMode && (
                                  <span
                                    className={`text-[11.5px] shrink-0 ${
                                      isHub
                                        ? "text-indigo-500 font-semibold"
                                        : "text-slate-400"
                                    }`}
                                  >
                                    {formatShortTime(
                                      r.latestMsg?.created_at ||
                                        r.internal_chat_room?.created_at
                                    )}
                                  </span>
                                )}
                              </div>
                              <div className="flex items-center justify-between gap-2 mt-1">
                                <p
                                  className={`text-[13px] truncate ${
                                    r.unreadCount > 0
                                      ? "text-slate-900 font-bold"
                                      : isHub
                                        ? "text-indigo-900/75 font-medium"
                                        : "text-slate-500"
                                  }`}
                                >
                                  {previewText}
                                </p>
                                {!reorderMode && r.unreadCount > 0 && (
                                  <span className="min-w-[22px] h-[22px] px-1.5 rounded-full bg-rose-600 text-white text-[11.5px] font-extrabold flex items-center justify-center shrink-0">
                                    {r.unreadCount > 99 ? "99+" : r.unreadCount}
                                  </span>
                                )}
                              </div>
                            </div>

                            {reorderMode && (
                              <div className="flex items-center gap-1 shrink-0">
                                {!isHub && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      void handleTogglePinRoom(
                                        r.room_id,
                                        !isPinned
                                      );
                                    }}
                                    className={`px-2 py-1.5 rounded-lg text-[11px] font-extrabold border ${
                                      isPinned
                                        ? "bg-amber-50 text-amber-800 border-amber-200"
                                        : "bg-slate-50 text-slate-600 border-slate-200"
                                    }`}
                                  >
                                    {isPinned ? "해제" : "📌"}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={idx === 0}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleMoveRoomInSection(
                                      sec.key,
                                      sec.list,
                                      idx,
                                      -1
                                    );
                                  }}
                                  className="w-8 h-8 rounded-lg bg-slate-100 active:bg-slate-200 text-slate-700 text-xs font-extrabold disabled:opacity-30"
                                >
                                  ▲
                                </button>
                                <button
                                  type="button"
                                  disabled={idx === sec.list.length - 1}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleMoveRoomInSection(
                                      sec.key,
                                      sec.list,
                                      idx,
                                      1
                                    );
                                  }}
                                  className="w-8 h-8 rounded-lg bg-slate-100 active:bg-slate-200 text-slate-700 text-xs font-extrabold disabled:opacity-30"
                                >
                                  ▼
                                </button>
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void handleLeaveRoom(r.room_id);
                                  }}
                                  className="px-2 py-1.5 rounded-lg bg-rose-50 active:bg-rose-100 border border-rose-200 text-rose-600 text-[11px] font-extrabold"
                                >
                                  나가기
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>
                ))
            )}
          </div>
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-white">
          <div className="p-3 border-b border-slate-100 shrink-0">
            <input
              type="text"
              value={searchKeyword}
              onChange={(e) => setSearchKeyword(e.target.value)}
              placeholder="본부 부서 · 전국 가맹점 이름 검색..."
              className="w-full rounded-xl bg-slate-100 px-3.5 py-2.5 text-[13.5px] font-semibold text-slate-800 outline-none"
            />
          </div>

          <div className="flex-1 overflow-y-auto p-3">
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
                setSelectedInstIds((prev) =>
                  prev.includes(id)
                    ? prev.filter((x) => x !== id)
                    : [...prev, id]
                )
              }
              onDirectChat={(inst) =>
                void startDirectWith(inst as DirectoryInstructorItem)
              }
              preferredTenantName="본사"
              expandAllMyTenantBranches
            />
          </div>

          {selectedInstIds.length > 0 && (
            <div className="border-t border-slate-200 p-3 bg-white shrink-0">
              <button
                type="button"
                onClick={() => void handleStartSelectedChat()}
                className="w-full py-3 rounded-xl bg-brand text-white text-[13.5px] font-extrabold shadow-sm"
              >
                {selectedInstIds.length === 1
                  ? "선택한 구성원과 1:1 대화 시작"
                  : `선택한 ${selectedInstIds.length}명과 그룹 대화 시작`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
