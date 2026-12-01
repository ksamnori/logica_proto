// src/components/hq/mobile/HqMobileMessengerTab.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { RealtimeChannel } from "@supabase/supabase-js";
import { useHqShell } from "@/components/hq/HqShellContext";
import ChatBubbleBody from "@/components/hq/messenger/ChatBubbleBody";
import HqOrgAccordionTree from "@/components/hq/messenger/HqOrgAccordionTree";
import {
  buildChatMessageContent,
  type ChatReplyMeta,
  fetchLatestRoomMessages,
  getChatMessagePreview,
  mergeChatMessagesChronologically,
  ROOM_PINS_STORAGE_KEY,
  scrollToChatMessageElement,
  uploadChatAttachmentFile,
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

  // 공지 핀 · 답장 · 파일 첨부 · 그룹방 정보/이름변경 모달 상태
  const [pinnedByRoom, setPinnedByRoom] = useState<Record<string, string>>({});
  const [pinExpanded, setPinExpanded] = useState(false);
  const [replyTarget, setReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [activeActionMsgId, setActiveActionMsgId] = useState<string | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [roomInfoOpen, setRoomInfoOpen] = useState(false);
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

  // 공지 핀 초기 로드 (localStorage + 서버 공유 원장 동기화)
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
    void hqFetch<{
      success: boolean;
      data: { pinsByRoom?: Record<string, string> };
    }>("/api/hq/messenger")
      .then((res) => {
        const serverPins = res?.data?.pinsByRoom;
        if (serverPins) {
          setPinnedByRoom((prev) => {
            const merged: Record<string, string> = { ...prev, ...serverPins };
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
      })
      .catch(() => {});
  }, []);

  const handleSaveRoomPin = useCallback((roomId: string, rawText: string) => {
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
    setPinExpanded(false);

    void hqFetch("/api/hq/messenger", {
      method: "POST",
      body: { action: "SET_PIN", room_id: roomId, text: cleanText },
    }).catch(() => {});

    activeChannelRef.current?.send({
      type: "broadcast",
      event: "pin_updated",
      payload: { room_id: roomId, text: cleanText },
    });
  }, []);

  useEffect(() => {
    if (!activeRoomId) return;
    const box = messagesContainerRef.current;
    if (box) {
      box.scrollTop = box.scrollHeight;
    } else {
      messagesEndRef.current?.scrollIntoView({ behavior: "auto" });
    }
  }, [messages, typingStaffName, activeRoomId]);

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
            isHqAppActivelyVisible();
          const unread = msgs.filter(
            (m) =>
              m.sender_id !== instId &&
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
      { table: "internal_chat_message", events: ["INSERT"] },
      async (payload) => {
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
          if (incoming.sender_id !== instId && isHqAppActivelyVisible()) {
            await supabase
              .from("internal_chat_member")
              .update({ last_read_at: new Date().toISOString() })
              .eq("room_id", incoming.room_id)
              .eq("instructor_id", instId);
            void dismissDeliveredChatRoomNotifications(
              String(incoming.room_id),
              activeRoomNameRef.current
            );
          }
        }

        await supabase
          .from("internal_chat_member")
          .update({ is_active: true })
          .eq("room_id", incoming.room_id)
          .eq("instructor_id", instId);

        void fetchRooms();
      }
    );

    const unsubMember = subscribePostgresChanges(
      { table: "internal_chat_member", events: ["INSERT", "UPDATE"] },
      (payload) => {
        const updated = payload.new as
          | { room_id?: string; instructor_id?: string; last_read_at?: string }
          | undefined;
        if (payload.eventType === "UPDATE" && updated) {
          if (String(activeRoomIdRef.current) === String(updated.room_id)) {
            setRoomMembers((prev) =>
              prev.map((m) =>
                m.instructor_id === updated.instructor_id
                  ? { ...m, last_read_at: updated.last_read_at }
                  : m
              )
            );
          }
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
      setPinExpanded(false);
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
          (payload: { payload?: { room_id?: string; text?: string } }) => {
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
        .subscribe();

      try {
        const visibleNow = isHqAppActivelyVisible();
        await supabase
          .from("internal_chat_member")
          .update(
            visibleNow
              ? { last_read_at: new Date().toISOString(), is_active: true }
              : { is_active: true }
          )
          .eq("room_id", roomId)
          .eq("instructor_id", instId);

        const [latestMsgs, memRes] = await Promise.all([
          fetchLatestRoomMessages<ChatMessageItem>(roomId, 500),
          supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, last_read_at, instructor(name, position, chat_position, profile_image_url)"
            )
            .eq("room_id", roomId),
        ]);
        setMessages((prev) =>
          mergeChatMessagesChronologically(prev, latestMsgs)
        );
        setRoomMembers((memRes.data || []) as ChatRoomMemberItem[]);
        if (visibleNow) {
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
        const visibleNow = markReadIfVisible && isHqAppActivelyVisible();
        if (visibleNow) {
          await supabase
            .from("internal_chat_member")
            .update({ last_read_at: new Date().toISOString(), is_active: true })
            .eq("room_id", currentRoomId)
            .eq("instructor_id", instId);
          void dismissDeliveredChatRoomNotifications(
            currentRoomId,
            activeRoomNameRef.current
          );
        }

        const [latestMsgs, memRes] = await Promise.all([
          fetchLatestRoomMessages<ChatMessageItem>(currentRoomId, 500),
          supabase
            .from("internal_chat_member")
            .select(
              "instructor_id, last_read_at, instructor(name, position, chat_position, profile_image_url)"
            )
            .eq("room_id", currentRoomId),
        ]);

        if (String(activeRoomIdRef.current) === String(currentRoomId)) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, latestMsgs)
          );
          if (memRes.data) {
            setRoomMembers(memRes.data as ChatRoomMemberItem[]);
          }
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

    // 채팅방이 화면에 열려 있는 동안 소켓 일시 지연으로 누락된 메시지가 없도록 가벼운 보정 동기화 수행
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

    const customTitle = prompt("그룹 채팅방 이름을 입력해 주세요 (선택):");
    if (customTitle === null) return;

    try {
      const selectedNames = allInstructors
        .filter((i) => selectedInstIds.includes(i.instructor_id))
        .map((i) => i.name);
      const defaultTitle =
        selectedNames.slice(0, 3).join(", ") +
        (selectedNames.length > 3 ? ` 외 ${selectedNames.length - 3}명` : "");
      const roomName = customTitle.trim() || defaultTitle || "그룹 대화방";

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

  const handleInputChange = (val: string) => {
    setChatInput(val);
    if (activeChannelRef.current && activeRoomId) {
      activeChannelRef.current.send({
        type: "broadcast",
        event: "typing",
        payload: { sender_id: instId, sender_name: instName },
      });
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

  const activeRoomObj = useMemo(
    () => rooms.find((r) => String(r.room_id) === String(activeRoomId)) || null,
    [rooms, activeRoomId]
  );

  const isGroupRoom =
    activeRoomObj?.internal_chat_room?.room_type === "GROUP" ||
    roomMembers.length > 2;

  const currentRoomPin = activeRoomId ? pinnedByRoom[activeRoomId] || "" : "";

  const totalUnreadRoomsBadge = useMemo(
    () => rooms.reduce((acc, r) => acc + (r.unreadCount || 0), 0),
    [rooms]
  );

  const handleRenameGroupRoom = async () => {
    if (!activeRoomId) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      alert("변경할 채팅방 이름을 입력해 주세요.");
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
          : "채팅방 이름 변경 중 오류가 발생했습니다."
      );
    } finally {
      setRenamingBusy(false);
    }
  };

  if (activeRoomId) {
    return (
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-[#dbeafe]/35 relative">
        {/* 상단 채팅방 헤더 (그룹방 이름 터치 시 참여자 목록 + 방 이름 변경 시트 오픈) */}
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
                <span className="text-[15.5px] font-extrabold text-slate-900 truncate">
                  {activeRoomName}
                </span>
                <span className="text-[11.5px] font-extrabold text-slate-400 shrink-0">
                  ▾
                </span>
              </div>
              <div className="text-[11.5px] text-slate-500 font-semibold">
                참여자 {roomMembers.length}명
                {isGroupRoom
                  ? " · 터치하여 멤버 보기/이름 변경"
                  : " · 참여자 보기"}
              </div>
            </button>
          </div>
        </div>

        {/* 상단 고정 공지 핀 배너 (데스크톱 메신저와 실시간 연동) */}
        {currentRoomPin && (
          <div className="bg-amber-50/95 border-b border-amber-200/80 px-3.5 py-2 flex items-start justify-between gap-2.5 shrink-0 z-10">
            <button
              type="button"
              onClick={() => setPinExpanded((v) => !v)}
              className="flex items-start gap-2 min-w-0 flex-1 text-left"
            >
              <span className="text-[12.5px] font-extrabold text-amber-800 shrink-0 mt-0.5">
                📌 공지
              </span>
              <span
                className={`text-[13px] text-slate-800 font-semibold leading-snug ${
                  pinExpanded ? "whitespace-pre-wrap break-words" : "truncate"
                }`}
              >
                {currentRoomPin}
              </span>
            </button>
            <button
              type="button"
              onClick={() => handleSaveRoomPin(activeRoomId, "")}
              className="text-[11.5px] font-extrabold text-amber-800/80 active:text-rose-600 shrink-0 px-1.5 py-0.5 rounded"
            >
              해제
            </button>
          </div>
        )}

        {/* 메시지 목록 (빈 영역 터치 시 선택된 메시지 액션 닫기) */}
        <div
          ref={messagesContainerRef}
          onClick={() => setActiveActionMsgId(null)}
          className="flex-1 overflow-y-auto px-3.5 py-3 space-y-3"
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

              const senderObj = roomMembers.find(
                (rm) => String(rm.instructor_id) === String(msg.sender_id)
              );
              const senderInst = Array.isArray(senderObj?.instructor)
                ? senderObj?.instructor[0]
                : senderObj?.instructor;
              const senderName = isMe
                ? instName
                : senderInst?.name || "구성원";
              const senderPos =
                senderInst?.chat_position || senderInst?.position || "";
              const senderAvatar = resolveStoragePublicUrl(
                senderInst?.profile_image_url
              );

              const msgTimeMs = new Date(msg.created_at).getTime();
              const unreadCount = roomMembers.filter(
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
                            <span className="text-slate-200">|</span>
                            <button
                              type="button"
                              onClick={() => {
                                handleSaveRoomPin(activeRoomId, msg.content);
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
                        } ${isActionOpen ? "ring-2 ring-brand/35" : ""}`}
                      >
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
                            <span className="text-slate-200">|</span>
                            <button
                              type="button"
                              onClick={() => {
                                handleSaveRoomPin(activeRoomId, msg.content);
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

        {/* 하단 입력 바 (📎 파일/사진 첨부 + 메시지 입력 + 전송) */}
        <div className="bg-white border-t border-slate-200 p-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] flex items-end gap-2 shrink-0">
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

          <textarea
            ref={chatTextareaRef}
            rows={1}
            value={chatInput}
            onChange={(e) => handleInputChange(e.target.value)}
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
            placeholder="메시지를 입력하세요..."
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

        {/* 그룹 채팅방 참여자 리스트 & 채팅방 이름 변경 바텀 시트 */}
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
                    {isGroupRoom ? "👥 그룹 채팅방 정보" : "💬 대화방 참여자"}
                  </div>
                  <div className="text-[12.5px] text-slate-500 mt-0.5">
                    참여 중인 구성원 {roomMembers.length}명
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
                {isGroupRoom && (
                  <div className="space-y-2">
                    <label className="block text-[12.5px] font-extrabold text-slate-600">
                      ✏️ 그룹 채팅방 이름 변경
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        value={renameDraft}
                        onChange={(e) => setRenameDraft(e.target.value)}
                        placeholder="새 그룹 채팅방 이름 입력..."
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
                  <div className="text-[12.5px] font-extrabold text-slate-600">
                    참여 구성원 ({roomMembers.length}명)
                  </div>
                  <div className="divide-y divide-slate-100 rounded-2xl border border-slate-200 bg-white overflow-hidden">
                    {roomMembers.map((rm) => {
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
              </div>
            </div>
          </div>
        )}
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
        <div className="flex-1 overflow-y-auto divide-y divide-slate-100 bg-white">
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
            rooms.map((r) => {
              const previewText = r.latestMsg
                ? getChatMessagePreview(r.latestMsg.content, 36)
                : "대화 내용이 없습니다.";
              return (
                <button
                  key={r.room_id}
                  type="button"
                  onClick={() => void openRoom(r.room_id, r.displayTitle)}
                  className="w-full px-4 py-3.5 flex items-center gap-3 text-left active:bg-slate-50 transition-colors"
                >
                  <div className="w-11 h-11 rounded-2xl bg-slate-100 border border-slate-200 flex items-center justify-center text-[15px] font-extrabold text-slate-600 overflow-hidden shrink-0">
                    {r.displayAvatar ? (
                      <img
                        src={r.displayAvatar}
                        alt={r.displayTitle}
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <span>
                        {r.internal_chat_room?.room_type === "GROUP"
                          ? "👥"
                          : r.displayTitle?.slice(0, 1) || "H"}
                      </span>
                    )}
                  </div>

                  <div className="flex-1 min-w-0">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[14px] font-extrabold text-slate-900 truncate">
                        {r.displayTitle}
                      </span>
                      <span className="text-[11.5px] text-slate-400 shrink-0">
                        {formatShortTime(
                          r.latestMsg?.created_at ||
                            r.internal_chat_room?.created_at
                        )}
                      </span>
                    </div>
                    <div className="flex items-center justify-between gap-2 mt-1">
                      <p className="text-[13.5px] text-slate-500 truncate">
                        {previewText}
                      </p>
                      {r.unreadCount > 0 && (
                        <span className="min-w-[22px] h-[22px] px-1.5 rounded-full bg-rose-600 text-white text-[11.5px] font-extrabold flex items-center justify-center shrink-0">
                          {r.unreadCount > 99 ? "99+" : r.unreadCount}
                        </span>
                      )}
                    </div>
                  </div>
                </button>
              );
            })
          )}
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
                  : `선택한 ${selectedInstIds.length}명과 그룹 채팅 시작`}
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
