// src/app/hq/messenger/page.tsx
"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { supabase } from "@/lib/supabase";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { useHqShell } from "@/components/hq/HqShellContext";
import ChatBubbleBody from "@/components/hq/messenger/ChatBubbleBody";
import HqDraggableRoomList from "@/components/hq/messenger/HqDraggableRoomList";
import HqMessengerLeftHub from "@/components/hq/messenger/HqMessengerLeftHub";
import HqOrgAccordionTree from "@/components/hq/messenger/HqOrgAccordionTree";
import HqRoomNoticeHistoryModal from "@/components/hq/messenger/HqRoomNoticeHistoryModal";
import ChatRoomInviteModal, {
  type InviteMembersResult,
} from "@/components/hq/messenger/ChatRoomInviteModal";
import type { TeamHubTabKey } from "@/components/hq/messenger/HqTeamHubPanel";
import {
  EMPTY_USER_ROOM_PREFS,
  type HqChatImportantItem,
  type HqChatNoticeHistoryItem,
  type HqChatUserRoomPrefs,
  type HqMessengerMetaPayload,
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

export default function HqMessengerPage() {
  const {
    instId,
    me,
    members: hqMembers,
    companySettings,
    isHqAdmin,
    isDevSuperAdmin,
    canAccessMenu,
    refreshChatUnread,
  } = useHqShell();
  const instName = me?.name || "본부 구성원";

  const [activeView, setActiveView] = useState<"list" | "room" | "new">("new");
  const [rooms, setRooms] = useState<any[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [activeRoomName, setActiveRoomName] = useState("");
  const [messages, setMessages] = useState<any[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [unreadCount, setUnreadCount] = useState(0);

  const [allInstructors, setAllInstructors] = useState<any[]>([]);
  const [viewerIsItStrategy, setViewerIsItStrategy] = useState<
    boolean | undefined
  >(undefined);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [selectedInstIds, setSelectedInstIds] = useState<string[]>([]);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [roomMembers, setRoomMembers] = useState<any[]>([]);

  const [typingStaffName, setTypingStaffName] = useState<string | null>(null);
  const [leftHubOpen, setLeftHubOpen] = useState(true);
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
  const [noticeHistoryModalOpen, setNoticeHistoryModalOpen] = useState(false);

  // @멘션 자동완성 팝오버 상태
  const [mentionState, setMentionState] = useState<{
    open: boolean;
    startIdx: number;
    query: string;
    cursor: number;
  }>({ open: false, startIdx: -1, query: "", cursor: 0 });

  const [msgSearchOpen, setMsgSearchOpen] = useState(false);
  const [msgSearchQuery, setMsgSearchQuery] = useState("");
  const [replyTarget, setReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [isFileDragging, setIsFileDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const chatInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem(ROOM_PINS_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object") {
          setPinnedByRoom(parsed);
        }
      }
    } catch {
      // ignore storage error
    }
    void hqFetch<{
      success: boolean;
      data: Partial<HqMessengerMetaPayload>;
    }>("/api/hq/messenger")
      .then((res) => {
        const d = res?.data;
        if (!d) return;
        const serverPins = d.pinsByRoom;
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
        if (Array.isArray(d.teamHubIds)) setTeamHubIds(d.teamHubIds);
        if (d.noticeHistoryByRoom) setNoticeHistoryByRoom(d.noticeHistoryByRoom);
        if (d.importantByRoom) setImportantByRoom(d.importantByRoom);
        if (d.userPrefs) setUserPrefs(d.userPrefs);
        if (typeof d.canPromoteTeamHub === "boolean") {
          setServerCanPromote(d.canPromoteTeamHub);
        }
      })
      .catch(() => {});
  }, []);

  const canPromoteTeamHub =
    serverCanPromote ||
    isHqAdmin ||
    isDevSuperAdmin ||
    (me?.rank_level ?? 0) >= 4;

  const handleSaveRoomPin = (
    roomId: string,
    rawText: string,
    sourceMessageId?: string
  ) => {
    const cleanText = getChatMessagePreview(rawText, 240);
    setPinnedByRoom((prev) => {
      const next = { ...prev };
      if (cleanText) next[roomId] = cleanText;
      else delete next[roomId];
      try {
        localStorage.setItem(ROOM_PINS_STORAGE_KEY, JSON.stringify(next));
      } catch {
        // ignore storage error
      }
      return next;
    });
    void hqFetch<{
      success: boolean;
      data?: {
        text?: string;
        noticeHistory?: HqChatNoticeHistoryItem[];
      };
    }>("/api/hq/messenger", {
      method: "POST",
      body: {
        action: "SET_PIN",
        room_id: roomId,
        text: cleanText,
        ...(sourceMessageId ? { source_message_id: sourceMessageId } : {}),
      },
    })
      .then((res) => {
        const hist = res?.data?.noticeHistory;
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
          },
        });
      })
      .catch(() => {});
  };

  const handleDeleteNoticeHistory = async (
    roomId: string,
    noticeId: string
  ) => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: {
          text?: string;
          noticeHistory?: HqChatNoticeHistoryItem[];
        };
      }>("/api/hq/messenger", {
        method: "POST",
        body: {
          action: "DELETE_NOTICE_HISTORY",
          room_id: roomId,
          notice_id: noticeId,
        },
      });
      const nextText = res?.data?.text || "";
      const nextHist = res?.data?.noticeHistory || [];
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
        payload: { room_id: roomId, text: nextText, noticeHistory: nextHist },
      });
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "공지 삭제에 실패했습니다.");
    }
  };

  const handleToggleTeamHub = async (roomId: string, enabled: boolean) => {
    if (!canPromoteTeamHub) {
      alert("팀 허브 격상 및 해제는 Lv.4 이상 임원 또는 최고관리자만 가능합니다.");
      return;
    }
    const confirmMsg = enabled
      ? "이 그룹 대화방을 '🏛️ 팀 허브'로 격상하시겠습니까?\n대화방 목록 최상단에 고정되며 멤버·파일함·중요·공지이력·@멘션 기능이 열립니다."
      : "이 대화방의 '팀 허브' 지정을 해제하고 일반 그룹방으로 되돌리시겠습니까?";
    if (!confirm(confirmMsg)) return;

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
          payload: { room_id: roomId, enabled, teamHubIds: res.data.teamHubIds },
        });
      }
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "팀 허브 설정 변경에 실패했습니다."
      );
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
        body: {
          action: "TOGGLE_IMPORTANT",
          room_id: roomId,
          ...item,
        },
      });
      const nextList = res?.data?.list;
      if (Array.isArray(nextList)) {
        setImportantByRoom((prev) => ({ ...prev, [roomId]: nextList }));
        activeChannelRef.current?.send({
          type: "broadcast",
          event: "important_updated",
          payload: { room_id: roomId, list: nextList },
        });
      }
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "중요 설정 변경에 실패했습니다."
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

  useSyncActiveChatRoomForPush(activeRoomId, Boolean(activeRoomId));

  const activeRoomIdRef = useRef<string | null>(null);
  useEffect(() => {
    activeRoomIdRef.current = activeRoomId;
  }, [activeRoomId]);

  const activeChannelRef = useRef<any>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const messagesScrollRef = useRef<HTMLDivElement>(null);
  const typingTimerRef = useRef<any>(null);

  useChatAutoScrollToBottom(
    messagesScrollRef,
    activeRoomId,
    messages.length,
    typingStaffName
  );

  const loadRooms = async () => {
    if (!instId) return;
    try {
      const { data } = await supabase
        .from("internal_chat_member")
        .select(
          "room_id, internal_chat_room(title, room_type, created_at), last_read_at"
        )
        .eq("instructor_id", instId)
        .eq("is_active", true);

      let totalUnread = 0;
      const roomsWithData = await Promise.all(
        (data || []).map(async (r: any) => {
          const { data: msgs } = await supabase
            .from("internal_chat_message")
            .select("message_id, content, created_at, sender_id")
            .eq("room_id", r.room_id)
            .order("created_at", { ascending: false });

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
            isChatRoomVisibleOnScreen() &&
            String(r.room_id) === String(activeRoomIdRef.current);
          const unread = (msgs || []).filter(
            (m: any) =>
              m.sender_id !== instId &&
              !isSystemChatMessage(m.content) &&
              new Date(m.created_at) >
                new Date(r.last_read_at || "1970-01-01T00:00:00Z")
          ).length;
          if (!isRoomActive) totalUnread += unread;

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
      if (activeRoomIdRef.current) {
        const matchedActive = roomsWithData.find(
          (r) => String(r.room_id) === String(activeRoomIdRef.current)
        );
        if (matchedActive?.displayTitle) {
          setActiveRoomName(matchedActive.displayTitle);
        }
      }
      setUnreadCount(totalUnread);
      refreshChatUnread();
    } catch {
      // ignore
    }
  };

  const loadDirectoryInstructors = async () => {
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
  };

  const showNewChatView = async () => {
    setActiveView("new");
    setSearchKeyword("");
    setSelectedInstIds([]);
    await loadDirectoryInstructors();
  };

  useEffect(() => {
    const syncDesktopRoom = async () => {
      if (!instId) return;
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
      loadRooms();
    };
    const onVisible = () => {
      if (isChatRoomVisibleOnScreen()) void syncDesktopRoom();
    };
    const onResumed = () => void syncDesktopRoom();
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
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId]);

  useEffect(() => {
    if (!instId) return;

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
      // ignore storage error
    }

    if (!handoffRoomId && typeof window !== "undefined") {
      const qRoomId = new URLSearchParams(window.location.search).get("roomId");
      if (qRoomId) {
        handoffRoomId = qRoomId;
      }
    }

    loadDirectoryInstructors();
    loadRooms();

    if (handoffRoomId) {
      openRoom(handoffRoomId, handoffRoomName || "대화방");
      if (handoffDraft) {
        setChatInput(handoffDraft);
      }
    } else {
      setActiveView("new");
      setSearchKeyword("");
      setSelectedInstIds([]);
    }

    const onOpenRoomEvent = (evt: Event) => {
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
      openRoom(rId, custom.detail?.roomName || "대화방");
      if (custom.detail?.draftText) {
        setChatInput(custom.detail.draftText);
      }
    };
    window.addEventListener("hq:open-messenger-room", onOpenRoomEvent);

    const unsubHqMsg = subscribePostgresChanges(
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
        const isRoomActive =
          isChatRoomVisibleOnScreen() &&
          String(activeRoomIdRef.current) === String(payload.new.room_id);

        if (String(activeRoomIdRef.current) === String(payload.new.room_id)) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [payload.new])
          );
        }
        if (isRoomActive && payload.new.sender_id !== instId) {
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
        await reactivateDirectRoomIfNeeded(
          String(payload.new.room_id),
          instId,
          payload.new.content
        );
        loadRooms();
      }
    );

    const unsubHqMember = subscribePostgresChanges(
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
      window.removeEventListener("hq:open-messenger-room", onOpenRoomEvent);
      unsubHqMsg();
      unsubHqMember();
      if (activeChannelRef.current) {
        supabase.removeChannel(activeChannelRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instId]);

  const toggleInstSelection = (id: string) =>
    setSelectedInstIds((prev) =>
      prev.includes(id) ? prev.filter((i) => i !== id) : [...prev, id]
    );

  const openRoom = async (roomId: string, roomName: string) => {
    setActiveRoomId(roomId);
    setActiveRoomName(roomName);
    setActiveView("room");
    setMsgSearchOpen(false);
    setMsgSearchQuery("");
    setMessages([]);
    setUnreadCount((prev) =>
      Math.max(
        0,
        prev - (rooms.find((r: any) => r.room_id === roomId)?.unreadCount || 0)
      )
    );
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
    setNoticeHistoryModalOpen(false);
    setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    if (teamHubIds.includes(roomId)) {
      setTeamHubTab("FILES");
    }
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
          try {
            localStorage.setItem(ROOM_PINS_STORAGE_KEY, JSON.stringify(next));
          } catch {
            // ignore
          }
          return next;
        });
        if (Array.isArray(p.noticeHistory)) {
          setNoticeHistoryByRoom((prev) => ({
            ...prev,
            [p.room_id]: p.noticeHistory,
          }));
        }
      })
      .on("broadcast", { event: "team_hub_updated" }, (payload: any) => {
        const p = payload?.payload;
        if (Array.isArray(p?.teamHubIds)) {
          setTeamHubIds(p.teamHubIds);
        }
      })
      .on("broadcast", { event: "important_updated" }, (payload: any) => {
        const p = payload?.payload;
        if (p?.room_id && Array.isArray(p.list)) {
          setImportantByRoom((prev) => ({ ...prev, [p.room_id]: p.list }));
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
      loadRooms();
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
      let rId = null;
      if (targetRooms && targetRooms.length > 0) {
        const { data: commonMembers } = await supabase
          .from("internal_chat_member")
          .select("room_id, internal_chat_room!inner(room_type)")
          .eq("instructor_id", instId)
          .in(
            "room_id",
            targetRooms.map((r) => r.room_id)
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

  const handleStartGroupChat = async () => {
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

  const uploadFilesToActiveRoom = async (files: File[]) => {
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
      alert(
        err instanceof Error
          ? err.message
          : "첨부파일 업로드 중 오류가 발생했습니다."
      );
    } finally {
      setUploadingFile(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files;
    if (!fileList || fileList.length === 0) return;
    await uploadFilesToActiveRoom(Array.from(fileList));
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

  const handleRenameActiveRoom = async () => {
    if (!activeRoomId) return;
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
      loadRooms();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "이름 변경에 실패했습니다.");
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
      loadRooms();
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "메시지 삭제 중 오류가 발생했습니다."
      );
    }
  };

  const deleteRoom = async (roomId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!confirm("⚠️ 이 대화방을 목록에서 삭제(나가기) 하시겠습니까?")) return;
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
        setActiveView("list");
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

  const activeRoomObj = rooms.find((r) => r.room_id === activeRoomId);
  const isActiveTeamHub = Boolean(
    activeRoomId && teamHubIds.includes(String(activeRoomId))
  );
  const isActiveGroupRoom = Boolean(
    activeRoomObj?.internal_chat_room?.room_type === "GROUP" ||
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
  const isActivePinnedRoom = Boolean(
    activeRoomId && userPrefs.pinnedRoomIds.includes(String(activeRoomId))
  );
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
    () => new Set(currentImportantItems.map((x) => x.message_id)),
    [currentImportantItems]
  );

  // @멘션 후보 리스트 (전체 + 현재 방 참여 멤버)
  const mentionCandidates = useMemo(() => {
    if (!mentionState.open) return [];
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
        key: "__ALL__",
        insertName: isActiveTeamHub ? "팀허브전체" : "방멤버전체",
        displayLabel: isActiveTeamHub ? "@팀허브전체" : "@방멤버전체",
        subLabel: `참여자 ${activeRoomMembers.length}명 전체 알림`,
        avatar: null,
        isAll: true,
      },
    ];
    activeRoomMembers.forEach((rm: any) => {
      const inst = Array.isArray(rm.instructor)
        ? rm.instructor[0]
        : rm.instructor;
      const hm = hqMembers.find(
        (m) => String(m.instructor_id) === String(rm.instructor_id)
      );
      const name = (hm?.name || inst?.name || "").trim();
      if (!name) return;
      const sub = [
        hm?.department && hm.department !== "미지정" ? hm.department : "",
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
    if (!q) return list;
    return list.filter(
      (c) =>
        c.insertName.toLowerCase().includes(q) ||
        c.displayLabel.toLowerCase().includes(q) ||
        c.subLabel.toLowerCase().includes(q)
    );
  }, [mentionState.open, mentionState.query, isActiveTeamHub, activeRoomMembers, hqMembers]);

  const handleChatInputChange = (val: string, caretPos?: number) => {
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

    const pos = typeof caretPos === "number" ? caretPos : val.length;
    const beforeCaret = val.slice(0, pos);
    const match = /(^|\s)@([가-힣a-zA-Z0-9_]*)$/.exec(beforeCaret);
    if (match) {
      const startIdx = beforeCaret.length - match[2].length - 1;
      setMentionState({
        open: true,
        startIdx,
        query: match[2],
        cursor: 0,
      });
    } else if (mentionState.open) {
      setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    }
  };

  const applyMentionCandidate = (insertName: string) => {
    const el = chatInputRef.current;
    const caret = el ? el.selectionStart ?? chatInput.length : chatInput.length;
    const start =
      mentionState.startIdx >= 0 ? mentionState.startIdx : caret;
    const nextVal = `${chatInput.slice(0, start)}@${insertName} ${chatInput.slice(
      caret
    )}`;
    setChatInput(nextVal);
    setMentionState({ open: false, startIdx: -1, query: "", cursor: 0 });
    window.setTimeout(() => {
      if (chatInputRef.current) {
        const nextPos = start + insertName.length + 2;
        chatInputRef.current.focus();
        chatInputRef.current.setSelectionRange(nextPos, nextPos);
      }
    }, 0);
  };

  const triggerMentionButton = () => {
    const el = chatInputRef.current;
    const caret = el ? el.selectionStart ?? chatInput.length : chatInput.length;
    const needsSpace = caret > 0 && !/\s/.test(chatInput[caret - 1]);
    const prefix = needsSpace ? " @" : "@";
    const nextVal = `${chatInput.slice(0, caret)}${prefix}${chatInput.slice(
      caret
    )}`;
    const nextCaret = caret + prefix.length;
    setChatInput(nextVal);
    setMentionState({
      open: true,
      startIdx: nextCaret - 1,
      query: "",
      cursor: 0,
    });
    window.setTimeout(() => {
      if (chatInputRef.current) {
        chatInputRef.current.focus();
        chatInputRef.current.setSelectionRange(nextCaret, nextCaret);
      }
    }, 0);
  };

  const displayedMessages = useMemo(() => {
    const q = msgSearchQuery.trim().toLowerCase();
    if (!msgSearchOpen || !q) return messages;
    return messages.filter((m) =>
      String(m.content || "")
        .toLowerCase()
        .includes(q)
    );
  }, [messages, msgSearchOpen, msgSearchQuery]);

  return (
    <div className="flex-1 flex min-h-0 h-full overflow-hidden">
      {/* 좌측 허브 (일반 방: 3단 소통 컨텍스트 허브 / 팀 허브: 네이트온 팀룸 스타일 6탭 워크스페이스) */}
      {leftHubOpen && (
        <HqMessengerLeftHub
          activeRoomId={activeRoomId}
          activeRoomName={activeRoomName}
          roomType={activeRoomObj?.internal_chat_room?.room_type}
          roomMembers={activeRoomMembers}
          messages={messages}
          allInstructors={allInstructors}
          myInstId={instId}
          myMember={me}
          hqMembers={hqMembers}
          orgNodes={companySettings?.extra_settings?.org_chart_nodes}
          canAccessMenu={canAccessMenu}
          pinnedText={currentRoomPin}
          onSavePinnedText={(txt, srcMsgId) => {
            if (activeRoomId) handleSaveRoomPin(activeRoomId, txt, srcMsgId);
          }}
          msgSearchOpen={msgSearchOpen}
          msgSearchQuery={msgSearchQuery}
          msgMatchCount={displayedMessages.length}
          onToggleMsgSearch={() => {
            setMsgSearchOpen((v) => {
              if (v) setMsgSearchQuery("");
              return !v;
            });
          }}
          onChangeMsgSearch={setMsgSearchQuery}
          onQuickStartDirect={startDirectWith}
          isTeamHub={isActiveTeamHub}
          teamHubTab={teamHubTab}
          onChangeTeamHubTab={setTeamHubTab}
          noticeHistory={currentNoticeHistory}
          onDeleteNoticeHistory={(nid) => {
            if (activeRoomId) void handleDeleteNoticeHistory(activeRoomId, nid);
          }}
          importantItems={currentImportantItems}
          onToggleImportant={(item) => {
            if (activeRoomId) void handleToggleImportantMessage(activeRoomId, item);
          }}
          onOpenNoticeHistoryModal={() => setNoticeHistoryModalOpen(true)}
          onInviteMembers={() => setInviteModalOpen(true)}
        />
      )}

      {/* 중앙: 대화방 메인 영역 */}
      <div
        onDragEnter={handleChatDragEnter}
        onDragOver={handleChatDragOver}
        onDragLeave={handleChatDragLeave}
        onDrop={(e) => void handleChatDrop(e)}
        className={`${
          !activeRoomId ? "hidden md:flex" : "flex"
        } flex-1 flex-col bg-[#eef2f6] relative min-w-0 overflow-hidden`}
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
            <div className="bg-white px-4 sm:px-5 py-3 border-b border-slate-200 flex items-center gap-2.5 z-10 shrink-0 shadow-xs">
              <button
                type="button"
                onClick={() => {
                  setActiveView("list");
                  setActiveRoomId(null);
                  loadRooms();
                }}
                className="md:hidden p-2 text-slate-500 bg-slate-100 hover:bg-slate-200 rounded-lg"
              >
                ←
              </button>
              <button
                type="button"
                onClick={() => setLeftHubOpen((v) => !v)}
                className={`hidden lg:inline-flex px-2.5 py-1.5 rounded-lg border text-[11px] font-bold shrink-0 transition-colors ${
                  isActiveTeamHub
                    ? "border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700"
                    : "border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-600"
                }`}
                title={leftHubOpen ? "좌측 허브 패널 접기" : "좌측 허브 패널 펼치기"}
              >
                {leftHubOpen
                  ? isActiveTeamHub
                    ? "◧ 팀허브 접기"
                    : "◧ 허브 접기"
                  : isActiveTeamHub
                    ? "◨ 팀허브 열기"
                    : "◨ 허브 열기"}
              </button>
              <div
                className={`w-10 h-10 rounded-full flex justify-center items-center font-bold shrink-0 overflow-hidden relative border ${
                  isActiveTeamHub
                    ? "bg-indigo-600 border-indigo-500 text-white"
                    : "bg-slate-100 border-slate-200 text-slate-500"
                }`}
              >
                <span className="absolute z-0">
                  {isActiveTeamHub ? "🏛️" : "💬"}
                </span>
                {!isActiveTeamHub && activeRoomObj?.displayAvatar && (
                  <img
                    src={activeRoomObj.displayAvatar}
                    className="absolute w-full h-full object-cover z-10"
                    alt="profile"
                  />
                )}
              </div>
              <div className="flex flex-col flex-1 min-w-0">
                <div className="flex items-center gap-1.5 min-w-0">
                  {isActiveTeamHub && (
                    <span className="px-1.5 py-0.5 rounded bg-indigo-600 text-white text-[10px] font-extrabold shrink-0">
                      팀 허브
                    </span>
                  )}
                  <span className="font-bold text-slate-800 text-[15px] truncate">
                    {activeRoomName}
                  </span>
                  {isActiveGroupRoom && (
                    <button
                      type="button"
                      onClick={() => void handleRenameActiveRoom()}
                      className="text-xs text-slate-400 hover:text-brand shrink-0"
                      title="그룹 대화방 이름 변경"
                    >
                      ✏️
                    </button>
                  )}
                </div>
                {activeRoomMembers.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      if (isActiveTeamHub) {
                        setLeftHubOpen(true);
                        setTeamHubTab("MEMBERS");
                      }
                    }}
                    className={`text-left text-[11px] font-semibold w-fit ${
                      isActiveTeamHub
                        ? "text-indigo-500 hover:underline"
                        : "text-slate-400 cursor-default"
                    }`}
                  >
                    참여 {activeRoomMembers.length}명
                    {isActiveTeamHub ? " · 멤버 보기" : ""}
                  </button>
                )}
              </div>

              {/* 상단 헤더 액션 버튼군: 대화상대 초대 · 상단 고정 · 팀 허브 승격(Lv.4+) · 공지 이력 · 검색 */}
              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setInviteModalOpen(true)}
                  className="px-2.5 py-1.5 rounded-lg border border-blue-200 bg-blue-50/80 hover:bg-blue-100 text-brand text-[11.5px] font-extrabold transition-colors"
                  title={
                    isActiveGroupRoom
                      ? "현재 대화방에 다른 구성원 초대"
                      : "대화상대를 추가하여 새 그룹 대화방 시작"
                  }
                >
                  👤+ 초대
                </button>

                {!isActiveTeamHub && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleTogglePinRoom(
                        activeRoomId,
                        !isActivePinnedRoom
                      )
                    }
                    className={`px-2.5 py-1.5 rounded-lg border text-[11.5px] font-bold transition-colors ${
                      isActivePinnedRoom
                        ? "bg-amber-50 border-amber-300 text-amber-800 hover:bg-amber-100"
                        : "bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-600"
                    }`}
                    title={
                      isActivePinnedRoom
                        ? "대화방 목록 상단 고정 해제"
                        : "대화방 목록 상단에 고정"
                    }
                  >
                    {isActivePinnedRoom ? "📌 고정됨" : "📌 상단 고정"}
                  </button>
                )}

                {isActiveGroupRoom && canPromoteTeamHub && (
                  <button
                    type="button"
                    onClick={() =>
                      void handleToggleTeamHub(activeRoomId, !isActiveTeamHub)
                    }
                    className={`px-2.5 py-1.5 rounded-lg border text-[11.5px] font-extrabold transition-colors ${
                      isActiveTeamHub
                        ? "bg-indigo-600 border-indigo-600 text-white hover:bg-indigo-700"
                        : "bg-indigo-50 hover:bg-indigo-100 border-indigo-200 text-indigo-700"
                    }`}
                    title={
                      isActiveTeamHub
                        ? "팀 허브 지정 해제 (Lv.4 이상 · 최고관리자)"
                        : "이 그룹방을 팀 허브로 격상 (Lv.4 이상 · 최고관리자)"
                    }
                  >
                    {isActiveTeamHub ? "🏛️ 팀 허브 해제" : "🏛️ 팀 허브 승격"}
                  </button>
                )}

                {!currentRoomPin && currentNoticeHistory.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setNoticeHistoryModalOpen(true)}
                    className="px-2.5 py-1.5 rounded-lg border border-amber-200 bg-amber-50/70 hover:bg-amber-100 text-[11.5px] font-bold text-amber-800 transition-colors"
                    title="이전 공지 목록 보기"
                  >
                    📌 공지 이력 ({currentNoticeHistory.length})
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => {
                    if (isActiveTeamHub) {
                      setLeftHubOpen(true);
                      setTeamHubTab("SEARCH");
                    } else {
                      setMsgSearchOpen((v) => {
                        if (v) setMsgSearchQuery("");
                        return !v;
                      });
                    }
                  }}
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-bold transition-colors ${
                    (isActiveTeamHub && leftHubOpen && teamHubTab === "SEARCH") ||
                    (!isActiveTeamHub && msgSearchOpen)
                      ? "bg-brand text-white border-brand"
                      : "bg-slate-50 hover:bg-slate-100 border-slate-200 text-slate-600"
                  }`}
                >
                  🔍 검색
                </button>
              </div>
            </div>

            {currentRoomPin && (
              <div
                onClick={() => setNoticeHistoryModalOpen(true)}
                className="bg-amber-50/95 hover:bg-amber-100/80 border-b border-amber-200/80 px-5 py-2 flex items-center justify-between gap-3 text-xs shrink-0 cursor-pointer transition-colors"
                title="클릭하여 현재 공지 및 이전 공지 이력 확인"
              >
                <div className="flex items-center gap-2 min-w-0">
                  <span className="font-extrabold text-amber-800 shrink-0">
                    📌 공지
                  </span>
                  <span className="text-slate-700 font-semibold truncate">
                    {currentRoomPin}
                  </span>
                </div>
                <div className="flex items-center gap-2.5 shrink-0">
                  <span className="px-1.5 py-0.5 rounded bg-amber-200/70 text-amber-900 text-[10.5px] font-extrabold">
                    {currentNoticeHistory.length > 1
                      ? `이전 공지 ${currentNoticeHistory.length - 1}건 ▾`
                      : "공지 이력 ▾"}
                  </span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      handleSaveRoomPin(activeRoomId, "");
                    }}
                    className="text-[11px] font-bold text-amber-700/80 hover:text-rose-600"
                    title="상단에서 숨기기 (이전 공지 이력은 보존됩니다)"
                  >
                    해제
                  </button>
                </div>
              </div>
            )}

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
                    (m) =>
                      String(m.instructor_id) !== String(msg.sender_id) &&
                      new Date(
                        m.last_read_at || "1970-01-01T00:00:00Z"
                      ).getTime() < msgTimeMs
                  ).length;
                  const senderInfo = resolveMessageSenderMeta({
                    senderId: String(msg.sender_id),
                    roomMembers,
                    allInstructors,
                    hqMembers,
                  });
                  const avatarUrl = resolveStoragePublicUrl(
                    senderInfo.profile_image_url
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
                        <div className="relative w-9 h-9 bg-slate-300 rounded-full flex justify-center items-center text-white text-xs shrink-0 overflow-hidden shadow-xs mr-2">
                          <span className="absolute z-0 font-bold text-[14px]">
                            {senderInfo?.name?.slice(0, 1) || "T"}
                          </span>
                          {avatarUrl && (
                            <img
                              src={avatarUrl}
                              alt="profile"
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
                            className={`px-4 py-2.5 rounded-2xl shadow-xs text-[14px] leading-relaxed break-words font-medium ${
                              isMe
                                ? "bg-slate-800 text-white rounded-tr-sm"
                                : "bg-white text-slate-800 rounded-tl-sm border border-slate-100"
                            }`}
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
                                title="이 메시지에 답장"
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
                                    importantMessageIdSet.has(
                                      String(msg.message_id)
                                    )
                                      ? "중요 설정 해제"
                                      : "중요 설정 (팀 허브 참여자 전원 공유)"
                                  }
                                  className={`text-[11px] px-0.5 ${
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
                                  handleSaveRoomPin(
                                    activeRoomId,
                                    String(msg.content || "").trim(),
                                    String(msg.message_id)
                                  )
                                }
                                title="이 메시지를 대화방 공지로 고정"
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
                            {isActiveTeamHub &&
                              importantMessageIdSet.has(
                                String(msg.message_id)
                              ) && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setLeftHubOpen(true);
                                    setTeamHubTab("IMPORTANT");
                                  }}
                                  title="중요 설정된 메시지 (클릭하여 중요 목록 보기)"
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

            <div className="bg-white p-4 border-t border-slate-200 flex items-end gap-2 z-10 relative">
              {/* @멘션 자동완성 팝오버 (그룹 대화방 전용) */}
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
                            active ? "bg-blue-50 text-brand" : "hover:bg-slate-50 text-slate-800"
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
                    sendMsg();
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
                onClick={sendMsg}
                disabled={!chatInput.trim()}
                className="px-5 py-3.5 bg-brand text-white rounded-xl hover:bg-brand-hover font-bold text-xs transition-colors shadow-sm disabled:opacity-50 shrink-0"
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
                ◨ 소통 허브 열기
              </button>
            )}
            <div className="max-w-sm bg-white/90 backdrop-blur-xs rounded-3xl border border-slate-200/80 p-8 shadow-xs">
              <div className="w-14 h-14 mx-auto bg-blue-50 text-brand rounded-2xl border border-blue-100 flex items-center justify-center mb-3.5 text-2xl">
                💬
              </div>
              <p className="font-extrabold text-sm text-slate-800">
                전사 소통 메신저 워크스페이스
              </p>
              <p className="text-xs text-slate-500 mt-1.5 leading-relaxed break-keep">
                좌측에서 본부 근무 현황과 최근 공지를 확인하고, 우측 다단계 조직도에서 상대를 선택해 1:1 또는 그룹 대화를 시작하세요.
              </p>
              {rooms.length > 0 && (
                <button
                  type="button"
                  onClick={() => setActiveView("list")}
                  className="mt-4 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-extrabold transition-colors"
                >
                  진행 중인 대화방 보기 ({rooms.length})
                </button>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 우측: 전사 조직도 & 대화방 목록 패널 */}
      <div
        className={`${
          activeRoomId ? "hidden md:flex" : "flex"
        } w-full md:w-[350px] flex-col bg-white border-l border-slate-200 shrink-0 z-10`}
      >
        <div className="flex px-4 pt-3 bg-slate-50 border-b border-slate-200 gap-2 shrink-0">
          <button
            type="button"
            onClick={() => {
              showNewChatView();
              setActiveRoomId(null);
            }}
            className={`flex-1 py-2.5 text-[13px] font-extrabold border-b-2 transition-colors ${
              activeView === "new"
                ? "border-brand text-brand"
                : "border-transparent text-slate-400 hover:text-slate-600"
            }`}
          >
            전사 조직도
          </button>
          <button
            type="button"
            onClick={() => {
              setActiveView("list");
              setActiveRoomId(null);
              loadRooms();
            }}
            className={`flex-1 py-2.5 text-[13px] font-extrabold border-b-2 transition-colors flex items-center justify-center gap-1.5 ${
              activeView !== "new"
                ? "border-brand text-brand"
                : "border-transparent text-slate-400 hover:text-slate-600"
            }`}
          >
            <span>대화방 목록</span>
            {unreadCount > 0 && (
              <span className="bg-rose-500 text-white text-[11px] px-1.5 py-0.5 rounded-full">
                {unreadCount}
              </span>
            )}
          </button>
        </div>

        {activeView === "new" ? (
          <div className="flex-1 flex flex-col min-h-0 bg-slate-50 relative">
            <div className="p-3 border-b border-slate-200 bg-white shrink-0">
              <input
                type="text"
                value={searchKeyword}
                onChange={(e) => setSearchKeyword(e.target.value)}
                placeholder="구성원 이름, 부서, 가맹점 검색"
                className="w-full bg-slate-100 rounded-xl px-3.5 py-2 text-xs font-bold text-slate-700 focus:outline-none focus:ring-2 focus:ring-brand"
              />
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll p-3.5 pb-20">
              <HqOrgAccordionTree
                variant="page"
                instructors={allInstructors}
                hqMembers={hqMembers}
                orgNodes={companySettings?.extra_settings?.org_chart_nodes}
                myInstId={instId}
                myMember={me}
                viewerIsItStrategy={viewerIsItStrategy}
                searchKeyword={searchKeyword}
                selectedInstIds={selectedInstIds}
                onToggleSelect={toggleInstSelection}
              />
            </div>

            <div className="absolute bottom-0 left-0 right-0 p-3.5 bg-white border-t border-slate-200 z-20">
              <button
                type="button"
                onClick={handleStartGroupChat}
                disabled={selectedInstIds.length === 0}
                className={`w-full py-3 rounded-xl font-extrabold text-xs transition-colors ${
                  selectedInstIds.length > 0
                    ? "bg-brand text-white hover:bg-brand-hover shadow-sm"
                    : "bg-slate-200 text-slate-400 cursor-not-allowed"
                }`}
              >
                {selectedInstIds.length > 0
                  ? `${selectedInstIds.length}명과 메신저 시작`
                  : "대화 상대를 선택하세요"}
              </button>
            </div>
          </div>
        ) : (
          <div className="flex-1 overflow-y-auto bg-slate-50 p-3.5 custom-scroll">
            <HqDraggableRoomList
              rooms={rooms}
              activeRoomId={activeRoomId}
              teamHubIds={teamHubIds}
              userPrefs={userPrefs}
              onOpenRoom={openRoom}
              onDeleteRoom={deleteRoom}
              onTogglePinRoom={(rId, pin) => void handleTogglePinRoom(rId, pin)}
              onSaveSectionOrder={(sec, ord) =>
                void handleSaveRoomOrder(sec, ord)
              }
              onStartNewChat={showNewChatView}
            />
          </div>
        )}
      </div>

      {/* 공지 히스토리 모달 (일반 대화방 · 팀 허브 공통 — 상단 공지 바 클릭 시 열림) */}
      {activeRoomId && (
        <HqRoomNoticeHistoryModal
          isOpen={noticeHistoryModalOpen}
          roomName={activeRoomName}
          currentPin={currentRoomPin}
          history={currentNoticeHistory}
          onClose={() => setNoticeHistoryModalOpen(false)}
          onSavePin={(txt, srcMsgId) =>
            handleSaveRoomPin(activeRoomId, txt, srcMsgId)
          }
          onDeleteHistory={(nid) =>
            void handleDeleteNoticeHistory(activeRoomId, nid)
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
    </div>
  );
}
