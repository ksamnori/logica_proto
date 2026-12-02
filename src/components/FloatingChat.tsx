// src/components/FloatingChat.tsx
"use client";

import React, { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { usePathname, useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { RealtimeChannel } from "@supabase/supabase-js";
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
import { hqFetch } from "@/lib/hq/clientApi";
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
  scrollToChatMessageElement,
  uploadChatAttachmentFile,
  useChatAutoScrollToBottom,
  useSyncActiveChatRoomForPush,
} from "@/lib/hq/chatMessageHelper";
import {
  isHqTenantName,
  isInactiveForMessengerOrg,
  isItStrategyDept,
  isItStrategyMember,
  shouldHideAcademyItStrategyInOrg,
} from "@/lib/hq/messengerOrgFilter";
import type { HqMember, HqOrgChartNode } from "@/lib/hq/types";

export interface ChatMessage {
  message_id: string;
  room_id: string;
  content: string;
  created_at: string;
  sender_type: "instructor" | "parent" | string;
  is_read: boolean;
}

export interface ParentRecord {
  phone: string;
  student?: { name: string }[] | { name: string };
}

export interface ChatRoom {
  room_id: string;
  parent_id: string;
  parent: ParentRecord | ParentRecord[];
  chat_message: ChatMessage[];
  unreadCount: number;
}

export interface InternalChatRoom {
  title: string;
  room_type: "DIRECT" | "GROUP" | string;
  created_at: string;
}

export interface InternalChatMessage {
  message_id: string;
  room_id: string;
  content: string;
  created_at: string;
  sender_id: string;
}

export interface InstructorRecord {
  instructor_id: string;
  name: string;
  position: string;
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
}

export interface StaffRoomMember {
  room_id?: string;
  instructor_id: string;
  is_active?: boolean | null;
  last_read_at: string;
  instructor?: InstructorRecord | InstructorRecord[];
}

export interface StaffRoom {
  room_id: string;
  custom_title: string | null;
  internal_chat_room: InternalChatRoom | InternalChatRoom[];
  last_read_at: string;
  displayTitle: string;
  displayAvatar?: string;
  unreadCount: number;
  latestMsg: InternalChatMessage | null;
}

export interface StudentRecord {
  student_id: string;
  name: string;
  parent_id: string;
  parent?: { phone: string } | { phone: string }[]; 
  enrollment?: { status?: string; end_date?: string | null; class?: { name: string } }[] | { status?: string; end_date?: string | null; class?: { name: string } };
}

export interface RealtimePayload {
  eventType: "INSERT" | "UPDATE" | "DELETE";
  new: Record<string, unknown>;
  old: Record<string, unknown>;
}

export interface TypingPayload {
  payload?: {
    sender_type?: string;
    sender_id?: string;
    sender_name?: string;
  };
}

const unwrap = <T,>(obj: T | T[] | undefined | null): T | undefined => {
  if (Array.isArray(obj)) return obj[0];
  return obj || undefined;
};

const ENDED_ENROLLMENT_STATUSES = ["수강종료", "종료", "퇴원", "취소"];
const isEndedEnrollment = (e: any): boolean => {
  if (!e) return true;
  if (ENDED_ENROLLMENT_STATUSES.includes(String(e.status || "").trim())) return true;
  if (e.end_date) return true;
  return false;
};


export default function FloatingChat({ instId: propInstId, onMicClick }: { instId?: string; onMicClick?: () => void }) {
  const pathname = usePathname();
  const router = useRouter();

  const [instId, setInstId] = useState<string>(propInstId || "");

  useEffect(() => {
    if (!instId) {
      const localId = localStorage.getItem("logica_instructor_id");
      if (localId) setInstId(localId);
    }
  }, [instId, propInstId]);

  const getProfileImageUrl = (path: string | null | undefined): string | undefined => {
    if (!path || path.trim() === "") return undefined;
    if (path.startsWith("http")) return path;
    const { data } = supabase.storage.from("system_images").getPublicUrl(path);
    return data.publicUrl;
  };

  const [isHQ, setIsHQ] = useState(false); 
  const [myTenantName, setMyTenantName] = useState<string>(""); 
  const [myDeptName, setMyDeptName] = useState<string>("");
  
  const [myDbTenantId, setMyDbTenantId] = useState<string | null>(null);

  const [isChatOpen, setIsChatOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<"parent" | "staff">("staff"); 

  const [activeChatView, setActiveChatView] = useState<"list" | "room" | "new">("list");
  const [chatRooms, setChatRooms] = useState<ChatRoom[]>([]);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [activeParentName, setActiveParentName] = useState("");
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [isTyping, setIsTyping] = useState(false);
  const [unreadCount, setUnreadCount] = useState(0);
  const [newChatParents, setNewChatParents] = useState<StudentRecord[]>([]);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [expandedClasses, setExpandedClasses] = useState<string[]>([]);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const [isUploading, setIsUploading] = useState(false);

  const [staffChatView, setStaffChatView] = useState<"list" | "room" | "new">("list");
  const [staffRooms, setStaffRooms] = useState<StaffRoom[]>([]);
  const [activeStaffRoomId, setActiveStaffRoomId] = useState<string | null>(null);
  const [activeStaffRoomName, setActiveStaffRoomName] = useState("");
  const [staffMessages, setStaffMessages] = useState<InternalChatMessage[]>([]);
  const [staffChatInput, setStaffChatInput] = useState("");
  const [staffUnreadCount, setStaffUnreadCount] = useState(0);
  const [allInstructors, setAllInstructors] = useState<InstructorRecord[]>([]);
  const [viewerIsItStrategy, setViewerIsItStrategy] = useState<
    boolean | undefined
  >(undefined);
  const [staffSearchKeyword, setStaffSearchKeyword] = useState("");
  const [selectedInstIds, setSelectedInstIds] = useState<string[]>([]);
  const [staffRoomMembers, setStaffRoomMembers] = useState<StaffRoomMember[]>([]);
  
  const staffFileInputRef = useRef<HTMLInputElement>(null);
  const [isStaffUploading, setIsStaffUploading] = useState(false);

  const [showMembers, setShowMembers] = useState(false);
  const [parentReplyTarget, setParentReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [staffReplyTarget, setStaffReplyTarget] = useState<ChatReplyMeta | null>(null);

  const [typingStaffName, setTypingStaffName] = useState<string | null>(null);

  const [hqMembersForTree, setHqMembersForTree] = useState<HqMember[]>([]);
  const [orgNodesForTree, setOrgNodesForTree] = useState<HqOrgChartNode[] | null>(null);
  const [isStaffDirLoading, setIsStaffDirLoading] = useState(false);

  const [canUseChat, setCanUseChat] = useState(false);

  useEffect(() => {
    const checkFeaturesAccess = async () => {
      const role = localStorage.getItem("logica_instructor_role") || "";
      const tId = localStorage.getItem("logica_tenant_id") || "";

      if (role === 'SUPER_ADMIN') {
        setCanUseChat(true);
        return;
      }

      if (role && tId) {
        const { data } = await supabase
          .from('tenant_role_permissions')
          .select('allowed_menus')
          .eq('tenant_id', tId)
          .eq('role_name', role)
          .maybeSingle();

        if (data && data.allowed_menus) {
          setCanUseChat(data.allowed_menus.includes('action_use_chat'));
        }
      }
    };
    checkFeaturesAccess();
  }, [instId]); 

  const flashIntervalRef = useRef<NodeJS.Timeout | null>(null);
  const originalTitleRef = useRef<string>("");

  useEffect(() => {
    if (typeof document !== "undefined" && !originalTitleRef.current) {
      originalTitleRef.current = document.title;
    }
  }, []);

  const startFlashing = useCallback(() => {
    if (flashIntervalRef.current) return; 
    if (!originalTitleRef.current && typeof document !== "undefined") {
      originalTitleRef.current = document.title;
    }
    let isAlt = false;
    flashIntervalRef.current = setInterval(() => {
      document.title = isAlt ? "💬 [새 메시지 도착!]" : originalTitleRef.current;
      isAlt = !isAlt;
    }, 1000);
  }, []);

  const stopFlashing = useCallback(() => {
    if (flashIntervalRef.current) {
      clearInterval(flashIntervalRef.current);
      flashIntervalRef.current = null;
      if (typeof document !== "undefined") {
        document.title = originalTitleRef.current;
      }
    }
  }, []);

  const activeRoomIdRef = useRef<string | null>(null);
  useEffect(() => { activeRoomIdRef.current = activeRoomId; }, [activeRoomId]);

  const activeStaffRoomIdRef = useRef<string | null>(null);
  useEffect(() => { activeStaffRoomIdRef.current = activeStaffRoomId; }, [activeStaffRoomId]);

  const activeTabRef = useRef<"parent" | "staff">(activeTab);
  useEffect(() => { activeTabRef.current = activeTab; }, [activeTab]);

  const isChatOpenRef = useRef<boolean>(isChatOpen);
  useEffect(() => { isChatOpenRef.current = isChatOpen; }, [isChatOpen]);

  const activeChannelRef = useRef<RealtimeChannel | null>(null);
  const activeStaffChannelRef = useRef<RealtimeChannel | null>(null); 
  const globalChannelRef = useRef<RealtimeChannel | null>(null);
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const parentScrollContainerRef = useRef<HTMLDivElement>(null);
  const staffScrollContainerRef = useRef<HTMLDivElement>(null);
  const typingTimerRef = useRef<NodeJS.Timeout | null>(null);
  const staffTypingTimerRef = useRef<NodeJS.Timeout | null>(null); 

  // 팀 허브 / 공지 히스토리 / 중요 표시 / 방 고정·순서 상태 (본부 메신저와 실시간 공유)
  const [pinsByRoom, setPinsByRoom] = useState<Record<string, string>>({});
  const [teamHubIds, setTeamHubIds] = useState<string[]>([]);
  const [noticeHistoryByRoom, setNoticeHistoryByRoom] = useState<
    Record<string, HqChatNoticeHistoryItem[]>
  >({});
  const [importantByRoom, setImportantByRoom] = useState<
    Record<string, HqChatImportantItem[]>
  >({});
  const [userRoomPrefs, setUserRoomPrefs] = useState<HqChatUserRoomPrefs>(
    EMPTY_USER_ROOM_PREFS
  );
  const [hubDrawerOpen, setHubDrawerOpen] = useState(false);
  const [hubDrawerTab, setHubDrawerTab] = useState<TeamHubTabKey>("MEMBERS");
  const [noticeModalOpen, setNoticeModalOpen] = useState(false);
  const [inviteModalOpen, setInviteModalOpen] = useState(false);
  const [isParentFileDragging, setIsParentFileDragging] = useState(false);
  const [isStaffFileDragging, setIsStaffFileDragging] = useState(false);
  const parentDragDepthRef = useRef(0);
  const staffDragDepthRef = useRef(0);

  const loadMessengerMeta = useCallback(async () => {
    if (!instId || !canUseChat) return;
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: {
          pinsByRoom?: Record<string, string>;
          teamHubIds?: string[];
          noticeHistoryByRoom?: Record<string, HqChatNoticeHistoryItem[]>;
          importantByRoom?: Record<string, HqChatImportantItem[]>;
          userPrefs?: HqChatUserRoomPrefs;
        };
      }>("/api/hq/messenger");
      if (res?.data) {
        if (res.data.pinsByRoom) setPinsByRoom(res.data.pinsByRoom);
        if (Array.isArray(res.data.teamHubIds)) setTeamHubIds(res.data.teamHubIds);
        if (res.data.noticeHistoryByRoom) setNoticeHistoryByRoom(res.data.noticeHistoryByRoom);
        if (res.data.importantByRoom) setImportantByRoom(res.data.importantByRoom);
        if (res.data.userPrefs) setUserRoomPrefs(res.data.userPrefs);
      }
    } catch {
      // 비로그인·권한 없음 등은 조용히 무시
    }
  }, [instId, canUseChat]);

  useEffect(() => {
    if (instId && canUseChat) {
      void loadMessengerMeta();
    }
  }, [instId, canUseChat, loadMessengerMeta]);

  const handleSaveStaffPin = async (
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
      activeStaffChannelRef.current?.send({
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

  const handleDeleteStaffNoticeHistory = async (
    roomId: string,
    noticeId: string
  ) => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: { text?: string; history?: HqChatNoticeHistoryItem[] };
      }>("/api/hq/messenger", {
        method: "POST",
        body: { action: "DELETE_NOTICE_HISTORY", room_id: roomId, notice_id: noticeId },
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
      activeStaffChannelRef.current?.send({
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

  const handleToggleStaffImportant = async (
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
        activeStaffChannelRef.current?.send({
          type: "broadcast",
          event: "important_updated",
          payload: { room_id: roomId, list: res.data.list },
        });
      }
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "중요 설정 변경에 실패했습니다.");
    }
  };

  const handleToggleStaffPinRoom = async (roomId: string, pinned: boolean) => {
    setUserRoomPrefs((prev) => ({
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
      if (res?.data?.userPrefs) setUserRoomPrefs(res.data.userPrefs);
    } catch {
      // ignore
    }
  };

  const handleSaveStaffRoomOrder = async (
    section: "TEAM_HUB" | "PINNED" | "NORMAL",
    order: string[]
  ) => {
    setUserRoomPrefs((prev) => ({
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
      if (res?.data?.userPrefs) setUserRoomPrefs(res.data.userPrefs);
    } catch {
      // ignore
    }
  };

  const isActiveStaffTeamHub = Boolean(
    activeStaffRoomId && teamHubIds.includes(String(activeStaffRoomId))
  );
  const activeStaffPinText = activeStaffRoomId ? pinsByRoom[activeStaffRoomId] || "" : "";
  const activeStaffNoticeHistory = activeStaffRoomId
    ? noticeHistoryByRoom[activeStaffRoomId] || []
    : [];
  const activeStaffImportantItems = activeStaffRoomId
    ? importantByRoom[activeStaffRoomId] || []
    : [];
  const activeStaffImportantIdSet = useMemo(
    () => new Set(activeStaffImportantItems.map((it) => String(it.message_id))),
    [activeStaffImportantItems]
  );

  const isActiveStaffGroupRoom = useMemo(() => {
    const activeMeta = unwrap(
      staffRooms.find((r) => String(r.room_id) === String(activeStaffRoomId))
        ?.internal_chat_room
    );
    return Boolean(
      activeMeta?.room_type === "GROUP" ||
        isActiveStaffTeamHub ||
        staffRoomMembers.length > 2
    );
  }, [staffRooms, activeStaffRoomId, isActiveStaffTeamHub, staffRoomMembers.length]);

  const activeStaffRoomMembers = useMemo(
    () =>
      isActiveStaffGroupRoom
        ? staffRoomMembers.filter((m) => m.is_active !== false)
        : staffRoomMembers,
    [isActiveStaffGroupRoom, staffRoomMembers]
  );

  const activeStaffHubParticipants = useMemo<TeamHubParticipantInfo[]>(() => {
    return activeStaffRoomMembers.map((m) => {
      const instInfo = unwrap(m.instructor);
      const id = String(m.instructor_id);
      const isMe = id === String(instId);
      const pos = instInfo?.chat_position || instInfo?.position || "선생님";
      const dept = instInfo?.department || "";
      const avatar = getProfileImageUrl(instInfo?.profile_image_url) || null;
      return {
        id,
        isMe,
        name: instInfo?.name || "구성원",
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
  }, [activeStaffRoomMembers, instId]);

  const iconRef = useRef<HTMLDivElement>(null);
  const iconDrag = useRef({ 
    isDragging: false, startX: 0, startY: 0, clickX: 0, clickY: 0, 
    minX: -9999, maxX: 9999, minY: -9999, maxY: 9999,
    targetNode: null as EventTarget | null 
  });
  const iconPos = useRef({ x: 0, y: 0 });

  const handleIconDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.currentTarget.setPointerCapture(e.pointerId);
    const rect = e.currentTarget.getBoundingClientRect();
    const baseLeft = rect.left - iconPos.current.x;
    const baseTop = rect.top - iconPos.current.y;
    iconDrag.current = {
      isDragging: true, startX: e.clientX - iconPos.current.x, startY: e.clientY - iconPos.current.y,
      clickX: e.clientX, clickY: e.clientY,
      minX: -baseLeft, maxX: window.innerWidth - rect.width - baseLeft,
      minY: -baseTop, maxY: window.innerHeight - rect.height - baseTop,
      targetNode: e.target 
    };
  };
  
  const handleIconMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!iconDrag.current.isDragging || !iconRef.current) return;
    let nextX = Math.max(iconDrag.current.minX, Math.min(e.clientX - iconDrag.current.startX, iconDrag.current.maxX));
    let nextY = Math.max(iconDrag.current.minY, Math.min(e.clientY - iconDrag.current.startY, iconDrag.current.maxY));
    iconPos.current = { x: nextX, y: nextY };
    iconRef.current.style.transform = `translate(${nextX}px, ${nextY}px)`;
  };
  
  const handleIconUp = (e: React.PointerEvent<HTMLDivElement>) => {
    iconDrag.current.isDragging = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
    
    if (Math.abs(e.clientX - iconDrag.current.clickX) < 5 && Math.abs(e.clientY - iconDrag.current.clickY) < 5) {
      const target = iconDrag.current.targetNode as HTMLElement;
      if (target && target.closest('.chat-btn') && canUseChat) {
        
        // 🌟 해결: 최소화 복구 시 즉시 읽음 처리 및 기존 방 상태 유지!
        if (!isChatOpen) {
          stopFlashing();
          if (activeTab === "parent" && activeRoomIdRef.current) {
            supabase.from("chat_message").update({ is_read: true })
              .eq("room_id", activeRoomIdRef.current)
              .eq("sender_type", "parent")
              .eq("is_read", false)
              .then(() => loadChatRooms());
          } else if (activeTab === "staff" && activeStaffRoomIdRef.current) {
            supabase.from("internal_chat_member").update({ last_read_at: new Date().toISOString() })
              .eq("room_id", activeStaffRoomIdRef.current)
              .eq("instructor_id", instId)
              .then(() => loadStaffRooms());
          }
        }
        setIsChatOpen(!isChatOpen);
      } else if (target && target.closest('.mic-btn')) {
        if (onMicClick) onMicClick();
      }
    }
  };

  const panelRef = useRef<HTMLDivElement>(null);
  const panelPos = useRef({ x: 0, y: 0 });
  const panelDrag = useRef({ isDragging: false, startX: 0, startY: 0, minX: -9999, maxX: 9999, minY: -9999, maxY: 9999 });

  const handlePanelDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary) return; 
    e.currentTarget.setPointerCapture(e.pointerId);
    if (!panelRef.current) return;
    
    const rect = panelRef.current.getBoundingClientRect();
    const baseLeft = rect.left - panelPos.current.x;
    const baseTop = rect.top - panelPos.current.y;
    
    let minX = -baseLeft;
    let maxX = window.innerWidth - rect.width - baseLeft;
    let minY = -baseTop;
    let maxY = window.innerHeight - rect.height - baseTop;

    if (maxX < minX) maxX = minX;
    if (maxY < minY) maxY = minY;

    panelDrag.current = {
      isDragging: true, 
      startX: e.clientX - panelPos.current.x, 
      startY: e.clientY - panelPos.current.y,
      minX, maxX, minY, maxY
    };
  };

  const handlePanelMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panelDrag.current.isDragging || !panelRef.current || !e.isPrimary) return;
    
    let nextX = e.clientX - panelDrag.current.startX;
    let nextY = e.clientY - panelDrag.current.startY;
    
    nextX = Math.max(panelDrag.current.minX, Math.min(nextX, panelDrag.current.maxX));
    nextY = Math.max(panelDrag.current.minY, Math.min(nextY, panelDrag.current.maxY));
    
    panelPos.current = { x: nextX, y: nextY };
    panelRef.current.style.transform = `translate(${nextX}px, ${nextY}px) scale(${isChatOpen ? 1 : 0.95})`; 
  };

  const handlePanelUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!e.isPrimary) return;
    panelDrag.current.isDragging = false;
    e.currentTarget.releasePointerCapture(e.pointerId);
  };

  useSyncActiveChatRoomForPush(
    activeTab === "staff" && staffChatView === "room" ? activeStaffRoomId : null,
    isChatOpen && activeTab === "staff" && staffChatView === "room"
  );

  useChatAutoScrollToBottom(
    parentScrollContainerRef,
    activeTab === "parent" && activeChatView === "room" ? activeRoomId : null,
    chatMessages.length,
    `${isTyping}-${isChatOpen}`
  );
  useChatAutoScrollToBottom(
    staffScrollContainerRef,
    activeTab === "staff" && staffChatView === "room" ? activeStaffRoomId : null,
    staffMessages.length,
    `${typingStaffName || ""}-${isChatOpen}-${hubDrawerOpen}`
  );

  useEffect(() => {
    const handleFocus = async () => {
      stopFlashing(); 

      if (isChatOpenRef.current) {
        if (activeTabRef.current === "parent" && activeRoomIdRef.current) {
          await supabase.from("chat_message").update({ is_read: true })
            .eq("room_id", activeRoomIdRef.current)
            .eq("sender_type", "parent")
            .eq("is_read", false);
          loadChatRooms();
        } else if (activeTabRef.current === "staff" && activeStaffRoomIdRef.current) {
          await supabase.from("internal_chat_member").update({ last_read_at: new Date().toISOString() })
            .eq("room_id", activeStaffRoomIdRef.current)
            .eq("instructor_id", instId);
          loadStaffRooms();
        }
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => window.removeEventListener("focus", handleFocus);
  }, [instId, stopFlashing]);

  useEffect(() => {
    if (!instId) return;

    const checkHQStatus = async () => {
      const localTenantId = localStorage.getItem("logica_tenant_id") || "";
      const localRole = (localStorage.getItem("logica_instructor_role") || "").toUpperCase();

      const { data: meData } = await supabase.from('instructor').select('tenant_id, department, role').eq('instructor_id', instId).maybeSingle();
      const me = meData as unknown as { tenant_id: string; department: string; role?: string } | null;
      
      if (me) {
        setMyDeptName(me.department || ""); 
        const effectiveTenantId = (localTenantId && localTenantId !== "hq") ? localTenantId : (me.tenant_id || null);
        setMyDbTenantId(effectiveTenantId); 

        if (effectiveTenantId) {
          const { data: tenantData } = await supabase.from('academy_tenant').select('tenant_type, name').eq('tenant_id', effectiveTenantId).maybeSingle();
          const myTenant = tenantData as unknown as { tenant_type: string, name: string } | null;
          
          if (myTenant) {
            const isHqTenant = String(myTenant.tenant_type || "").toUpperCase() === 'HQ' || String(myTenant.name || "").includes('본사');
            const isSuper = localRole === 'SUPER_ADMIN' || String(me.role || "").toUpperCase() === 'SUPER_ADMIN';
            if (isHqTenant && !isSuper) {
              setMyTenantName(myTenant.name || "");
              setIsHQ(true);
              setActiveTab('staff'); 
            } else {
              if (!isHqTenant) setMyTenantName(myTenant.name || "");
              loadChatRooms(); 
            }
          } else {
            loadChatRooms();
          }
        } else {
          loadChatRooms(); 
        }
      }
    };

    checkHQStatus();
    loadStaffRooms(); 

    // 🌟 기존 6개 개별 구독(INSERT/UPDATE 중복 등록)을 테이블별 공유 구독 4개로 축소하고,
    // /hq 페이지와도 동일 채널을 공유하여 realtime.subscription INSERT 부하(57014)를 줄입니다.
    const unsubChatMsg = subscribePostgresChanges<ChatMessage>(
      { table: "chat_message", events: ["INSERT", "UPDATE"] },
      async (payload) => {
        const newMsg = payload.new;
        if (!newMsg) return;

        if (payload.eventType === "INSERT") {
          setIsTyping(false);
          const isRoomActive = document.hasFocus() && isChatOpenRef.current && activeTabRef.current === "parent" && String(activeRoomIdRef.current) === String(newMsg.room_id);

          if (String(activeRoomIdRef.current) === String(newMsg.room_id)) {
            setChatMessages(prev => prev.find((m: ChatMessage) => m.message_id === newMsg.message_id) ? prev : [...prev, newMsg]);
          }

          if (isRoomActive && newMsg.sender_type === "parent") {
            await supabase.from("chat_message").update({ is_read: true }).eq("message_id", newMsg.message_id);
          } else if (newMsg.sender_type === "parent") {
            startFlashing();
          }

          loadChatRooms();
        } else if (payload.eventType === "UPDATE") {
          if (String(activeRoomIdRef.current) === String(newMsg.room_id)) {
            setChatMessages(prev => prev.map((m: ChatMessage) => m.message_id === newMsg.message_id ? { ...m, is_read: newMsg.is_read } : m));
          }
          loadChatRooms();
        }
      }
    );

    const unsubChatRoom = subscribePostgresChanges(
      { table: "chat_room", events: ["INSERT"] },
      () => loadChatRooms()
    );

    const unsubStaffMsg = subscribePostgresChanges<InternalChatMessage>(
      { table: "internal_chat_message", events: ["INSERT", "DELETE"] },
      async (payload) => {
        if (payload.eventType === "DELETE") {
          const deletedId = String((payload.old as any)?.message_id || "");
          if (deletedId) {
            setStaffMessages((prev) =>
              prev.filter((m: InternalChatMessage) => String(m.message_id) !== deletedId)
            );
            setStaffReplyTarget((prev) =>
              prev && String(prev.id) === deletedId ? null : prev
            );
          }
          loadStaffRooms();
          return;
        }

        const newMsg = payload.new;
        if (!newMsg) return;

        setTypingStaffName(null);
        const isRoomActive = isChatRoomVisibleOnScreen() && isChatOpenRef.current && activeTabRef.current === "staff" && String(activeStaffRoomIdRef.current) === String(newMsg.room_id);

        if (String(activeStaffRoomIdRef.current) === String(newMsg.room_id)) {
          setStaffMessages(prev => prev.find((m: InternalChatMessage) => m.message_id === newMsg.message_id) ? prev : [...prev, newMsg]);
        }

        if (isRoomActive && newMsg.sender_id !== instId) {
          const readIso = computeSafeReadIso([newMsg.created_at]);
          setStaffRoomMembers((prev) =>
            prev.map((m: StaffRoomMember) =>
              String(m.instructor_id) === String(instId)
                ? { ...m, last_read_at: readIso, is_active: true }
                : m
            )
          );
          activeStaffChannelRef.current?.send({
            type: "broadcast",
            event: "room_read",
            payload: {
              room_id: newMsg.room_id,
              instructor_id: instId,
              last_read_at: readIso,
            },
          });
          await supabase.from("internal_chat_member").update({ last_read_at: readIso }).eq("room_id", newMsg.room_id).eq("instructor_id", instId);
        } else if (newMsg.sender_id !== instId && !isSystemChatMessage(newMsg.content)) {
          startFlashing();
        }

        await reactivateDirectRoomIfNeeded(
          String(newMsg.room_id),
          instId,
          newMsg.content
        );
        loadStaffRooms();
      }
    );

    const unsubStaffMember = subscribePostgresChanges<StaffRoomMember>(
      { table: "internal_chat_member", events: ["INSERT", "UPDATE", "DELETE"] },
      (payload) => {
        if (payload.eventType === "UPDATE" && payload.new) {
          const updatedMember = payload.new;
          if (String(activeStaffRoomIdRef.current) === String(updatedMember.room_id)) {
            setStaffRoomMembers(prev => prev.map((m: StaffRoomMember) => String(m.instructor_id) === String(updatedMember.instructor_id) ? { ...m, last_read_at: updatedMember.last_read_at, ...(typeof updatedMember.is_active === "boolean" ? { is_active: updatedMember.is_active } : {}) } : m));
          }
        } else if (
          (payload.eventType === "INSERT" || payload.eventType === "DELETE") &&
          activeStaffRoomIdRef.current
        ) {
          const curId = activeStaffRoomIdRef.current;
          void supabase
            .from("internal_chat_member")
            .select("instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, profile_image_url)")
            .eq("room_id", curId)
            .then(({ data }) => {
              if (data && String(activeStaffRoomIdRef.current) === String(curId)) {
                setStaffRoomMembers(data as unknown as StaffRoomMember[]);
              }
            });
        }
        loadStaffRooms();
      }
    );

    return () => {
      unsubChatMsg();
      unsubChatRoom();
      unsubStaffMsg();
      unsubStaffMember();
      if (globalChannelRef.current) supabase.removeChannel(globalChannelRef.current);
      if (activeChannelRef.current) supabase.removeChannel(activeChannelRef.current);
      if (activeStaffChannelRef.current) supabase.removeChannel(activeStaffChannelRef.current);
    };
  }, [instId, startFlashing]);

  const loadChatRooms = async () => {
    if (isHQ) return; 

    const { data } = await supabase.from("chat_room")
      .select("room_id, parent_id, parent(phone, student(name)), chat_message(message_id, content, created_at, sender_type, is_read)")
      .eq("instructor_id", instId);

    const rawData = (data as unknown as ChatRoom[]) || [];
    let totalUnread = 0;
    const rooms: ChatRoom[] = rawData.map((r) => {
      const msgs = r.chat_message || [];
      const isRoomActive = isChatOpenRef.current && activeTabRef.current === "parent" && r.room_id === activeRoomIdRef.current;
      const unread = msgs.filter((m: ChatMessage) => m.sender_type === "parent" && !m.is_read && !isRoomActive).length;
      if (!isRoomActive) totalUnread += unread;
      const sortedMsgs = msgs.sort((a: ChatMessage, b: ChatMessage) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
      
      const parentData = unwrap(r.parent) as ParentRecord;
      return { ...r, parent: parentData, chat_message: sortedMsgs, unreadCount: isRoomActive ? 0 : unread };
    });

    rooms.sort((a: ChatRoom, b: ChatRoom) => {
      const aTime = a.chat_message.length > 0 ? new Date(a.chat_message[0].created_at).getTime() : 0;
      const bTime = b.chat_message.length > 0 ? new Date(b.chat_message[0].created_at).getTime() : 0;
      return bTime - aTime;
    });

    setChatRooms(rooms);
    setUnreadCount(totalUnread);
  };

  const loadStaffRooms = async () => {
    try {
      const { data } = await supabase.from('internal_chat_member')
        .select('room_id, custom_title, internal_chat_room(title, room_type, created_at), last_read_at')
        .eq('instructor_id', instId)
        .or('is_active.eq.true,is_active.is.null'); 
      
      const rawMembers = (data as unknown as StaffRoom[]) || [];
      let totalUnread = 0;
      
      const roomsWithData: StaffRoom[] = await Promise.all(rawMembers.map(async (r) => {
        const { data: msgsData } = await supabase.from('internal_chat_message')
          .select('message_id, room_id, content, created_at, sender_id')
          .eq('room_id', r.room_id)
          .order('created_at', { ascending: false });

        const msgs = (msgsData as unknown as InternalChatMessage[]) || [];

        let displayTitle = r.custom_title || unwrap(r.internal_chat_room)?.title || '선생님 대화방';
        let displayAvatar: string | undefined = undefined;
        
        if (unwrap(r.internal_chat_room)?.room_type === 'DIRECT') {
          const { data: otherMemberData } = await supabase.from('internal_chat_member')
            .select('instructor_id')
            .eq('room_id', r.room_id)
            .neq('instructor_id', instId)
            .maybeSingle();
          
          const otherMember = otherMemberData as unknown as { instructor_id: string } | null;
          
          if (otherMember?.instructor_id) {
            const { data: instData } = await supabase.from('instructor')
              .select('instructor_id, name, position, chat_position, profile_image_url')
              .eq('instructor_id', otherMember.instructor_id)
              .maybeSingle();
            
            const instInfo = instData as unknown as InstructorRecord | null;
            
            if (instInfo) {
              if (!r.custom_title) {
                displayTitle = `${instInfo.name} ${instInfo.chat_position || instInfo.position || '선생님'}`;
              }
              const imgUrl = getProfileImageUrl(instInfo.profile_image_url);
              if (imgUrl) displayAvatar = imgUrl;
            }
          }
        }

        const isRoomActive = isChatOpenRef.current && activeTabRef.current === "staff" && r.room_id === activeStaffRoomIdRef.current;
        const unread = msgs.filter((m: InternalChatMessage) => m.sender_id !== instId && !isSystemChatMessage(m.content) && new Date(m.created_at) > new Date(r.last_read_at || '1970-01-01T00:00:00Z')).length;
        if (!isRoomActive) totalUnread += unread;

        return { 
          ...r, 
          displayTitle, 
          displayAvatar, 
          unreadCount: isRoomActive ? 0 : unread, 
          latestMsg: msgs && msgs.length > 0 ? msgs[0] : null 
        };
      }));

      roomsWithData.sort((a: StaffRoom, b: StaffRoom) => {
        const chatRoomA = unwrap(a.internal_chat_room);
        const chatRoomB = unwrap(b.internal_chat_room);
        const aTime = a.latestMsg ? new Date(a.latestMsg.created_at).getTime() : new Date(chatRoomA?.created_at || 0).getTime();
        const bTime = b.latestMsg ? new Date(b.latestMsg.created_at).getTime() : new Date(chatRoomB?.created_at || 0).getTime();
        return bTime - aTime;
      });

      setStaffRooms(roomsWithData);
      setStaffUnreadCount(totalUnread);
    } catch(e) {}
  };

  const showNewChatView = async () => {
    setActiveChatView("new"); setSearchKeyword(""); setExpandedClasses([]);
    const { data } = await supabase.from("student").select("student_id, name, parent_id, parent(phone), enrollment(status, end_date, class(name))").not("parent_id", "is", null).eq("status", "재원");
    
    setNewChatParents((data as unknown as StudentRecord[]) || []);
  };

  const handleCreateOrOpenRoom = async (parentId: string, studentName: string) => {
    try {
      const { data: existing } = await supabase.from("chat_room").select("room_id").eq("instructor_id", instId).eq("parent_id", parentId).maybeSingle();
      let roomId = existing?.room_id;
      if (!roomId) {
        const { data: newRoom } = await supabase.from("chat_room").insert({ instructor_id: instId, parent_id: parentId }).select().single();
        roomId = newRoom?.room_id;
        const myName = localStorage.getItem("logica_instructor_name") || "선생님";
        await supabase.from("chat_message").insert({ room_id: roomId, sender_type: "instructor", content: `안녕하세요, ${studentName} 학생 학부모님. 담당 강사 ${myName} 선생님입니다. 궁금하신 점이 있으시면 언제든 편하게 메시지 남겨주세요.`, is_read: false });
      }
      openChatRoom(roomId, `${studentName} 학부모님`);
    } catch (e) { alert("방 개설 중 오류가 발생했습니다."); }
  };

  const openChatRoom = async (roomId: string, parentName: string) => {
    setActiveRoomId(roomId); setActiveParentName(parentName); setActiveChatView("room"); setChatMessages([]);
    
    setUnreadCount(prev => Math.max(0, prev - (chatRooms.find((r: ChatRoom) => r.room_id === roomId)?.unreadCount || 0)));
    setChatRooms(prev => prev.map((r: ChatRoom) => r.room_id === roomId ? { ...r, unreadCount: 0 } : r));

    if (activeChannelRef.current) supabase.removeChannel(activeChannelRef.current);
    const roomChannelName = `room_${roomId}`;
    activeChannelRef.current = supabase.channel(roomChannelName, { config: { broadcast: { self: false } } })
      .on("broadcast", { event: "typing" }, (payload: unknown) => {
        const p = payload as TypingPayload;
        if (p.payload?.sender_type === "parent") { 
          setIsTyping(true); 
          if (typingTimerRef.current) clearTimeout(typingTimerRef.current); 
          typingTimerRef.current = setTimeout(() => setIsTyping(false), 3000); 
        }
      }).subscribe();
    
    await supabase.from("chat_message").update({ is_read: true }).eq("room_id", roomId).eq("sender_type", "parent").eq("is_read", false);
    const { data } = await supabase.from("chat_message").select("*").eq("room_id", roomId).order("created_at", { ascending: true });
    setChatMessages((data as unknown as ChatMessage[]) || []);
    loadChatRooms();
  };

  const deleteChatRoom = async (roomId: string, e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!confirm("⚠️ 해당 학부모님과의 대화방과 대화 내역을 모두 삭제하시겠습니까?")) return;
    try {
      await supabase.from("chat_message").delete().eq("room_id", roomId);
      await supabase.from("chat_room").delete().eq("room_id", roomId);
      loadChatRooms();
    } catch (error) {
      alert("대화방 삭제 중 오류가 발생했습니다.");
    }
  };

  const uploadParentFiles = async (files: File[]) => {
    if (files.length === 0 || !activeRoomId) return;

    setIsUploading(true);
    try {
      let replyToUse = parentReplyTarget;
      for (const file of files) {
        const fileExt = file.name.split('.').pop()?.toLowerCase();
        const isImage = ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(fileExt || '');
        const fileName = `chat_${Date.now()}_${Math.random().toString(36).substring(7)}.${fileExt}`;
        const filePath = `chat_images/${instId}/${fileName}`;

        const { error: uploadError } = await supabase.storage
          .from('system_images')
          .upload(filePath, file);

        if (uploadError) throw uploadError;

        const { data } = supabase.storage.from('system_images').getPublicUrl(filePath);
        const publicUrl = data.publicUrl;

        const contentString = buildChatMessageContent({
          attachment: {
            kind: isImage ? "image" : "file",
            url: publicUrl,
            name: file.name,
            size: file.size,
          },
          reply: replyToUse,
        });
        replyToUse = null;
        setParentReplyTarget(null);

        const { data: newMsg } = await supabase.from("chat_message").insert({ 
          room_id: activeRoomId, 
          sender_type: "instructor", 
          content: contentString, 
          is_read: false 
        }).select().single();
        
        if (newMsg) setChatMessages(prev => [...prev, newMsg as unknown as ChatMessage]);
      }
    } catch (error) {
      console.error("파일 전송 실패:", error);
      alert("파일 전송에 실패했습니다.");
    } finally {
      setIsUploading(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  };

  const handleParentImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    await uploadParentFiles(files);
  };

  const sendMsg = async () => {
    const text = chatInput.trim();
    if (!text || !activeRoomId) return;
    const encoded = buildChatMessageContent({ text, reply: parentReplyTarget });
    setChatInput("");
    setParentReplyTarget(null);
    const { data: newMsg } = await supabase.from("chat_message").insert({ room_id: activeRoomId, sender_type: "instructor", content: encoded, is_read: false }).select().single();
    if (newMsg) {
      setChatMessages(prev => [...prev, newMsg as unknown as ChatMessage]);
      loadChatRooms();
    }
  };

  const isHiddenInAcademyFloatingChat = (
    inst: InstructorRecord,
    callerIsIt: boolean
  ): boolean => {
    if (!inst) return false;
    const tName = (unwrap(inst.academy_tenant)?.name || "").trim();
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

    // IT전략팀 본인이 접속한 경우 모든(본부·학원) IT전략팀 동료 계정을 볼 수 있도록 허용
    if (callerIsIt && targetIsIt) {
      return false;
    }

    if (inst.is_dev_super_admin) {
      return true;
    }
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
  };

  const showNewStaffChatView = async () => {
    setStaffChatView("new");
    setStaffSearchKeyword("");
    setSelectedInstIds([]);
    setIsStaffDirLoading(true);
    try {
      const localTenantId = (localStorage.getItem("logica_tenant_id") || "").trim();
      const {
        data: { session },
      } = await supabase.auth.getSession();

      const res = await fetch("/api/chat/org-directory", {
        cache: "no-store",
        headers: session?.access_token
          ? { Authorization: `Bearer ${session.access_token}` }
          : undefined,
      });

      if (res.ok) {
        const json = await res.json();
        if (json?.success && json.data) {
          const tenantsList: {
            tenant_id: string;
            name: string;
            is_hq: boolean;
          }[] = json.data.tenants || [];
          const rawInstructors: InstructorRecord[] = json.data.instructors || [];
          const rawHqMembers: HqMember[] = json.data.hqMembers || [];
          const rawOrgNodes: HqOrgChartNode[] | null =
            json.data.orgNodes || null;

          const rawMe = rawInstructors.find(
            (i) => String(i.instructor_id) === String(instId)
          );
          const callerIsIt =
            typeof json.data.callerIsItStrategy === "boolean"
              ? json.data.callerIsItStrategy
              : Boolean(
                  rawMe?.is_it_strategy || isItStrategyDept(rawMe?.department)
                );

          // 학원 플로팅 챗에서는 비활성(휴직·퇴직·유령) 및 권한 외 학원 IT전략팀·개발자 수퍼어드민 미노출
          const visibleInstructors = rawInstructors.filter(
            (inst) => !isHiddenInAcademyFloatingChat(inst, callerIsIt)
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

          // 현재 학원 지점명 판별 (내 학원은 자동 펼침, 타 지점·본사는 접힘)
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
            const firstAcademyTenant =
              tenantsList.find((t) => !t.is_hq && t.name.includes("대치")) ||
              tenantsList.find((t) => !t.is_hq);
            resolvedAcademyTenant =
              firstAcademyTenant?.name?.trim() || "대치 본원";
          }

          setMyTenantName(resolvedAcademyTenant);
          if (rawMe?.department) {
            setMyDeptName(rawMe.department.trim());
          }
          setViewerIsItStrategy(callerIsIt);
          setHqMembersForTree(visibleHqMembers);
          setOrgNodesForTree(rawOrgNodes);
          setAllInstructors(visibleInstructors);
          return;
        }
      }

      // 폴백: 네트워크/세션 예외 시 클라이언트 직접 조회
      const safeTenantMap: Record<string, string> = {
        "1ff4299c-d72b-4d99-97b0-45fee08e3b73": "대치 본원",
        "d59395b0-8c9c-4dd3-9e25-ff569da98abc": "본사",
        "e24e540f-ebdd-40eb-b20b-696c113def6d": "서초 가맹점",
      };

      try {
        const { data: tenantData } = await supabase
          .from("academy_tenant")
          .select("*");
        if (tenantData) {
          tenantData.forEach((t: { tenant_id: string; name: string }) => {
            safeTenantMap[String(t.tenant_id)] = t.name;
          });
        }
      } catch {}

      const { data: instData } = await supabase
        .from("instructor")
        .select("*")
        .eq("status", "재직")
        .order("name");

      const rawInsts = (instData as unknown as InstructorRecord[]) || [];
      if (rawInsts.length > 0) {
        const enrichedData: InstructorRecord[] = rawInsts.map(
          (inst: InstructorRecord) => {
            const tName =
              safeTenantMap[String(inst.tenant_id)] || "소속 미지정";
            return {
              ...inst,
              academy_tenant: { name: tName },
              is_hq_tenant: isHqTenantName(tName),
              is_it_strategy: isItStrategyDept(inst.department),
            };
          }
        );

        const me = enrichedData.find(
          (i: InstructorRecord) => String(i.instructor_id) === String(instId)
        );
        const fallbackCallerIsIt = Boolean(
          me?.is_it_strategy || isItStrategyDept(me?.department)
        );
        const localTName = localTenantId ? safeTenantMap[localTenantId] : "";
        const meTName = unwrap(me?.academy_tenant)?.name?.trim() || "";
        const fallbackAcademyName =
          localTName && !isHqTenantName(localTName)
            ? localTName
            : meTName && !isHqTenantName(meTName)
              ? meTName
              : "대치 본원";

        setMyTenantName(fallbackAcademyName);
        if (me?.department) setMyDeptName(me.department.trim());
        setViewerIsItStrategy(fallbackCallerIsIt);
        setAllInstructors(
          enrichedData.filter(
            (inst) => !isHiddenInAcademyFloatingChat(inst, fallbackCallerIsIt)
          )
        );
      }
    } catch (e) {
      console.error(e);
    } finally {
      setIsStaffDirLoading(false);
    }
  };

  const toggleInstSelection = (id: string) => {
    setSelectedInstIds(prev => prev.includes(id) ? prev.filter(i => i !== id) : [...prev, id]);
  };

  const handleCreateOrOpenStaffRoom = async (targetInstId: string, targetName: string, targetPos?: string) => {
    try {
      if (targetInstId === instId) {
        const { data: myRoomsData } = await supabase.from('internal_chat_member').select('room_id').eq('instructor_id', instId);
        const myRooms = (myRoomsData as unknown as { room_id: string }[]) || [];
        const myRoomIds = myRooms.map(r => r.room_id);
        if (myRoomIds.length > 0) {
           const { data: selfRoomData } = await supabase.from('internal_chat_room')
              .select('room_id')
              .in('room_id', myRoomIds)
              .ilike('title', '%(나)%')
              .limit(1).maybeSingle();
           
           const selfRoom = selfRoomData as unknown as { room_id: string } | null;
           if (selfRoom) {
               openStaffChatRoom(selfRoom.room_id, `${targetName} (나)`);
               return;
           }
        }
        
        const titleWithPos = `${targetName} (나)`;
        const roomPayload: any = { room_type: 'DIRECT', title: titleWithPos };
        if (myDbTenantId) roomPayload.tenant_id = myDbTenantId;

        let { data: newRoomData, error: roomError } = await supabase.from('internal_chat_room').insert(roomPayload).select().single();
        
        if (roomError && roomError.message.includes('security')) {
           const fallbackRes = await supabase.from('internal_chat_room').insert({ room_type: 'DIRECT', title: titleWithPos }).select().single();
           newRoomData = fallbackRes.data;
           roomError = fallbackRes.error;
        }

        if (roomError) throw roomError;
        
        const newRoom = newRoomData as unknown as { room_id: string };
        if (newRoom) {
          await supabase.from('internal_chat_member').insert([{ room_id: newRoom.room_id, instructor_id: instId }]);
          openStaffChatRoom(newRoom.room_id, titleWithPos);
        }
        return;
      }

      const { data: targetRoomsData, error: targetError } = await supabase.from('internal_chat_member').select('room_id').eq('instructor_id', targetInstId);
      if (targetError) throw targetError;

      const targetRooms = (targetRoomsData as unknown as { room_id: string }[]) || [];
      const targetRoomIds = targetRooms.map(r => r.room_id);
      let roomId = null;
      if (targetRoomIds.length > 0) {
        const { data: commonMembersData } = await supabase.from('internal_chat_member').select('room_id, internal_chat_room!inner(room_type)').eq('instructor_id', instId).in('room_id', targetRoomIds).eq('internal_chat_room.room_type', 'DIRECT');
        const commonMembers = (commonMembersData as unknown as { room_id: string }[]) || [];
        if (commonMembers.length > 0) roomId = commonMembers[0].room_id;
      }

      if (!roomId) {
        const titleWithPos = `${targetName} ${targetPos || '선생님'}`;
        const roomPayload2: any = { room_type: 'DIRECT', title: titleWithPos };
        if (myDbTenantId) roomPayload2.tenant_id = myDbTenantId;

        let { data: newRoomData, error: roomError } = await supabase.from('internal_chat_room').insert(roomPayload2).select().single();
        
        if (roomError && roomError.message.includes('security')) {
           const fallbackRes = await supabase.from('internal_chat_room').insert({ room_type: 'DIRECT', title: titleWithPos }).select().single();
           newRoomData = fallbackRes.data;
           roomError = fallbackRes.error;
        }

        if (roomError) throw roomError;
        
        const newRoom = newRoomData as unknown as { room_id: string };
        if (newRoom) {
          roomId = newRoom.room_id;
          await supabase.from('internal_chat_member').insert([{ room_id: roomId, instructor_id: instId }, { room_id: roomId, instructor_id: targetInstId }]);
        }
      }
      if (roomId) openStaffChatRoom(roomId, `${targetName} ${targetPos || '선생님'}`);
    } catch (e: any) { alert("방 생성 에러: " + e.message); }
  };

  const handleStartGroupChat = async () => {
    if (selectedInstIds.length === 0) return;
    
    if (selectedInstIds.length === 1) {
      const target = allInstructors.find((i: InstructorRecord) => i.instructor_id === selectedInstIds[0]);
      if (target) {
        const hm = hqMembersForTree.find((m) => String(m.instructor_id) === String(target.instructor_id));
        const resolvedPos = hm?.job_title || target.chat_position || target.position;
        await handleCreateOrOpenStaffRoom(target.instructor_id, target.name, resolvedPos);
      }
      return;
    }
    const existingTitles = collectExistingRoomTitles(staffRooms);
    const defaultTitle = resolveUniqueGroupRoomTitle("새 그룹 대화방", existingTitles);
    const inputName = prompt("새 그룹 대화방 이름을 입력하세요.", defaultTitle);
    if (!inputName || !inputName.trim()) return;
    const roomName = resolveUniqueGroupRoomTitle(inputName, existingTitles);

    try {
      const roomPayload: any = { room_type: 'GROUP', title: roomName };
      if (myDbTenantId) roomPayload.tenant_id = myDbTenantId;

      let { data: newRoomData, error: roomError } = await supabase.from('internal_chat_room').insert(roomPayload).select().single();
      
      if (roomError && roomError.message.includes('security')) {
           const fallbackRes = await supabase.from('internal_chat_room').insert({ room_type: 'GROUP', title: roomName }).select().single();
           newRoomData = fallbackRes.data;
           roomError = fallbackRes.error;
      }

      if (roomError) throw roomError;

      const newRoom = newRoomData as unknown as { room_id: string };
      const membersToInsert: { room_id: string; instructor_id: string; }[] = selectedInstIds.map((id: string) => ({ room_id: newRoom.room_id, instructor_id: id }));
      if (!selectedInstIds.includes(instId)) membersToInsert.push({ room_id: newRoom.room_id, instructor_id: instId }); 
      
      await supabase.from('internal_chat_member').insert(membersToInsert);
      openStaffChatRoom(newRoom.room_id, roomName);
    } catch (e: any) { alert("그룹방 생성 에러: " + e.message); }
  };

  const openStaffChatRoom = async (roomId: string, roomName: string) => {
    setActiveStaffRoomId(roomId); setActiveStaffRoomName(roomName); setStaffChatView("room"); setStaffMessages([]);
    setShowMembers(false);
    setHubDrawerOpen(false);
    setNoticeModalOpen(false);
    void loadMessengerMeta();
    
    setStaffUnreadCount(prev => Math.max(0, prev - (staffRooms.find((r: StaffRoom) => r.room_id === roomId)?.unreadCount || 0)));
    setStaffRooms(prev => prev.map((r: StaffRoom) => r.room_id === roomId ? { ...r, unreadCount: 0 } : r));

    if (activeStaffChannelRef.current) supabase.removeChannel(activeStaffChannelRef.current);
    const staffRoomChannelName = `staff_room_${roomId}`;
    supabase.getChannels().forEach((ch: RealtimeChannel) => { if (ch.topic.includes(staffRoomChannelName)) supabase.removeChannel(ch); });

    activeStaffChannelRef.current = supabase.channel(staffRoomChannelName, { config: { broadcast: { self: false } } })
      .on("broadcast", { event: "typing" }, (payload: unknown) => {
        const p = payload as TypingPayload;
        if (p.payload?.sender_id !== instId) { 
          setTypingStaffName(p.payload?.sender_name || "알 수 없는"); 
          if (staffTypingTimerRef.current) clearTimeout(staffTypingTimerRef.current); 
          staffTypingTimerRef.current = setTimeout(() => setTypingStaffName(null), 3000); 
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
          setNoticeHistoryByRoom((prev) => ({ ...prev, [rId]: payload.history }));
        }
      })
      .on("broadcast", { event: "team_hub_updated" }, ({ payload }: { payload: any }) => {
        if (Array.isArray(payload?.teamHubIds)) {
          setTeamHubIds(payload.teamHubIds.map(String));
        } else {
          void loadMessengerMeta();
        }
      })
      .on("broadcast", { event: "important_updated" }, ({ payload }: { payload: any }) => {
        if (payload?.room_id && Array.isArray(payload?.list)) {
          setImportantByRoom((prev) => ({
            ...prev,
            [String(payload.room_id)]: payload.list,
          }));
        }
      })
      .on("broadcast", { event: "message_deleted" }, ({ payload }: { payload: any }) => {
        if (!payload?.message_id) return;
        const delId = String(payload.message_id);
        setStaffMessages((prev) =>
          prev.filter((m: InternalChatMessage) => String(m.message_id) !== delId)
        );
        setStaffReplyTarget((prev) =>
          prev && String(prev.id) === delId ? null : prev
        );
        if (payload.room_id && Array.isArray(payload.importantList)) {
          setImportantByRoom((prev) => ({
            ...prev,
            [String(payload.room_id)]: payload.importantList,
          }));
        }
        loadStaffRooms();
      })
      .on("broadcast", { event: "room_read" }, ({ payload }: { payload: any }) => {
        if (
          payload?.room_id &&
          payload?.instructor_id &&
          payload?.last_read_at &&
          String(payload.room_id) === String(activeStaffRoomIdRef.current)
        ) {
          setStaffRoomMembers((prev) =>
            prev.map((m: StaffRoomMember) =>
              String(m.instructor_id) === String(payload.instructor_id)
                ? { ...m, last_read_at: payload.last_read_at }
                : m
            )
          );
        }
      })
      .on("broadcast", { event: "member_left" }, ({ payload }: { payload: any }) => {
        if (
          payload?.room_id &&
          payload?.instructor_id &&
          String(payload.room_id) === String(activeStaffRoomIdRef.current)
        ) {
          setStaffRoomMembers((prev) =>
            prev.map((m: StaffRoomMember) =>
              String(m.instructor_id) === String(payload.instructor_id)
                ? { ...m, is_active: false }
                : m
            )
          );
          if (payload.leave_message) {
            setStaffMessages((prev) =>
              prev.find(
                (x: InternalChatMessage) =>
                  String(x.message_id) ===
                  String(payload.leave_message.message_id)
              )
                ? prev
                : [...prev, payload.leave_message as InternalChatMessage]
            );
          }
          loadStaffRooms();
        }
      })
      .subscribe();

    try {
      const [msgRes, memRes] = await Promise.all([
        supabase.from("internal_chat_message").select("message_id, room_id, content, created_at, sender_id").eq("room_id", roomId).order("created_at", { ascending: true }),
        supabase.from("internal_chat_member").select("instructor_id, is_active, last_read_at, instructor(instructor_id, name, position, chat_position, profile_image_url)").eq("room_id", roomId)
      ]);
      const loadedMsgs = (msgRes.data as unknown as InternalChatMessage[]) || [];
      const readIso = computeSafeReadIso(loadedMsgs.map((m) => m.created_at));
      await supabase.from("internal_chat_member").update({ last_read_at: readIso, is_active: true }).eq("room_id", roomId).eq("instructor_id", instId);
      const initialMembers = ((memRes.data as unknown as StaffRoomMember[]) || []).map((m) =>
        String(m.instructor_id) === String(instId)
          ? { ...m, last_read_at: readIso, is_active: true }
          : m
      );
      setStaffMessages(loadedMsgs);
      setStaffRoomMembers(initialMembers);
      activeStaffChannelRef.current?.send({
        type: "broadcast",
        event: "room_read",
        payload: { room_id: roomId, instructor_id: instId, last_read_at: readIso },
      });
      loadStaffRooms(); 
    } catch (e) {}
  };

  const handleRenameStaffRoom = async () => {
    if (!activeStaffRoomId) return;
    const currentName = activeStaffRoomName;
    const newName = prompt("이 대화방의 이름을 나에게만 보이도록 변경합니다.\n(빈칸으로 저장하면 원래 이름으로 복구됩니다.)", currentName);
    
    if (newName === null || newName.trim() === currentName) return; 

    try {
      const { error } = await supabase.from('internal_chat_member')
        .update({ custom_title: newName.trim() || null }) 
        .eq('room_id', activeStaffRoomId)
        .eq('instructor_id', instId);
      
      if (error) throw error;
      
      const targetRoom = staffRooms.find((r: StaffRoom) => r.room_id === activeStaffRoomId);
      const chatRoomObj = unwrap(targetRoom?.internal_chat_room) as InternalChatRoom | undefined;
      const updatedName = newName.trim() || chatRoomObj?.title || "";
      
      setActiveStaffRoomName(updatedName);
      loadStaffRooms(); 
      alert("✅ 대화방 이름이 변경되었습니다.");
    } catch (e: any) {
      alert("방 이름 변경 실패: " + e.message);
    }
  };

  const handleDeleteStaffMessage = async (roomId: string, messageId: string) => {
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
      setStaffMessages((prev) =>
        prev.filter((m: InternalChatMessage) => String(m.message_id) !== String(messageId))
      );
      setStaffReplyTarget((prev) =>
        prev && String(prev.id) === String(messageId) ? null : prev
      );
      if (Array.isArray(res?.data?.importantList)) {
        setImportantByRoom((prev) => ({
          ...prev,
          [roomId]: res.data!.importantList!,
        }));
      }
      activeStaffChannelRef.current?.send({
        type: "broadcast",
        event: "message_deleted",
        payload: {
          room_id: roomId,
          message_id: messageId,
          importantList: res?.data?.importantList,
        },
      });
      loadStaffRooms();
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "메시지 삭제 중 오류가 발생했습니다."
      );
    }
  };

  const deleteStaffChatRoom = async (roomId: string, e: React.MouseEvent<HTMLButtonElement>) => {
    e.stopPropagation();
    if (!confirm("⚠️ 이 대화방을 목록에서 삭제(나가기) 하시겠습니까?")) return;
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: {
          userPrefs?: HqChatUserRoomPrefs;
          leave_message?: InternalChatMessage | null;
        };
      }>("/api/hq/messenger", {
        method: "POST",
        body: { action: "LEAVE_ROOM", room_id: roomId },
      });
      if (res?.data?.userPrefs) setUserRoomPrefs(res.data.userPrefs);
      if (String(activeStaffRoomId) === String(roomId)) {
        await activeStaffChannelRef.current?.send({
          type: "broadcast",
          event: "member_left",
          payload: {
            room_id: roomId,
            instructor_id: instId,
            leave_message: res?.data?.leave_message || null,
          },
        });
        setActiveStaffRoomId(null);
        setStaffChatView("list");
      }
      loadStaffRooms();
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "삭제 중 오류가 발생했습니다."
      );
    }
  };

  const uploadStaffFiles = async (files: File[]) => {
    if (files.length === 0 || !activeStaffRoomId) return;

    setIsStaffUploading(true);
    try {
      let replyToUse = staffReplyTarget;
      for (const file of files) {
        const att = await uploadChatAttachmentFile(file, instId);
        const contentString = buildChatMessageContent({
          attachment: att,
          reply: replyToUse,
        });
        replyToUse = null;
        setStaffReplyTarget(null);

        const { data: newMsg, error } = await supabase.from("internal_chat_message").insert({ 
          room_id: activeStaffRoomId, 
          sender_id: instId, 
          content: contentString 
        }).select().single();
        
        if (error) throw error;
        if (newMsg) {
          setStaffMessages(prev => [...prev, newMsg as unknown as InternalChatMessage]);
          void hqFetch("/api/hq/push", {
            method: "POST",
            body: {
              action: "NOTIFY_CHAT_ROOM",
              room_id: activeStaffRoomId,
              message_id: String((newMsg as any).message_id || ""),
              preview: getChatMessagePreview(contentString, 80),
            },
          }).catch(() => {});
        }
      }
      await supabase.from("internal_chat_member").update({ last_read_at: new Date().toISOString() }).eq("room_id", activeStaffRoomId).eq("instructor_id", instId);
      loadStaffRooms(); 
    } catch (error: any) {
      console.error("파일 업로드 실패:", error);
      alert("파일 전송에 실패했습니다. " + (error.message || ""));
    } finally {
      setIsStaffUploading(false);
      if (staffFileInputRef.current) staffFileInputRef.current.value = "";
    }
  };

  const handleStaffImageUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length === 0) return;
    await uploadStaffFiles(files);
  };

  const hasDraggedFiles = (e: React.DragEvent) =>
    Array.from(e.dataTransfer?.types || []).includes("Files");

  const handleParentDragEnter = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    parentDragDepthRef.current += 1;
    setIsParentFileDragging(true);
  };
  const handleParentDragOver = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };
  const handleParentDragLeave = (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    parentDragDepthRef.current = Math.max(0, parentDragDepthRef.current - 1);
    if (parentDragDepthRef.current === 0) setIsParentFileDragging(false);
  };
  const handleParentDrop = async (e: React.DragEvent) => {
    if (!activeRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    parentDragDepthRef.current = 0;
    setIsParentFileDragging(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) await uploadParentFiles(files);
  };

  const handleStaffDragEnter = (e: React.DragEvent) => {
    if (!activeStaffRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    staffDragDepthRef.current += 1;
    setIsStaffFileDragging(true);
  };
  const handleStaffDragOver = (e: React.DragEvent) => {
    if (!activeStaffRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };
  const handleStaffDragLeave = (e: React.DragEvent) => {
    if (!activeStaffRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    staffDragDepthRef.current = Math.max(0, staffDragDepthRef.current - 1);
    if (staffDragDepthRef.current === 0) setIsStaffFileDragging(false);
  };
  const handleStaffDrop = async (e: React.DragEvent) => {
    if (!activeStaffRoomId || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    staffDragDepthRef.current = 0;
    setIsStaffFileDragging(false);
    const files = Array.from(e.dataTransfer?.files || []);
    if (files.length > 0) await uploadStaffFiles(files);
  };

  const sendStaffMsg = async () => {
    const text = staffChatInput.trim();
    if (!text || !activeStaffRoomId) return;
    const encoded = buildChatMessageContent({ text, reply: staffReplyTarget });
    setStaffChatInput("");
    setStaffReplyTarget(null);
    try {
      const { data: newMsg, error } = await supabase.from("internal_chat_message").insert({ 
        room_id: activeStaffRoomId, 
        sender_id: instId, 
        content: encoded 
      }).select().single();
      
      if (error) throw error;
      if (newMsg) {
        setStaffMessages(prev => [...prev, newMsg as unknown as InternalChatMessage]);
        await supabase.from("internal_chat_member").update({ last_read_at: new Date().toISOString() }).eq("room_id", activeStaffRoomId).eq("instructor_id", instId);
        void hqFetch("/api/hq/push", {
          method: "POST",
          body: {
            action: "NOTIFY_CHAT_ROOM",
            room_id: activeStaffRoomId,
            message_id: String((newMsg as any).message_id || ""),
            preview: getChatMessagePreview(encoded, 80),
          },
        }).catch(() => {});
        loadStaffRooms(); 
      }
    } catch (e: any) { alert("메시지 전송 에러: " + e.message); }
  };

  const filteredParents = newChatParents.filter((s: StudentRecord) => (s?.name || "").toLowerCase().includes(searchKeyword.toLowerCase()));
  const groupedParents: Record<string, StudentRecord[]> = {};
  filteredParents.forEach((s: StudentRecord) => {
    let classes: string[] = [];
    const enrollments = s.enrollment ? (Array.isArray(s.enrollment) ? s.enrollment : [s.enrollment]) : [];
    enrollments.filter((e: any) => !isEndedEnrollment(e)).forEach((e: { class?: { name: string } }) => { 
      const cName = unwrap(e.class)?.name;
      if (cName) classes.push(cName); 
    });
    if (classes.length === 0) classes.push("반 미배정");
    classes.forEach((cName: string) => {
      if (!groupedParents[cName]) groupedParents[cName] = [];
      if (!groupedParents[cName].find((x: StudentRecord) => x.student_id === s.student_id)) groupedParents[cName].push(s);
    });
  });

  if (pathname === "/messenger" || pathname?.startsWith("/messenger/")) {
    return null;
  }

  return (
    <>
      <div
        ref={iconRef} 
        onPointerDown={handleIconDown} 
        onPointerMove={handleIconMove} 
        onPointerUp={handleIconUp} 
        onPointerCancel={handleIconUp}
        style={{ touchAction: "none" }}
        className="fixed bottom-6 right-6 sm:bottom-10 sm:right-10 flex flex-col items-center gap-3 z-[9999] cursor-grab active:cursor-grabbing allow-guest-interaction"
      >
        {onMicClick && (
          <button
            className="mic-btn w-12 h-12 bg-rose-500 text-white rounded-full shadow-[0_4px_15px_rgba(243,24,71,0.5)] flex items-center justify-center hover:bg-rose-600 hover:scale-105 transition-all"
            title="AI 실시간 음성 녹음"
          >
            <svg className="w-5 h-5 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 11a7 7 0 01-7 7m0 0a7 7 0 01-7-7m7 7v4m0 0H8m4 0h4m-4-8a3 3 0 01-3-3V5a3 3 0 116 0v6a3 3 0 01-3 3z"></path></svg>
          </button>
        )}

        {canUseChat && (
          <button
            className="chat-btn w-14 h-14 bg-brand text-white rounded-full shadow-[0_8px_20px_rgba(0,40,100,0.4)] flex items-center justify-center hover:bg-blue-900 transition-colors relative"
            title="메신저 열기"
          >
            <svg className="w-7 h-7 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"></path></svg>
            {unreadCount + staffUnreadCount > 0 && !isChatOpen && <span className="absolute -top-1.5 -right-1.5 min-w-[22px] h-[22px] px-1.5 bg-rose-500 text-white text-xs font-bold rounded-full border-2 border-white flex items-center justify-center shadow-sm pointer-events-none">{unreadCount + staffUnreadCount > 99 ? '99+' : unreadCount + staffUnreadCount}</span>}
          </button>
        )}
      </div>

      {canUseChat && (
        <div 
          ref={panelRef}
          className={`fixed bottom-[90px] right-6 sm:bottom-10 sm:right-[110px] w-[360px] h-[680px] max-h-[85vh] max-w-[calc(100vw-32px)] bg-white rounded-2xl shadow-[0_15px_40px_rgba(0,0,0,0.2)] flex flex-col overflow-hidden border border-slate-200 z-[9998] transition-opacity duration-300 allow-guest-interaction ${isChatOpen ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'}`}
          style={{ transform: `scale(${isChatOpen ? 1 : 0.95})`, transformOrigin: 'bottom right' }}
        >
          <div onPointerDown={handlePanelDown} onPointerMove={handlePanelMove} onPointerUp={handlePanelUp} onPointerCancel={handlePanelUp} className="bg-brand text-white flex flex-col shrink-0 cursor-move touch-none select-none">
            <div className="px-4 py-3 flex justify-between items-center gap-2">
              <h3 className="font-lexend font-bold text-[15px] flex items-center gap-2 pointer-events-none truncate"><span>💬</span> Logica 메신저</h3>
              <div className="flex gap-1 items-center z-10 relative shrink-0">
                <button
                  type="button"
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => {
                    const targetUrl =
                      activeTab === "staff" && activeStaffRoomId
                        ? `/messenger?room=${encodeURIComponent(activeStaffRoomId)}`
                        : "/messenger";
                    setIsChatOpen(false);
                    router.push(targetUrl);
                  }}
                  title="전체 화면 메신저·팀 허브로 열기"
                  className="px-2 py-1 rounded-lg bg-white/15 hover:bg-white/25 text-white text-[11px] font-bold transition-colors whitespace-nowrap"
                >
                  ⤢ 크게 보기
                </button>
                {/* 🌟 1. 우측 상단 X 버튼: 대화방 상태(ID)를 지우지 않고 숨기기(Minimize)만 하도록 수정 */}
                <button onPointerDown={(e) => e.stopPropagation()} onClick={() => { setIsChatOpen(false); }} className="text-blue-200 hover:text-white transition-colors p-1.5 relative">
                  <svg className="w-5 h-5 pointer-events-none" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"></path></svg>
                </button>
              </div>
            </div>
            
            <div className="flex px-3">
              <button 
                onPointerDown={(e) => e.stopPropagation()} 
                onClick={() => { 
                  if (activeTab === "staff") { staffChatView === "list" ? showNewStaffChatView() : setStaffChatView("list"); } else { setActiveTab("staff"); setStaffChatView("list"); }
                  setActiveStaffRoomId(null); 
                  setHubDrawerOpen(false);
                  loadStaffRooms();
                  void loadMessengerMeta();
                }}
                className={`flex-1 py-2 text-[13px] font-bold border-b-2 transition-colors flex items-center justify-center gap-1.5 ${activeTab === "staff" || isHQ ? "border-white text-white" : "border-transparent text-blue-300 hover:text-blue-100 hover:border-blue-300"}`}
              >
                👥 사내 메신저 {staffUnreadCount > 0 && <span className="bg-rose-500 text-white text-xs px-1.5 py-0.5 rounded-full">{staffUnreadCount}</span>}
              </button>

              {!isHQ && (
                <button 
                  onPointerDown={(e) => e.stopPropagation()} 
                  onClick={() => { 
                    if (activeTab === "parent") { activeChatView === "list" ? showNewChatView() : setActiveChatView("list"); } else { setActiveTab("parent"); setActiveChatView("list"); }
                    setActiveRoomId(null); 
                    loadChatRooms(); 
                  }}
                  className={`flex-1 py-2 text-[13px] font-bold border-b-2 transition-colors flex items-center justify-center gap-1.5 ${activeTab === "parent" ? "border-white text-white" : "border-transparent text-blue-300 hover:text-blue-100 hover:border-blue-300"}`}
                >
                  👨‍👩‍👧‍👦 학부모 상담 {unreadCount > 0 && <span className="bg-rose-500 text-white text-xs px-1.5 py-0.5 rounded-full">{unreadCount}</span>}
                </button>
              )}
            </div>
          </div>

          {activeTab === "parent" && !isHQ ? (
            activeChatView === "new" ? (
              <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-slate-50 relative">
                <div className="p-3 border-b border-slate-200 bg-white flex items-center gap-2 shrink-0">
                  <button onClick={() => { setActiveChatView("list"); loadChatRooms(); }} className="p-1 text-slate-500 hover:bg-slate-100 rounded transition-colors"><svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 19l-7-7 7-7"></path></svg></button>
                  <input type="text" value={searchKeyword} onChange={e => setSearchKeyword(e.target.value)} placeholder="학생 이름 검색 (재원생)" className="flex-1 bg-slate-100 rounded px-3 py-1.5 text-sm font-bold text-slate-700 focus:outline-none focus:ring-1 focus:ring-brand" />
                </div>
                <div className="flex-1 overflow-y-auto custom-scroll p-3 space-y-2">
                  {Object.keys(groupedParents).length === 0 ? (
                    <div className="text-center py-10 text-slate-400 font-bold text-sm">검색 결과가 없습니다.</div>
                  ) : (
                    Object.keys(groupedParents).sort().map((className: string, idx: number) => {
                      const students = groupedParents[className];
                      const isExpanded = searchKeyword.length > 0 || expandedClasses.includes(className);
                      return (
                        <div key={idx} className="mb-2.5">
                          <button onClick={() => setExpandedClasses(prev => prev.includes(className) ? prev.filter(c => c !== className) : [...prev, className])} className="w-full bg-slate-100 hover:bg-slate-200 text-slate-700 px-4 py-3 rounded-xl font-bold text-[13px] flex justify-between items-center transition-colors border border-slate-200 shadow-sm">
                            <span>🏷️ {className} <span className="text-xs text-slate-500 font-normal ml-1.5">({students.length}명)</span></span>
                            <svg className={`w-4 h-4 text-slate-400 transform transition-transform duration-200 ${isExpanded ? 'rotate-180' : ''}`} fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M19 9l-7 7-7-7"></path></svg>
                          </button>
                          {isExpanded && (
                            <div className="mt-2">
                              {students.map((s: StudentRecord) => (
                                <div key={s.student_id} onClick={() => handleCreateOrOpenRoom(s.parent_id, s.name)} className="bg-white p-3 rounded-lg border border-slate-200 shadow-sm hover:border-blue-400 cursor-pointer transition-all flex items-center justify-between mb-2 last:mb-0 ml-2">
                                  <div>
                                    <div className="font-bold text-slate-700 text-sm">{s.name} 학생 학부모님</div>
                                    <div className="text-xs text-slate-400 font-bold mt-0.5">{unwrap(s.parent)?.phone || '번호없음'}</div>
                                  </div>
                                  <button className="bg-blue-50 text-blue-600 px-3 py-1.5 rounded text-xs font-bold hover:bg-blue-100 transition-colors">대화 시작</button>
                                </div>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            ) : activeChatView === "list" ? (
              <div className="flex-1 overflow-y-auto custom-scroll p-3 bg-slate-50">
                <div className="space-y-2">
                  {chatRooms.length === 0 ? (
                    <div className="text-center py-10 flex flex-col items-center gap-3">
                      <span className="text-slate-400 font-bold text-sm">개설된 상담방이 없습니다.</span>
                      <button onClick={showNewChatView} className="bg-brand hover:bg-blue-900 text-white font-bold px-4 py-2.5 rounded-lg shadow-md text-xs transition-colors">+ 새 대화방 개설하기</button>
                    </div>
                  ) : (
                    chatRooms.map((r: ChatRoom) => {
                      const parentData = unwrap(r.parent);
                      const pName = `${unwrap(parentData?.student)?.name || '알 수 없는'} 학부모님`;
                      let previewText = r.chat_message?.length > 0 ? r.chat_message[0].content : '대화 내역이 없습니다.';
                      if (previewText.startsWith("[IMAGE]")) previewText = "📷 사진을 보냈습니다.";
                      else if (previewText.startsWith("[FILE]")) previewText = "📎 첨부파일을 보냈습니다.";
                      else if (previewText.length > 18) previewText = previewText.substring(0, 18) + '...';

                      return (
                        <div key={r.room_id} onClick={() => openChatRoom(r.room_id, pName)} className="bg-white p-3 rounded-xl border border-slate-200 shadow-sm hover:border-blue-400 transition-all flex items-center justify-between cursor-pointer mb-2 group">
                          <div className="flex items-center gap-3 flex-1 min-w-0">
                            <div className="w-10 h-10 bg-blue-50 rounded-full flex justify-center items-center text-blue-500 font-bold shrink-0 relative">P{r.unreadCount > 0 && <span className="absolute top-0 right-0 w-2.5 h-2.5 bg-rose-500 rounded-full border-2 border-white"></span>}</div>
                            <div className="flex flex-col min-w-0 flex-1">
                              <span className="font-bold text-slate-700 text-sm truncate">{pName}</span>
                              <div className="flex justify-between items-center mt-0.5"><span className={`text-[11.5px] ${r.unreadCount > 0 ? 'text-slate-700 font-bold' : 'text-slate-400 font-medium'} truncate`}>{previewText}</span>{r.unreadCount > 0 && <div className="bg-rose-500 text-white text-xs font-bold px-2 py-0.5 rounded-full">{r.unreadCount > 99 ? '99+' : r.unreadCount}</div>}</div>
                            </div>
                          </div>
                          <button onClick={(e) => deleteChatRoom(r.room_id, e)} className="p-2 text-slate-300 hover:text-rose-500 opacity-0 group-hover:opacity-100 shrink-0"><svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path></svg></button>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            ) : (
              <div
                onDragEnter={handleParentDragEnter}
                onDragOver={handleParentDragOver}
                onDragLeave={handleParentDragLeave}
                onDrop={(e) => void handleParentDrop(e)}
                className="flex-1 flex flex-col min-h-0 overflow-hidden relative bg-[#b2c7d9]"
              >
                {isParentFileDragging && (
                  <div className="absolute inset-0 z-40 bg-brand/20 backdrop-blur-[2px] border-2 border-dashed border-brand m-2 rounded-xl flex items-center justify-center pointer-events-none">
                    <div className="bg-white/95 px-4 py-3 rounded-xl shadow-lg border border-blue-200 text-center">
                      <div className="text-xl mb-1">📎</div>
                      <div className="text-xs font-extrabold text-brand">여기에 파일을 놓으면 바로 전송됩니다</div>
                    </div>
                  </div>
                )}
                <div className="bg-white/90 backdrop-blur px-3 py-2 border-b border-slate-200 flex items-center gap-2 shrink-0 shadow-sm z-10 sticky top-0">
                  <button onClick={() => { setActiveChatView("list"); setActiveRoomId(null); loadChatRooms(); }} className="p-1.5 text-slate-500 hover:bg-slate-100 rounded-lg transition-colors">
                    <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 19l-7-7 7-7"></path></svg>
                  </button>
                  <div className="flex flex-col flex-1 min-w-0"><span className="font-bold text-slate-800 text-[13px] truncate">{activeParentName}</span><span className="text-xs font-bold text-emerald-600">실시간 연결됨</span></div>
                </div>
                
                <div ref={parentScrollContainerRef} className="flex-1 overflow-y-auto overflow-x-hidden custom-scroll px-3 py-3 flex flex-col gap-3 pb-2">
                  {chatMessages.length === 0 ? <div className="text-center text-slate-400 font-bold text-xs mt-10 bg-white/50 p-4 rounded-xl mx-4">대화 내역이 없습니다.</div> :
                    chatMessages.map((msg: ChatMessage) => (
                      <div key={msg.message_id} className={`flex w-full mb-1 ${msg.sender_type === "instructor" ? "justify-end" : "justify-start"}`}>
                        {msg.sender_type === "parent" && (
                          <div className="w-7 h-7 rounded-full bg-white border border-slate-300 flex justify-center items-center shrink-0 mt-0.5 text-xs mr-2">P</div>
                        )}
                        
                        <div className={`flex flex-col min-w-0 ${msg.sender_type === "instructor" ? "max-w-full items-end" : "max-w-[calc(100%-36px)] items-start"}`}>
                          {msg.sender_type === "parent" && (
                            <span className="text-xs font-bold text-slate-600 mb-1 ml-1">{activeParentName}</span>
                          )}
                          
                          <div className={`flex items-end gap-1.5 max-w-full min-w-0 ${msg.sender_type === "instructor" ? "flex-row-reverse" : "flex-row"}`}>
                            <div id={`chat-msg-${msg.message_id}`} className={`min-w-0 px-3 py-2 rounded-2xl shadow-sm font-medium text-[13px] leading-snug break-words ${msg.sender_type === "instructor" ? "bg-[#fef01b] text-slate-800 rounded-tr-sm" : "bg-white text-slate-800 rounded-tl-sm border border-slate-100"}`}>
                              <ChatBubbleBody
                                compact
                                content={String(msg.content || "")}
                                tone={msg.sender_type === "instructor" ? "yellow" : "light"}
                                onJumpToMessage={scrollToChatMessageElement}
                              />
                            </div>
                            <div className={`flex flex-col shrink-0 text-xs text-slate-500 ${msg.sender_type === "instructor" ? "items-end" : "items-start"}`}>
                              <button
                                type="button"
                                onClick={() =>
                                  setParentReplyTarget({
                                    id: String(msg.message_id),
                                    sender: msg.sender_type === "instructor" ? (localStorage.getItem("logica_instructor_name") || "선생님") : activeParentName,
                                    text: getChatMessagePreview(msg.content, 50),
                                  })
                                }
                                title="답장"
                                className="text-[10px] text-slate-400 hover:text-brand mb-0.5"
                              >
                                ↩ 답장
                              </button>
                              {msg.sender_type === 'instructor' && !msg.is_read && <span className="text-brand font-bold mb-0.5">1</span>}
                              <span>{new Date(msg.created_at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}</span>
                            </div>
                          </div>
                        </div>
                      </div>
                    ))
                  }

                  {isTyping && (
                    <div className="flex justify-start w-full mb-1">
                      <div className="w-7 h-7 rounded-full bg-white border border-slate-300 flex justify-center items-center shrink-0 mt-0.5 text-xs mr-2">P</div>
                      <div className="flex flex-col items-start max-w-[85%]">
                        <span className="text-xs font-bold text-slate-600 mb-1 ml-1">{activeParentName}</span>
                        <div className="px-3.5 py-2 rounded-2xl shadow-sm font-bold text-[13px] leading-snug break-words bg-white text-slate-400 rounded-tl-sm border border-slate-100 animate-pulse">
                          메시지를 입력 중입니다...
                        </div>
                      </div>
                    </div>
                  )}

                  <div ref={messagesEndRef} />
                </div>
                
                {parentReplyTarget && (
                  <div className="bg-slate-50 border-t px-3 py-1.5 flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 border-l-2 border-brand pl-2">
                      <div className="text-[11px] font-bold text-brand truncate">↩ {parentReplyTarget.sender}님에게 답장</div>
                      <div className="text-[11px] text-slate-500 truncate">{parentReplyTarget.text}</div>
                    </div>
                    <button type="button" onClick={() => setParentReplyTarget(null)} className="text-xs text-slate-400 hover:text-slate-700 px-1">✕</button>
                  </div>
                )}
                <div className="bg-white p-3 border-t flex items-end gap-2">
                  <input type="file" className="hidden" ref={fileInputRef} onChange={handleParentImageUpload} />
                  <button onClick={() => fileInputRef.current?.click()} disabled={isUploading} className="p-2.5 text-slate-400 hover:text-brand transition-colors rounded-xl bg-slate-50 hover:bg-blue-50 shrink-0 border border-slate-200 shadow-sm" title="사진/파일 전송">
                    {isUploading ? (
                      <div className="w-5 h-5 border-2 border-brand border-t-transparent rounded-full animate-spin"></div>
                    ) : (
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"></path></svg>
                    )}
                  </button>
                  <textarea rows={1} value={chatInput} onChange={(e) => { setChatInput(e.target.value); activeChannelRef.current?.send({ type: "broadcast", event: "typing", payload: { sender_type: "instructor" } }); }} onKeyPress={e => { if(e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendMsg(); }}} className="flex-1 bg-slate-100 rounded-xl px-4 py-2.5 text-[14px] font-medium text-slate-800 focus:outline-none focus:ring-1 focus:ring-brand resize-none max-h-[100px] custom-scroll" placeholder="메시지를 입력하세요..." />
                  <button onClick={sendMsg} className="p-2.5 bg-brand text-white rounded-xl hover:bg-blue-900 transition-colors shadow-sm shrink-0"><svg className="w-5 h-5 translate-x-[1px]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"></path></svg></button>
                </div>
              </div>
            )
          ) : (
            staffChatView === "new" ? (
              <div className="flex-1 flex flex-col min-h-0 bg-slate-50 relative">
                <div className="p-3 border-b border-slate-200 bg-white flex items-center gap-2 shrink-0">
                  <button onClick={() => { setStaffChatView("list"); loadStaffRooms(); }} className="p-1 text-slate-500 hover:bg-slate-100 rounded transition-colors"><svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 19l-7-7 7-7"></path></svg></button>
                  <input type="text" value={staffSearchKeyword} onChange={e => setStaffSearchKeyword(e.target.value)} placeholder="이름·부서·직급 검색" className="flex-1 bg-slate-100 rounded px-3 py-1.5 text-sm font-bold text-slate-700 focus:outline-none focus:ring-1 focus:ring-slate-400" />
                </div>
                <div className="flex-1 overflow-y-auto custom-scroll p-3 pb-20">
                  {isStaffDirLoading && allInstructors.length === 0 ? (
                    <div className="text-center py-10 text-slate-400 font-bold text-xs">조직도를 불러오는 중...</div>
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
                      searchKeyword={staffSearchKeyword}
                      selectedInstIds={selectedInstIds}
                      onToggleSelect={toggleInstSelection}
                      onDirectChat={(inst) =>
                        handleCreateOrOpenStaffRoom(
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
                <div className="absolute bottom-0 left-0 right-0 p-3 bg-white border-t border-slate-200 shadow-[0_-5px_15px_rgba(0,0,0,0.05)] z-20">
                  <button 
                    onClick={handleStartGroupChat}
                    disabled={selectedInstIds.length === 0}
                    className={`w-full py-3 rounded-xl font-bold text-[14px] transition-colors ${selectedInstIds.length > 0 ? 'bg-slate-700 text-white hover:bg-slate-800' : 'bg-slate-200 text-slate-400 cursor-not-allowed'}`}
                  >
                    {selectedInstIds.length > 0 ? `${selectedInstIds.length}명과 대화 시작` : '대화 상대를 선택하세요'}
                  </button>
                </div>
              </div>
            ) : staffChatView === "list" ? (
              <div className="flex-1 overflow-y-auto p-3 bg-slate-50 custom-scroll">
                <HqDraggableRoomList
                  rooms={staffRooms}
                  activeRoomId={activeStaffRoomId}
                  teamHubIds={teamHubIds}
                  userPrefs={userRoomPrefs}
                  onOpenRoom={(roomId, displayTitle) =>
                    openStaffChatRoom(roomId, displayTitle)
                  }
                  onDeleteRoom={(roomId, e) =>
                    deleteStaffChatRoom(
                      roomId,
                      e as React.MouseEvent<HTMLButtonElement>
                    )
                  }
                  onTogglePinRoom={handleToggleStaffPinRoom}
                  onSaveSectionOrder={handleSaveStaffRoomOrder}
                  onStartNewChat={showNewStaffChatView}
                />
              </div>
            ) : (
              <div
                onDragEnter={handleStaffDragEnter}
                onDragOver={handleStaffDragOver}
                onDragLeave={handleStaffDragLeave}
                onDrop={(e) => void handleStaffDrop(e)}
                className="flex-1 flex flex-col min-h-0 relative bg-[#f1f3f5]"
              >
                {isStaffFileDragging && (
                  <div className="absolute inset-0 z-40 bg-brand/20 backdrop-blur-[2px] border-2 border-dashed border-brand m-2 rounded-xl flex items-center justify-center pointer-events-none">
                    <div className="bg-white/95 px-4 py-3 rounded-xl shadow-lg border border-blue-200 text-center">
                      <div className="text-xl mb-1">📎</div>
                      <div className="text-xs font-extrabold text-brand">여기에 파일을 놓으면 바로 전송됩니다</div>
                    </div>
                  </div>
                )}
                <div className="bg-white px-2.5 py-2 border-b flex justify-between items-center z-10 sticky top-0 shadow-sm gap-1">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <button onClick={() => { setStaffChatView("list"); setActiveStaffRoomId(null); setHubDrawerOpen(false); loadStaffRooms(); setShowMembers(false); }} className="p-1.5 text-slate-500 rounded-lg hover:bg-slate-100 transition-colors shrink-0">
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 19l-7-7 7-7"></path></svg>
                    </button>
                    {isActiveStaffTeamHub && (
                      <span
                        title="팀 허브 대화방"
                        className="px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200 text-[10px] font-extrabold shrink-0"
                      >
                        🏛️ 허브
                      </span>
                    )}
                    <span 
                      onClick={handleRenameStaffRoom} 
                      className="font-bold text-slate-800 text-[13px] truncate cursor-pointer hover:underline hover:text-blue-600 transition-colors" 
                      title="클릭하여 방 이름 변경"
                    >
                      {activeStaffRoomName}
                    </span>
                    <button onClick={handleRenameStaffRoom} className="text-slate-400 hover:text-blue-500 shrink-0 text-xs transition-colors" title="방 이름 변경">✏️</button>
                  </div>
                  
                  <div className="flex items-center gap-1 shrink-0 relative">
                    <button
                      type="button"
                      onClick={() => {
                        setShowMembers(false);
                        setInviteModalOpen(true);
                      }}
                      title="대화상대 초대"
                      className="text-[11px] font-extrabold transition-colors flex items-center gap-0.5 px-2 py-1 rounded-lg border border-blue-200 bg-blue-50 text-brand hover:bg-blue-100"
                    >
                      👤+
                    </button>
                    {isActiveStaffTeamHub && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowMembers(false);
                          setHubDrawerOpen((v) => !v);
                        }}
                        title="팀 허브 파일·중요·공지·멘션 서랍 열기"
                        className={`text-[11px] font-extrabold transition-colors flex items-center gap-1 px-2 py-1 rounded-lg border ${
                          hubDrawerOpen
                            ? "bg-indigo-600 text-white border-indigo-600 shadow-sm"
                            : "bg-indigo-50 text-indigo-700 border-indigo-200 hover:bg-indigo-100"
                        }`}
                      >
                        📎 허브
                      </button>
                    )}
                    <button onClick={() => setShowMembers(!showMembers)} className={`text-xs font-bold transition-colors flex items-center gap-1 px-2 py-1 rounded ${showMembers ? 'bg-blue-100 text-blue-700' : 'bg-slate-100 text-slate-500 hover:bg-slate-200'}`}>
                      👥 {activeStaffRoomMembers.length}
                    </button>
                    {showMembers && (
                      <div className="absolute top-8 right-0 w-56 bg-white border border-slate-200 shadow-xl rounded-xl p-2 z-50 animate-[fadeIn_0.1s_ease-out]">
                        <div className="flex items-center justify-between gap-1 mb-1.5 px-2">
                          <span className="text-xs font-bold text-slate-400">현재 참여자 목록</span>
                          <button
                            type="button"
                            onClick={() => {
                              setShowMembers(false);
                              setInviteModalOpen(true);
                            }}
                            className="px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 border border-blue-200 text-brand text-[10.5px] font-extrabold"
                          >
                            + 초대
                          </button>
                        </div>
                        <div className="max-h-48 overflow-y-auto custom-scroll space-y-0.5 pr-1">
                          {activeStaffRoomMembers.map((m: StaffRoomMember) => {
                            const instInfo = unwrap(m.instructor);
                            return (
                              <div key={m.instructor_id} className="flex items-center gap-2 px-2 py-1.5 hover:bg-slate-50 rounded-lg transition-colors">
                                <div className="w-6 h-6 bg-slate-200 rounded-full flex items-center justify-center overflow-hidden shrink-0 border border-slate-100">
                                  {instInfo?.profile_image_url ? (
                                    <img src={getProfileImageUrl(instInfo.profile_image_url) || undefined} alt="profile" className="w-full h-full object-cover" onError={(e) => { e.currentTarget.style.display = 'none'; }} />
                                  ) : (
                                    <span className="text-xs font-bold text-slate-500">T</span>
                                  )}
                                </div>
                                <div className="flex flex-col min-w-0 flex-1">
                                  <span className="text-xs font-bold text-slate-700 truncate leading-tight">
                                    {instInfo?.name} {m.instructor_id === instId && <span className="text-blue-500">(나)</span>}
                                  </span>
                                  <span className="text-xs font-medium text-slate-400 truncate leading-none mt-0.5">
                                    {instInfo?.chat_position || instInfo?.position || '선생님'}
                                  </span>
                                </div>
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>
                </div>

                {/* 상단 공지 배너 (클릭 시 이전 공지 히스토리 모달 열기) */}
                {(activeStaffPinText || activeStaffNoticeHistory.length > 0) && (
                  <button
                    type="button"
                    onClick={() => setNoticeModalOpen(true)}
                    className="w-full text-left bg-amber-50 hover:bg-amber-100/80 border-b border-amber-200/80 px-3 py-1.5 flex items-center justify-between gap-2 transition-colors shrink-0"
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      <span className="text-xs shrink-0">📌</span>
                      <span className="text-[11.5px] font-bold text-amber-950 truncate">
                        {activeStaffPinText || "이전 공지 히스토리 보기"}
                      </span>
                    </div>
                    <span className="text-[10px] font-extrabold text-amber-700 bg-amber-100 px-1.5 py-0.5 rounded-full shrink-0">
                      이력 {activeStaffNoticeHistory.length}
                    </span>
                  </button>
                )}

                <div ref={staffScrollContainerRef} className="flex-1 overflow-y-auto overflow-x-hidden custom-scroll px-3 py-3 flex flex-col gap-3" onClick={() => setShowMembers(false)}>
                  {staffMessages.length === 0 ? <div className="text-center text-slate-400 font-bold text-xs mt-10">메시지가 없습니다.</div> :
                    staffMessages.map((msg: InternalChatMessage) => {
                      if (isSystemChatMessage(msg.content)) {
                        return (
                          <div
                            key={msg.message_id}
                            id={`chat-msg-${msg.message_id}`}
                            className="flex justify-center my-1"
                          >
                            <span className="px-3 py-0.5 rounded-full bg-slate-900/8 text-[11px] font-bold text-slate-500 text-center">
                              {extractSystemChatText(msg.content)}
                            </span>
                          </div>
                        );
                      }
                      const msgTimeMs = new Date(msg.created_at).getTime();
                      const unreadBy = activeStaffRoomMembers.filter(
                        (m: StaffRoomMember) =>
                          String(m.instructor_id) !== String(msg.sender_id) &&
                          new Date(
                            m.last_read_at || "1970-01-01T00:00:00Z"
                          ).getTime() < msgTimeMs
                      ).length;
                      const senderInfo = resolveMessageSenderMeta({
                        senderId: String(msg.sender_id),
                        roomMembers: staffRoomMembers,
                        allInstructors,
                        hqMembers: hqMembersForTree,
                      });
                      const avatarUrl = getProfileImageUrl(senderInfo.profile_image_url || undefined);
                      const isFlaggedImportant = activeStaffImportantIdSet.has(String(msg.message_id));
                      const senderDisplayName =
                        msg.sender_id === instId
                          ? (typeof window !== "undefined" ? localStorage.getItem("logica_instructor_name") : "") || "선생님"
                          : senderInfo?.name || "선생님";

                      return (
                        <div key={msg.message_id} className={`flex w-full mb-1 group/msg ${msg.sender_id === instId ? 'justify-end' : 'justify-start'}`}>
                          {msg.sender_id !== instId && (
                            <div className="relative w-7 h-7 bg-slate-300 rounded-full flex justify-center items-center text-white text-xs shrink-0 overflow-hidden mr-2">
                              <span className="absolute z-0 font-bold">T</span>
                              {avatarUrl && (
                                <img 
                                  src={avatarUrl || undefined} 
                                  alt="profile" 
                                  className="absolute w-full h-full object-cover z-10" 
                                  onError={(e) => { e.currentTarget.style.display = 'none'; }} 
                                />
                              )}
                            </div>
                          )}
                          <div className={`flex flex-col min-w-0 ${msg.sender_id === instId ? 'max-w-full items-end' : 'max-w-[calc(100%-36px)] items-start'}`}>
                            {msg.sender_id !== instId && (
                              <span className="text-xs font-bold text-slate-600 mb-1 ml-0.5">
                                {senderInfo?.name || '알수없음'} 
                                <span className="font-normal text-xs text-slate-400 ml-0.5">{senderInfo?.chat_position || senderInfo?.position || '선생님'}</span>
                              </span>
                            )}
                            
                            <div className={`flex items-end gap-1.5 max-w-full min-w-0 ${msg.sender_id === instId ? 'flex-row-reverse' : 'flex-row'}`}>
                              <div id={`chat-msg-${msg.message_id}`} className={`min-w-0 px-3 py-2 rounded-2xl shadow-sm text-[13px] ${msg.sender_id === instId ? 'bg-slate-700 text-white rounded-tr-sm' : 'bg-white text-slate-800 rounded-tl-sm border border-slate-100'} ${isFlaggedImportant ? 'ring-2 ring-rose-400/80' : ''}`}>
                                {isFlaggedImportant && (
                                  <div className={`text-[10px] font-extrabold mb-0.5 flex items-center gap-1 ${msg.sender_id === instId ? 'text-rose-200' : 'text-rose-600'}`}>
                                    🚩 중요
                                  </div>
                                )}
                                <ChatBubbleBody
                                  compact
                                  content={String(msg.content || "")}
                                  tone={msg.sender_id === instId ? "dark" : "light"}
                                  onJumpToMessage={scrollToChatMessageElement}
                                />
                              </div>
                              <div className={`flex flex-col shrink-0 text-xs text-slate-500 ${msg.sender_id === instId ? 'items-end' : 'items-start'}`}>
                                <div className="flex items-center gap-1 mb-0.5">
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setStaffReplyTarget({
                                        id: String(msg.message_id),
                                        sender: senderDisplayName,
                                        text: getChatMessagePreview(msg.content, 50),
                                      })
                                    }
                                    title="답장"
                                    className="text-[10px] text-slate-400 hover:text-slate-700"
                                  >
                                    ↩
                                  </button>
                                  {isActiveStaffTeamHub && activeStaffRoomId && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleToggleStaffImportant(activeStaffRoomId, {
                                          message_id: String(msg.message_id),
                                          content: String(msg.content || ""),
                                          sender_id: String(msg.sender_id),
                                          sender_name: senderDisplayName,
                                          message_created_at: msg.created_at,
                                        })
                                      }
                                      title={isFlaggedImportant ? "중요 해제" : "중요 설정"}
                                      className={`text-[10px] transition-opacity ${
                                        isFlaggedImportant
                                          ? "text-rose-500 opacity-100"
                                          : "text-slate-400 hover:text-rose-500 opacity-0 group-hover/msg:opacity-100"
                                      }`}
                                    >
                                      🚩
                                    </button>
                                  )}
                                  {activeStaffRoomId && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        handleSaveStaffPin(
                                          activeStaffRoomId,
                                          getChatMessagePreview(msg.content, 160),
                                          String(msg.message_id)
                                        )
                                      }
                                      title="방 공지로 고정"
                                      className="text-[10px] text-slate-400 hover:text-amber-600 opacity-0 group-hover/msg:opacity-100 transition-opacity"
                                    >
                                      📌
                                    </button>
                                  )}
                                  {msg.sender_id === instId && activeStaffRoomId && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        void handleDeleteStaffMessage(
                                          activeStaffRoomId,
                                          String(msg.message_id)
                                        )
                                      }
                                      title="메시지 삭제"
                                      className="text-[10px] text-slate-400 hover:text-rose-600 opacity-0 group-hover/msg:opacity-100 transition-opacity"
                                    >
                                      🗑️
                                    </button>
                                  )}
                                </div>
                                {unreadBy > 0 && <span className="text-amber-600 font-extrabold mb-0.5 tabular-nums">{unreadBy}</span>}
                                <span className="whitespace-nowrap">{new Date(msg.created_at).toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' })}</span>
                              </div>
                            </div>
                          </div>
                        </div>
                      )
                    })
                  }

                  {typingStaffName && (
                    <div className="flex justify-start w-full mb-1">
                      <div className="relative w-7 h-7 bg-slate-300 rounded-full flex justify-center items-center text-white text-xs shrink-0 overflow-hidden mr-2">
                        <span className="absolute z-0">T</span>
                        {staffRooms.find((r: StaffRoom) => r.room_id === activeStaffRoomId)?.displayAvatar && (
                          <img 
                            src={staffRooms.find((r: StaffRoom) => r.room_id === activeStaffRoomId)?.displayAvatar || undefined} 
                            alt="profile" 
                            className="absolute w-full h-full object-cover z-10" 
                            onError={(e) => { e.currentTarget.style.display = 'none'; }} 
                          />
                        )}
                      </div>
                      <div className="flex flex-col items-start max-w-[85%]">
                        <span className="text-xs font-bold text-slate-600 mb-1 ml-0.5">{typingStaffName}</span>
                        <div className="px-3.5 py-2 rounded-2xl shadow-sm font-bold text-[13px] leading-snug break-words bg-white text-slate-400 rounded-tl-sm border border-slate-100 animate-pulse">
                          메시지를 입력 중입니다...
                        </div>
                      </div>
                    </div>
                  )}

                  <div ref={messagesEndRef} />
                </div>

                {/* 팀 허브 서랍 오버레이 (팝업 내부에서 파일함·중요·공지·멘션·멤버·검색 바로 이용) */}
                {isActiveStaffTeamHub && hubDrawerOpen && activeStaffRoomId && (
                  <div className="absolute inset-0 z-30 bg-white flex flex-col overflow-hidden">
                    <HqTeamHubPanel
                      embedded
                      activeRoomId={activeStaffRoomId}
                      activeRoomName={activeStaffRoomName}
                      messages={staffMessages}
                      participants={activeStaffHubParticipants}
                      myInstId={instId}
                      myName={
                        (typeof window !== "undefined"
                          ? localStorage.getItem("logica_instructor_name")
                          : "") || "선생님"
                      }
                      pinnedText={activeStaffPinText}
                      noticeHistory={activeStaffNoticeHistory}
                      importantItems={activeStaffImportantItems}
                      activeTab={hubDrawerTab}
                      onChangeTab={setHubDrawerTab}
                      onSavePinnedText={(text, sourceMessageId) =>
                        handleSaveStaffPin(activeStaffRoomId, text, sourceMessageId)
                      }
                      onDeleteNoticeHistory={(noticeId) =>
                        handleDeleteStaffNoticeHistory(activeStaffRoomId, noticeId)
                      }
                      onToggleImportant={(item) =>
                        handleToggleStaffImportant(activeStaffRoomId, item)
                      }
                      onRefreshContext={() => {
                        void loadMessengerMeta();
                      }}
                      onQuickStartDirect={(inst) => {
                        setHubDrawerOpen(false);
                        void handleCreateOrOpenStaffRoom(
                          inst.instructor_id,
                          inst.name,
                          inst._displayPos || inst.chat_position || inst.position
                        );
                      }}
                      onCloseDrawer={() => setHubDrawerOpen(false)}
                      onJumpToMessage={(messageId) => {
                        setHubDrawerOpen(false);
                        setTimeout(() => {
                          scrollToChatMessageElement(messageId);
                        }, 120);
                      }}
                      onInviteMembers={() => setInviteModalOpen(true)}
                    />
                  </div>
                )}

                {staffReplyTarget && (
                  <div className="bg-slate-50 border-t px-3 py-1.5 flex items-center justify-between gap-2">
                    <div className="min-w-0 flex-1 border-l-2 border-slate-700 pl-2">
                      <div className="text-[11px] font-bold text-slate-700 truncate">↩ {staffReplyTarget.sender}님에게 답장</div>
                      <div className="text-[11px] text-slate-500 truncate">{staffReplyTarget.text}</div>
                    </div>
                    <button type="button" onClick={() => setStaffReplyTarget(null)} className="text-xs text-slate-400 hover:text-slate-700 px-1">✕</button>
                  </div>
                )}
                <div className="bg-white p-3 border-t flex items-end gap-2" onClick={() => setShowMembers(false)}>
                  <input type="file" className="hidden" ref={staffFileInputRef} onChange={handleStaffImageUpload} />
                  <button onClick={() => staffFileInputRef.current?.click()} disabled={isStaffUploading} className="p-2.5 text-slate-400 hover:text-slate-700 transition-colors rounded-xl bg-slate-50 hover:bg-slate-200 shrink-0 border border-slate-200 shadow-sm" title="사진/파일 전송">
                    {isStaffUploading ? (
                      <div className="w-5 h-5 border-2 border-slate-400 border-t-transparent rounded-full animate-spin"></div>
                    ) : (
                      <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15.172 7l-6.586 6.586a2 2 0 102.828 2.828l6.414-6.586a4 4 0 00-5.656-5.656l-6.415 6.585a6 6 0 108.486 8.486L20.5 13"></path></svg>
                    )}
                  </button>
                  <textarea 
                    rows={1} 
                    value={staffChatInput} 
                    onChange={e => { 
                      setStaffChatInput(e.target.value); 
                      const myName = localStorage.getItem("logica_instructor_name") || "선생님";
                      activeStaffChannelRef.current?.send({ 
                        type: "broadcast", 
                        event: "typing", 
                        payload: { sender_id: instId, sender_name: myName } 
                      }); 
                    }} 
                    onKeyPress={e => { if(e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendStaffMsg(); }}} 
                    className="flex-1 bg-slate-100 rounded-xl px-4 py-2.5 text-[14px] resize-none focus:outline-none custom-scroll max-h-[100px]" 
                    placeholder="선생님 메시지 입력..." 
                  />
                  <button onClick={sendStaffMsg} className="p-2.5 bg-slate-700 text-white rounded-xl hover:bg-slate-800"><svg className="w-5 h-5 translate-x-[1px]" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path d="M12 19l9 2-9-18-9 18 9-2zm0 0v-8"></path></svg></button>
                </div>
              </div>
            )
          )}
        </div>
      )}

      {activeStaffRoomId && (
        <HqRoomNoticeHistoryModal
          isOpen={noticeModalOpen}
          roomName={activeStaffRoomName}
          currentPin={activeStaffPinText}
          history={activeStaffNoticeHistory}
          onClose={() => setNoticeModalOpen(false)}
          onSavePin={(text, sourceMessageId) =>
            handleSaveStaffPin(activeStaffRoomId, text, sourceMessageId)
          }
          onDeleteHistory={(noticeId) =>
            handleDeleteStaffNoticeHistory(activeStaffRoomId, noticeId)
          }
        />
      )}

      {activeStaffRoomId && (
        <ChatRoomInviteModal
          isOpen={inviteModalOpen}
          onClose={() => setInviteModalOpen(false)}
          roomId={activeStaffRoomId}
          roomName={activeStaffRoomName}
          isGroupRoom={isActiveStaffGroupRoom}
          existingMemberIds={activeStaffRoomMembers.map((m) =>
            String(m.instructor_id)
          )}
          myInstId={instId}
          allInstructors={allInstructors}
          viewerIsItStrategy={viewerIsItStrategy}
          preferredTenantName={myTenantName}
          defaultNewGroupTitle={resolveUniqueGroupRoomTitle(
            "새 그룹 대화방",
            collectExistingRoomTitles(staffRooms)
          )}
          onInvited={(result: InviteMembersResult) => {
            if (result.mode === "CREATED_GROUP") {
              void loadStaffRooms();
              void openStaffChatRoom(result.room_id, result.title);
              return;
            }
            if (result.new_message) {
              setStaffMessages((prev) => [
                ...prev,
                result.new_message as InternalChatMessage,
              ]);
            }
            void supabase
              .from("internal_chat_member")
              .select(
                "instructor_id, is_active, last_read_at, instructor(name, position, chat_position, profile_image_url)"
              )
              .eq("room_id", result.room_id)
              .then(({ data }) => {
                if (data)
                  setStaffRoomMembers(data as unknown as StaffRoomMember[]);
              });
            void loadStaffRooms();
          }}
        />
      )}
    </>
  );
}