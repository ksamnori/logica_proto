// src/components/hq/HqChatDrawer.tsx
"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { usePathname, useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { useHqShell } from "./HqShellContext";
import ChatBubbleBody from "./messenger/ChatBubbleBody";
import HqOrgAccordionTree from "./messenger/HqOrgAccordionTree";
import {
  buildChatMessageContent,
  type ChatReplyMeta,
  getChatMessagePreview,
  ROOM_PINS_STORAGE_KEY,
  scrollToChatMessageElement,
  fetchLatestRoomMessages,
  mergeChatMessagesChronologically,
  uploadChatAttachmentFile,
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
  const [replyTarget, setReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [allInstructors, setAllInstructors] = useState<any[]>([]);
  const [viewerIsItStrategy, setViewerIsItStrategy] = useState<
    boolean | undefined
  >(undefined);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [selectedInstIds, setSelectedInstIds] = useState<string[]>([]);

  const activeRoomIdRef = useRef<string | null>(null);
  const drawerOpenRef = useRef<boolean>(false);
  const activeChannelRef = useRef<any>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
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

  useEffect(() => {
    if (!chatDrawerOpen || !activeRoomId) return;
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [messages, typingStaffName, chatDrawerOpen, activeRoomId]);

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
            isHqAppActivelyVisible() &&
            String(r.room_id) === String(activeRoomIdRef.current);

          const unread = (msgs || []).filter(
            (m: any) =>
              m.sender_id !== instId &&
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
      { table: "internal_chat_message", events: ["INSERT"] },
      async (payload) => {
        if (!payload.new) return;
        setTypingStaffName(null);
        const isCurrentOpenRoom =
          drawerOpenRef.current &&
          String(activeRoomIdRef.current) === String(payload.new.room_id);

        if (isCurrentOpenRoom) {
          setMessages((prev) =>
            mergeChatMessagesChronologically(prev, [payload.new])
          );
          if (isHqAppActivelyVisible() && payload.new.sender_id !== instId) {
            await supabase
              .from("internal_chat_member")
              .update({ last_read_at: new Date().toISOString() })
              .eq("room_id", payload.new.room_id)
              .eq("instructor_id", instId);
          }
        }

        await supabase
          .from("internal_chat_member")
          .update({ is_active: true })
          .eq("room_id", payload.new.room_id)
          .eq("instructor_id", instId);

        loadRooms();
      }
    );

    const unsubMember = subscribePostgresChanges(
      { table: "internal_chat_member", events: ["INSERT", "UPDATE"] },
      (payload) => {
        if (payload.eventType === "UPDATE" && payload.new) {
          if (String(activeRoomIdRef.current) === String(payload.new.room_id)) {
            setRoomMembers((prev) =>
              prev.map((m) =>
                m.instructor_id === payload.new.instructor_id
                  ? { ...m, last_read_at: payload.new.last_read_at }
                  : m
              )
            );
          }
        }
        loadRooms();
      }
    );

    return () => {
      unsubMsg();
      unsubMember();
    };
  }, [chatDrawerOpen, instId, allInstructors.length, loadRooms, loadDirectory]);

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
    void hqFetch<{
      success: boolean;
      data: { pinsByRoom?: Record<string, string> };
    }>("/api/hq/messenger")
      .then((res) => {
        const serverPins = res?.data?.pinsByRoom;
        if (serverPins) {
          setPinnedByRoom((prev) => ({ ...prev, ...serverPins }));
        }
      })
      .catch(() => {});
  }, [chatDrawerOpen]);

  const handleSaveRoomPin = (roomId: string, rawText: string) => {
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
    void hqFetch("/api/hq/messenger", {
      method: "POST",
      body: { action: "SET_PIN", room_id: roomId, text: cleanText },
    }).catch(() => {});
    activeChannelRef.current?.send({
      type: "broadcast",
      event: "pin_updated",
      payload: { room_id: roomId, text: cleanText },
    });
  };

  // 드로어가 닫힐 때 브로드캐스트 채널 정리
  useEffect(() => {
    if (!chatDrawerOpen && activeChannelRef.current) {
      supabase.removeChannel(activeChannelRef.current);
      activeChannelRef.current = null;
    }
  }, [chatDrawerOpen]);

  // 창 포커스/가시성 복귀 시 열려 있는 드로어 채팅방 메시지 재동기화 및 읽음 갱신
  useEffect(() => {
    if (!chatDrawerOpen || !instId) return;
    const syncDrawerOnResume = async () => {
      const rId = activeRoomIdRef.current;
      if (!rId) {
        loadRooms();
        return;
      }
      if (isHqAppActivelyVisible()) {
        await supabase
          .from("internal_chat_member")
          .update({ last_read_at: new Date().toISOString(), is_active: true })
          .eq("room_id", rId)
          .eq("instructor_id", instId);
      }
      const [latestMsgs, memRes] = await Promise.all([
        fetchLatestRoomMessages<any>(rId, 500),
        supabase
          .from("internal_chat_member")
          .select(
            "instructor_id, last_read_at, instructor(name, position, chat_position, profile_image_url)"
          )
          .eq("room_id", rId),
      ]);
      if (String(activeRoomIdRef.current) === String(rId)) {
        setMessages((prev) =>
          mergeChatMessagesChronologically(prev, latestMsgs)
        );
        if (memRes.data) setRoomMembers(memRes.data);
      }
      refreshChatUnread();
      loadRooms();
    };
    const onVisible = () => {
      if (isHqAppActivelyVisible()) void syncDrawerOnResume();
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
        fetchLatestRoomMessages<any>(roomId, 500),
        supabase
          .from("internal_chat_member")
          .select(
            "instructor_id, last_read_at, instructor(name, position, chat_position, profile_image_url)"
          )
          .eq("room_id", roomId),
      ]);
      setMessages((prev) => mergeChatMessagesChronologically(prev, latestMsgs));
      setRoomMembers(memRes.data || []);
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

    const roomName = prompt(
      "새 그룹 채팅방 이름을 입력하세요.",
      "새 그룹 채팅방"
    );
    if (!roomName) return;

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
            preview: getChatMessagePreview(encodedContent, 80),
          },
        }).catch(() => {});
        loadRooms();
      }
    } catch (e: any) {
      alert("메시지 전송 오류: " + e.message);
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

  const leaveRoom = async (roomId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    if (!confirm("이 대화방을 목록에서 나가기 하시겠습니까?")) return;
    try {
      await supabase
        .from("internal_chat_member")
        .update({ is_active: false })
        .eq("room_id", roomId)
        .eq("instructor_id", instId);
      if (activeRoomId === roomId) {
        setActiveRoomId(null);
      }
      loadRooms();
    } catch {
      alert("대화방 나가기 중 오류가 발생했습니다.");
    }
  };

  if (!chatDrawerOpen) return null;

  const currentRoomObj = rooms.find((r) => r.room_id === activeRoomId);

  return (
    <aside className="print:hidden fixed top-16 right-0 bottom-0 w-full sm:w-[396px] bg-white border-l border-slate-200 shadow-2xl z-40 flex flex-col overflow-hidden">
      {/* 상단 드로어 헤더 */}
      <div className="px-4 py-3 bg-slate-900 text-white flex items-center justify-between gap-2 shrink-0">
        {activeRoomId ? (
          <div className="flex items-center gap-2.5 min-w-0">
            <button
              type="button"
              onClick={() => {
                setActiveRoomId(null);
                setTab("list");
                loadRooms();
              }}
              className="w-7 h-7 rounded-lg bg-white/10 hover:bg-white/20 flex items-center justify-center text-xs font-extrabold shrink-0"
              title="대화방 목록으로"
            >
              ←
            </button>
            <div className="relative w-8 h-8 rounded-full bg-white/15 flex items-center justify-center text-xs font-bold overflow-hidden shrink-0">
              <span>💬</span>
              {currentRoomObj?.displayAvatar && (
                <img
                  src={currentRoomObj.displayAvatar}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover"
                />
              )}
            </div>
            <div className="min-w-0">
              <div className="text-xs font-extrabold truncate">
                {activeRoomName}
              </div>
              {roomMembers.length > 0 && (
                <div className="text-[10px] text-slate-300">
                  참여 {roomMembers.length}명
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

        <div className="flex items-center gap-1.5 shrink-0">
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
            className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-bold text-slate-200 hover:text-white transition-colors"
            title="메신저 전체화면으로 열기"
          >
            전체화면 ↗
          </button>
          <button
            type="button"
            onClick={closeChatDrawer}
            className="w-7 h-7 rounded-lg hover:bg-white/15 flex items-center justify-center text-sm font-bold text-slate-300 hover:text-white"
            title="채팅창 닫기 (ESC)"
          >
            ✕
          </button>
        </div>
      </div>

      {/* 본문: 대화방 진입 상태 vs 목록/조직도 */}
      {activeRoomId ? (
        <>
          {pinnedByRoom[activeRoomId] && (
            <div className="bg-amber-50/95 border-b border-amber-200 px-3.5 py-2 flex items-center justify-between gap-2 text-xs shrink-0">
              <div className="flex items-center gap-1.5 min-w-0">
                <span className="font-extrabold text-amber-800 shrink-0">
                  📌 공지
                </span>
                <span className="text-slate-700 font-semibold truncate">
                  {pinnedByRoom[activeRoomId]}
                </span>
              </div>
              <button
                type="button"
                onClick={() => handleSaveRoomPin(activeRoomId, "")}
                className="text-[11px] font-bold text-amber-700 hover:text-rose-600 shrink-0"
              >
                해제
              </button>
            </div>
          )}
          <div className="flex-1 overflow-y-auto p-3.5 bg-[#eef2f6] flex flex-col gap-2.5 custom-scroll">
            {messages.length === 0 ? (
              <div className="flex-1 flex flex-col items-center justify-center text-center text-slate-400 py-16">
                <div className="text-2xl mb-1.5">👋</div>
                <p className="text-xs font-bold">첫 메시지를 보내 대화를 시작하세요.</p>
              </div>
            ) : (
              messages.map((msg, idx) => {
                const isMe = msg.sender_id === instId;
                const prevMsg = idx > 0 ? messages[idx - 1] : null;
                const showDate =
                  !prevMsg ||
                  String(prevMsg.created_at).slice(0, 10) !==
                    String(msg.created_at).slice(0, 10);

                const unreadBy = roomMembers.filter(
                  (m) =>
                    m.instructor_id !== instId &&
                    new Date(m.last_read_at || 0) < new Date(msg.created_at)
                ).length;

                const senderRaw = roomMembers.find(
                  (m) => m.instructor_id === msg.sender_id
                )?.instructor;
                const sender = Array.isArray(senderRaw)
                  ? senderRaw[0]
                  : senderRaw;
                const avatarUrl = resolveStoragePublicUrl(
                  sender?.profile_image_url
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
                        className={`flex flex-col max-w-[78%] ${
                          isMe ? "items-end" : "items-start"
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
                          className={`flex items-end gap-1 ${
                            isMe ? "flex-row-reverse" : "flex-row"
                          }`}
                        >
                          <div
                            className={`px-3.5 py-2 rounded-2xl shadow-xs text-[13px] leading-relaxed break-words font-medium ${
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
                              <button
                                type="button"
                                onClick={() =>
                                  handleSaveRoomPin(activeRoomId, msg.content)
                                }
                                title="공지 고정"
                                className="text-[10px] text-slate-400 hover:text-amber-600"
                              >
                                📌
                              </button>
                            </div>
                            {isMe && unreadBy > 0 && (
                              <span className="text-brand leading-none mb-0.5">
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
          <div className="p-3 bg-white border-t border-slate-200 flex items-end gap-2 shrink-0">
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
            <textarea
              ref={inputRef}
              rows={2}
              value={chatInput}
              onChange={(e) => {
                setChatInput(e.target.value);
                activeChannelRef.current?.send({
                  type: "broadcast",
                  event: "typing",
                  payload: { sender_id: instId, sender_name: instName },
                });
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  sendMsg();
                }
              }}
              placeholder="메시지 입력 (Enter 전송, Shift+Enter 줄바꿈)"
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
        </>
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
            <div className="flex-1 flex flex-col min-h-0 bg-white">
              <div className="flex-1 overflow-y-auto divide-y divide-slate-100 custom-scroll">
                {loadingRooms && rooms.length === 0 ? (
                  <div className="py-16 text-center text-xs font-bold text-slate-400">
                    대화 목록을 불러오는 중입니다...
                  </div>
                ) : rooms.length === 0 ? (
                  <div className="py-16 px-6 text-center space-y-3">
                    <div className="text-3xl">💬</div>
                    <p className="text-xs font-bold text-slate-500">
                      아직 참여 중인 대화방이 없습니다.
                    </p>
                    <button
                      type="button"
                      onClick={() => setTab("new")}
                      className="px-4 py-2 rounded-xl bg-brand hover:bg-brand-hover text-white text-xs font-extrabold"
                    >
                      + 조직도에서 대화 상대 선택
                    </button>
                  </div>
                ) : (
                  rooms.map((r) => {
                    const isGroup = r.internal_chat_room?.room_type === "GROUP";
                    return (
                      <div
                        key={r.room_id}
                        onClick={() => openRoom(r.room_id, r.displayTitle)}
                        className="group px-4 py-3 hover:bg-slate-50 cursor-pointer flex items-center gap-3 transition-colors"
                      >
                        <div className="relative w-10 h-10 rounded-full bg-slate-100 border border-slate-200 flex items-center justify-center text-sm shrink-0 overflow-hidden">
                          <span>{isGroup ? "👥" : "💬"}</span>
                          {r.displayAvatar && (
                            <img
                              src={r.displayAvatar}
                              alt=""
                              className="absolute inset-0 w-full h-full object-cover"
                            />
                          )}
                        </div>

                        <div className="flex-1 min-w-0">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-extrabold text-slate-800 truncate">
                              {r.displayTitle}
                            </span>
                            <span className="text-[10px] font-semibold text-slate-400 shrink-0">
                              {formatShortTime(r.latestMsg?.created_at)}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-2">
                            <p
                              className={`text-xs truncate ${
                                r.unreadCount > 0
                                  ? "font-bold text-slate-800"
                                  : "text-slate-500"
                              }`}
                            >
                              {r.latestMsg ? getChatMessagePreview(r.latestMsg.content, 28) : "대화를 시작해보세요."}
                            </p>
                            <div className="flex items-center gap-1 shrink-0">
                              {r.unreadCount > 0 && (
                                <span className="px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
                                  {r.unreadCount}
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={(e) => leaveRoom(r.room_id, e)}
                                className="opacity-0 group-hover:opacity-100 px-1.5 py-0.5 rounded text-[10px] font-bold text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-opacity"
                                title="대화방 나가기"
                              >
                                나가기
                              </button>
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })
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
  );
}
