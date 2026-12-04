// src/lib/messenger/useParentCounselingEngine.ts
"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createClient, type RealtimeChannel, type SupabaseClient } from "@supabase/supabase-js";
import {
  buildChatMessageContent,
  type ChatReplyMeta,
  isChatRoomVisibleOnScreen,
  uploadChatAttachmentFile,
} from "@/lib/hq/chatMessageHelper";
import { isHqTenantName, isItStrategyDept } from "@/lib/hq/messengerOrgFilter";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { supabase } from "@/lib/supabase";

export type CounselingActorType = "instructor" | "parent";

export interface CounselingChatMessage {
  message_id: string;
  room_id: string;
  content: string;
  created_at: string;
  sender_type: "instructor" | "parent" | string;
  is_read: boolean;
}

export interface CounselingRoomItem {
  room_id: string;
  instructor_id?: string;
  parent_id?: string;
  displayTitle: string;
  displaySubtitle: string;
  displayAvatar: string | null;
  unreadCount: number;
  latestMsg: CounselingChatMessage | null;
  messages: CounselingChatMessage[];
}

export interface CounselingStudentItem {
  student_id: string;
  name: string;
  parent_id: string;
  parentPhone: string;
  classNames: string[];
}

export interface ParentAssignableStaff {
  instructor_id: string;
  name: string;
  position: string;
  formattedPosition: string;
  avatarUrl: string | null;
}

export interface UseParentCounselingOptions {
  actor: CounselingActorType;
  /** actor === 'instructor' 이면 instructor_id, 'parent' 이면 parent_id */
  actorId: string;
  actorName?: string;
  tenantId?: string | null;
  /** 학부모 전용 JWT (actor === 'parent' 일 때 사용) */
  parentAuthToken?: string | null;
  isSurfaceOpen?: boolean;
  enabled?: boolean;
  onIncomingUnread?: (msg: CounselingChatMessage) => void;
}

const ENDED_ENROLLMENT_STATUSES = ["수강종료", "종료", "퇴원", "취소"];

function isEndedEnrollment(e: any): boolean {
  if (!e) return true;
  if (ENDED_ENROLLMENT_STATUSES.includes(String(e.status || "").trim())) {
    return true;
  }
  if (e.end_date) return true;
  return false;
}

const unwrap = <T,>(val: T | T[] | null | undefined): T | undefined => {
  if (Array.isArray(val)) return val[0];
  return val ?? undefined;
};

export function resolveCounselingAvatarUrl(
  path?: string | null
): string | null {
  if (!path || !path.trim()) return null;
  if (path.startsWith("http://") || path.startsWith("https://")) return path;
  const { data } = supabase.storage.from("system_images").getPublicUrl(path);
  return data.publicUrl;
}

export function formatCounselingStaffPosition(
  pos?: string | null
): string {
  if (!pos) return "선생님";
  if (pos.includes("부원장")) return "부원장";
  if (pos.includes("원장")) return "원장";
  if (pos.includes("실장")) return "실장";
  return "선생님";
}

export function useParentCounselingEngine({
  actor,
  actorId,
  actorName = "선생님",
  tenantId = null,
  parentAuthToken = null,
  isSurfaceOpen = true,
  enabled = true,
  onIncomingUnread,
}: UseParentCounselingOptions) {
  const peerSenderType = actor === "instructor" ? "parent" : "instructor";

  const client: SupabaseClient = useMemo(() => {
    if (actor !== "parent" || !parentAuthToken) return supabase;
    const url =
      process.env.NEXT_PUBLIC_SUPABASE_URL ||
      "https://kfwlmbwornivkrvoeqdh.supabase.co";
    const anonKey =
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
      "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imtmd2xtYndvcm5pdmtydm9lcWRoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk3NDUzNzQsImV4cCI6MjA5NTMyMTM3NH0.Kh9MPHzUxf9xLRYTH_UqoIhxOm4lybA_OL8Z60H9vqo";
    const c = createClient(url, anonKey, {
      global: {
        headers: { Authorization: `Bearer ${parentAuthToken}` },
      },
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    c.realtime.setAuth(parentAuthToken);
    return c;
  }, [actor, parentAuthToken]);

  const [activeView, setActiveView] = useState<"list" | "room" | "new">("list");
  const [rooms, setRooms] = useState<CounselingRoomItem[]>([]);
  const [loadingRooms, setLoadingRooms] = useState(false);
  const [activeRoomId, setActiveRoomId] = useState<string | null>(null);
  const [activePeerName, setActivePeerName] = useState("");
  const [activePeerAvatar, setActivePeerAvatar] = useState<string | null>(null);
  const [messages, setMessages] = useState<CounselingChatMessage[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);

  // 입력 / 답장 / 첨부 / 드래그 / 타이핑
  const [chatInput, setChatInput] = useState("");
  const [replyTarget, setReplyTarget] = useState<ChatReplyMeta | null>(null);
  const [uploadingFile, setUploadingFile] = useState(false);
  const [isFileDragging, setIsFileDragging] = useState(false);
  const [isPeerTyping, setIsPeerTyping] = useState(false);

  // 교직원용: 원생·학부모 디렉토리 / 학부모용: 상담 가능 선생님 목록
  const [students, setStudents] = useState<CounselingStudentItem[]>([]);
  const [loadingDirectory, setLoadingDirectory] = useState(false);
  const [searchKeyword, setSearchKeyword] = useState("");
  const [expandedClasses, setExpandedClasses] = useState<string[]>([]);
  const [availableStaff, setAvailableStaff] = useState<ParentAssignableStaff[]>(
    []
  );

  // Refs
  const activeRoomIdRef = useRef<string | null>(null);
  const activeViewRef = useRef<"list" | "room" | "new">("list");
  const surfaceOpenRef = useRef<boolean>(isSurfaceOpen);
  const activeChannelRef = useRef<RealtimeChannel | null>(null);
  const parentGlobalChannelRef = useRef<RealtimeChannel | null>(null);
  const typingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dragDepthRef = useRef(0);
  const onIncomingUnreadRef = useRef(onIncomingUnread);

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
    onIncomingUnreadRef.current = onIncomingUnread;
  }, [onIncomingUnread]);

  const isRoomActivelyViewed = useCallback((roomId?: string | null) => {
    if (!roomId) return false;
    return (
      surfaceOpenRef.current &&
      activeViewRef.current === "room" &&
      isChatRoomVisibleOnScreen() &&
      String(activeRoomIdRef.current) === String(roomId)
    );
  }, []);

  // 1. 대화방 목록 로드
  const loadRooms = useCallback(async () => {
    if (!actorId || !enabled) return;
    if (actor === "parent" && !parentAuthToken) return;
    if (actor === "instructor") {
      const {
        data: { session },
      } = await client.auth.getSession();
      if (!session?.access_token) return;
    }
    setLoadingRooms(true);
    try {
      if (actor === "instructor") {
        const { data } = await client
          .from("chat_room")
          .select(
            "room_id, parent_id, created_at, parent(phone, student(name)), chat_message(message_id, room_id, content, created_at, sender_type, is_read)"
          )
          .eq("instructor_id", actorId);

        let totalUnread = 0;
        const mapped: CounselingRoomItem[] = ((data || []) as any[]).map((r) => {
          const rid = String(r.room_id);
          const msgs = ((r.chat_message || []) as CounselingChatMessage[]).sort(
            (a, b) =>
              new Date(b.created_at).getTime() -
              new Date(a.created_at).getTime()
          );
          const activelyViewing = isRoomActivelyViewed(rid);
          const unread = activelyViewing
            ? 0
            : msgs.filter(
                (m) => m.sender_type === "parent" && !m.is_read
              ).length;
          totalUnread += unread;

          const parentObj = unwrap(r.parent) as any;
          const studentRaw = parentObj?.student;
          const studentArr = Array.isArray(studentRaw)
            ? studentRaw
            : studentRaw
              ? [studentRaw]
              : [];
          const names = studentArr
            .map((s: any) => String(s?.name || "").trim())
            .filter(Boolean);
          const displayTitle =
            names.length > 0 ? `${names.join("·")} 학부모님` : "학부모님";
          const displaySubtitle = String(parentObj?.phone || "").trim();

          return {
            room_id: rid,
            parent_id: r.parent_id ? String(r.parent_id) : undefined,
            displayTitle,
            displaySubtitle,
            displayAvatar: null,
            unreadCount: unread,
            latestMsg: msgs[0] || null,
            messages: msgs,
          };
        });

        mapped.sort((a, b) => {
          const aTime = a.latestMsg
            ? new Date(a.latestMsg.created_at).getTime()
            : 0;
          const bTime = b.latestMsg
            ? new Date(b.latestMsg.created_at).getTime()
            : 0;
          return bTime - aTime;
        });

        setRooms(mapped);
        setUnreadCount(totalUnread);
      } else {
        const { data } = await client
          .from("chat_room")
          .select(
            "room_id, instructor_id, created_at, instructor(name, position, profile_image_url), chat_message(message_id, room_id, content, created_at, sender_type, is_read)"
          )
          .eq("parent_id", actorId)
          .order("created_at", { ascending: false });

        let totalUnread = 0;
        const mapped: CounselingRoomItem[] = ((data || []) as any[]).map((r) => {
          const rid = String(r.room_id);
          const msgs = ((r.chat_message || []) as CounselingChatMessage[]).sort(
            (a, b) =>
              new Date(b.created_at).getTime() -
              new Date(a.created_at).getTime()
          );
          const activelyViewing = isRoomActivelyViewed(rid);
          const unread = activelyViewing
            ? 0
            : msgs.filter(
                (m) => m.sender_type === "instructor" && !m.is_read
              ).length;
          totalUnread += unread;

          const instObj = unwrap(r.instructor) as any;
          const posLabel = formatCounselingStaffPosition(instObj?.position);
          const displayTitle = instObj?.name
            ? `${instObj.name} ${posLabel}`
            : "담당 선생님";

          return {
            room_id: rid,
            instructor_id: r.instructor_id ? String(r.instructor_id) : undefined,
            displayTitle,
            displaySubtitle: posLabel,
            displayAvatar: resolveCounselingAvatarUrl(
              instObj?.profile_image_url
            ),
            unreadCount: unread,
            latestMsg: msgs[0] || null,
            messages: msgs,
          };
        });

        mapped.sort((a, b) => {
          const aTime = a.latestMsg
            ? new Date(a.latestMsg.created_at).getTime()
            : 0;
          const bTime = b.latestMsg
            ? new Date(b.latestMsg.created_at).getTime()
            : 0;
          return bTime - aTime;
        });

        setRooms(mapped);
        setUnreadCount(totalUnread);
      }
    } catch {
      // ignore
    } finally {
      setLoadingRooms(false);
    }
  }, [actor, actorId, enabled, parentAuthToken, client, isRoomActivelyViewed]);

  // 2. 학부모용: 상담 가능한 담당 선생님 + 실장 목록 로드
  const loadAvailableStaffForParent = useCallback(async () => {
    if (actor !== "parent" || !actorId || !parentAuthToken || !enabled) return;
    try {
      const { data: sData } = await client
        .from("student")
        .select("tenant_id, enrollment(status, end_date, class(instructor_id))")
        .eq("parent_id", actorId);

      const instructorIds = new Set<string>();
      const tenantIds = new Set<string>();

      (sData || []).forEach((s: any) => {
        if (s.tenant_id) tenantIds.add(String(s.tenant_id));
        (s.enrollment || [])
          .filter((e: any) => !isEndedEnrollment(e))
          .forEach((e: any) => {
            const c = unwrap(e.class) as any;
            if (c?.instructor_id) instructorIds.add(String(c.instructor_id));
          });
      });

      if (tenantIds.size === 0) {
        setAvailableStaff([]);
        return;
      }

      let orQuery = "position.ilike.%실장%";
      if (instructorIds.size > 0) {
        orQuery += `,instructor_id.in.(${Array.from(instructorIds).join(",")})`;
      }

      const { data } = await client
        .from("instructor")
        .select("instructor_id, name, position, department, profile_image_url")
        .eq("status", "재직")
        .in("tenant_id", Array.from(tenantIds))
        .or(orQuery);

      const filtered = ((data || []) as any[])
        .filter((inst) => {
          if (isItStrategyDept(inst.department)) {
            return instructorIds.has(String(inst.instructor_id));
          }
          return true;
        })
        .sort((a, b) => {
          const aMgr = String(a.position || "").includes("실장") ? -1 : 1;
          const bMgr = String(b.position || "").includes("실장") ? -1 : 1;
          if (aMgr !== bMgr) return aMgr - bMgr;
          return String(a.name || "").localeCompare(String(b.name || ""), "ko");
        })
        .map((inst) => ({
          instructor_id: String(inst.instructor_id),
          name: String(inst.name || "선생님"),
          position: String(inst.position || ""),
          formattedPosition: formatCounselingStaffPosition(inst.position),
          avatarUrl: resolveCounselingAvatarUrl(inst.profile_image_url),
        }));

      setAvailableStaff(filtered);
    } catch {
      // ignore
    }
  }, [actor, actorId, parentAuthToken, enabled, client]);

  // 3. 교직원용: 재원생·학부모 목록 로드 (반별 그룹핑 지원)
  const loadStudentDirectory = useCallback(async () => {
    if (actor !== "instructor" || !actorId || !enabled) return;
    setLoadingDirectory(true);
    try {
      let query = client
        .from("student")
        .select(
          "student_id, name, parent_id, tenant_id, parent(phone), enrollment(status, end_date, class(name))"
        )
        .not("parent_id", "is", null)
        .eq("status", "재원");

      if (tenantId && tenantId !== "hq") {
        const { data: tRow } = await client
          .from("academy_tenant")
          .select("name, tenant_type")
          .eq("tenant_id", tenantId)
          .maybeSingle();
        const isHqT =
          tRow &&
          (String(tRow.tenant_type || "").toUpperCase() === "HQ" ||
            String(tRow.tenant_type || "").toUpperCase() === "EXTERNAL_HQ" ||
            isHqTenantName(tRow.name));
        if (!isHqT) {
          query = query.eq("tenant_id", tenantId);
        }
      }

      const { data } = await query.order("name", { ascending: true });
      const mapped: CounselingStudentItem[] = ((data || []) as any[]).map(
        (s) => {
          const enrollments = Array.isArray(s.enrollment)
            ? s.enrollment
            : s.enrollment
              ? [s.enrollment]
              : [];
          const activeClasses = enrollments
            .filter((e: any) => !isEndedEnrollment(e))
            .map((e: any) => String(unwrap(e.class)?.name || "").trim())
            .filter(Boolean);
          const parentObj = unwrap(s.parent) as any;

          return {
            student_id: String(s.student_id),
            name: String(s.name || ""),
            parent_id: String(s.parent_id),
            parentPhone: String(parentObj?.phone || ""),
            classNames:
              activeClasses.length > 0 ? activeClasses : ["반 미배정"],
          };
        }
      );

      setStudents(mapped);
    } catch {
      // ignore
    } finally {
      setLoadingDirectory(false);
    }
  }, [actor, actorId, enabled, client, tenantId]);

  const showNewCounselingView = useCallback(async () => {
    setActiveView("new");
    setSearchKeyword("");
    setExpandedClasses([]);
    await loadStudentDirectory();
  }, [loadStudentDirectory]);

  // 4. 상담방 열기 & 읽음 처리 & 타이핑 구독
  const openRoom = useCallback(
    async (
      roomId: string,
      peerTitle?: string,
      peerAvatar?: string | null
    ) => {
      if (!roomId || !actorId) return;
      const existing = rooms.find((r) => String(r.room_id) === String(roomId));
      setActiveRoomId(roomId);
      setActivePeerName(peerTitle || existing?.displayTitle || "상담 대화");
      setActivePeerAvatar(
        peerAvatar !== undefined
          ? peerAvatar
          : existing?.displayAvatar || null
      );
      setActiveView("room");
      setMessages([]);
      setReplyTarget(null);
      setIsPeerTyping(false);

      setUnreadCount((prev) =>
        Math.max(0, prev - (existing?.unreadCount || 0))
      );
      setRooms((prev) =>
        prev.map((r) =>
          String(r.room_id) === String(roomId) ? { ...r, unreadCount: 0 } : r
        )
      );

      if (activeChannelRef.current) {
        client.removeChannel(activeChannelRef.current);
        activeChannelRef.current = null;
      }
      const roomChannelName = `room_${roomId}`;
      client.getChannels().forEach((ch) => {
        if (ch.topic.includes(roomChannelName)) {
          client.removeChannel(ch);
        }
      });

      activeChannelRef.current = client
        .channel(roomChannelName, { config: { broadcast: { self: false } } })
        .on("broadcast", { event: "typing" }, (payload: any) => {
          if (payload?.payload?.sender_type === peerSenderType) {
            setIsPeerTyping(true);
            if (typingTimerRef.current) clearTimeout(typingTimerRef.current);
            typingTimerRef.current = setTimeout(
              () => setIsPeerTyping(false),
              3000
            );
          }
        })
        .subscribe();

      try {
        if (surfaceOpenRef.current) {
          await client
            .from("chat_message")
            .update({ is_read: true })
            .eq("room_id", roomId)
            .eq("sender_type", peerSenderType)
            .eq("is_read", false);
        }
        const { data } = await client
          .from("chat_message")
          .select("*")
          .eq("room_id", roomId)
          .order("created_at", { ascending: true });

        if (String(activeRoomIdRef.current) === String(roomId)) {
          setMessages((data || []) as CounselingChatMessage[]);
        }
        void loadRooms();
      } catch {
        // ignore
      }
    },
    [actorId, rooms, client, peerSenderType, loadRooms]
  );

  // 5. 교직원 -> 학부모 방 생성 또는 열기 / 학부모 -> 선생님 방 생성 또는 열기
  const startRoomWithParent = useCallback(
    async (parentId: string, studentName: string) => {
      if (actor !== "instructor" || !actorId || !parentId) return;
      try {
        const { data: existing } = await client
          .from("chat_room")
          .select("room_id")
          .eq("instructor_id", actorId)
          .eq("parent_id", parentId)
          .maybeSingle();

        let roomId = existing?.room_id ? String(existing.room_id) : "";
        if (!roomId) {
          const { data: newRoom, error } = await client
            .from("chat_room")
            .insert({ instructor_id: actorId, parent_id: parentId })
            .select()
            .single();
          if (error || !newRoom) throw error || new Error("방 생성 실패");
          roomId = String(newRoom.room_id);

          const myDisplayName =
            actorName ||
            (typeof window !== "undefined"
              ? localStorage.getItem("logica_instructor_name") || "선생님"
              : "선생님");

          await client.from("chat_message").insert({
            room_id: roomId,
            sender_type: "instructor",
            content: `안녕하세요, ${studentName} 학생 학부모님. 담당 강사 ${myDisplayName} 선생님입니다. 궁금하신 점이 있으시면 언제든 편하게 메시지 남겨주세요.`,
            is_read: false,
          });
        }

        await openRoom(roomId, `${studentName} 학부모님`, null);
      } catch {
        alert("학부모 상담방 개설 중 오류가 발생했습니다.");
      }
    },
    [actor, actorId, actorName, client, openRoom]
  );

  const startRoomWithStaff = useCallback(
    async (
      instructorId: string,
      staffTitle: string,
      avatarUrl: string | null
    ) => {
      if (actor !== "parent" || !actorId || !instructorId) return;
      try {
        const { data: existing } = await client
          .from("chat_room")
          .select("room_id")
          .eq("instructor_id", instructorId)
          .eq("parent_id", actorId)
          .maybeSingle();

        let roomId = existing?.room_id ? String(existing.room_id) : "";
        if (!roomId) {
          const { data: newRoom, error } = await client
            .from("chat_room")
            .insert({ instructor_id: instructorId, parent_id: actorId })
            .select()
            .single();
          if (error || !newRoom) throw error || new Error("방 생성 실패");
          roomId = String(newRoom.room_id);
        }

        await openRoom(roomId, staffTitle, avatarUrl);
      } catch {
        alert("선생님 대화방 연결 중 오류가 발생했습니다.");
      }
    },
    [actor, actorId, client, openRoom]
  );

  // 6. 메시지 전송 · 첨부 업로드 · 타이핑 · 상담방 삭제
  const emitTyping = useCallback(() => {
    if (!activeRoomId) return;
    activeChannelRef.current?.send({
      type: "broadcast",
      event: "typing",
      payload: { sender_type: actor },
    });
  }, [activeRoomId, actor]);

  const sendMessage = useCallback(async () => {
    const text = chatInput.trim();
    if (!text || !activeRoomId) return;
    const currentReply = replyTarget;
    setChatInput("");
    setReplyTarget(null);

    try {
      let isDnd = false;
      let autoReplyText =
        "선생님께 메시지가 전달되었습니다. 내일 확인하여 답변드리겠습니다.";

      if (actor === "parent") {
        const { data: roomData } = await client
          .from("chat_room")
          .select(
            "instructor(chat_allow_start, chat_allow_end, auto_reply_message, auto_reply_active)"
          )
          .eq("room_id", activeRoomId)
          .maybeSingle();

        const inst = unwrap((roomData as any)?.instructor) as any;
        if (inst) {
          if (inst.auto_reply_message) autoReplyText = inst.auto_reply_message;
          if (
            inst.auto_reply_active !== false &&
            inst.chat_allow_start &&
            inst.chat_allow_end
          ) {
            const now = new Date();
            const currentM = now.getHours() * 60 + now.getMinutes();
            const [sH, sM] = String(inst.chat_allow_start)
              .split(":")
              .map(Number);
            const [eH, eM] = String(inst.chat_allow_end)
              .split(":")
              .map(Number);
            const startTotal = sH * 60 + sM;
            const endTotal = eH * 60 + eM;
            if (startTotal <= endTotal) {
              if (currentM < startTotal || currentM >= endTotal) isDnd = true;
            } else if (currentM < startTotal && currentM >= endTotal) {
              isDnd = true;
            }
          }
        }
      }

      const encoded = buildChatMessageContent({
        text,
        reply: currentReply,
      });

      const { data: newMsg, error } = await client
        .from("chat_message")
        .insert({
          room_id: activeRoomId,
          sender_type: actor,
          content: encoded,
          is_read: false,
        })
        .select()
        .single();

      if (error) throw error;
      if (newMsg) {
        setMessages((prev) =>
          prev.some((m) => m.message_id === newMsg.message_id)
            ? prev
            : [...prev, newMsg as CounselingChatMessage]
        );
      }

      if (actor === "parent" && isDnd) {
        setTimeout(async () => {
          await client.from("chat_message").insert({
            room_id: activeRoomId,
            sender_type: "instructor",
            content: `[자동응답] ${autoReplyText}`,
            is_read: false,
          });
        }, 500);
      }

      void loadRooms();
    } catch {
      alert("메시지 전송에 실패했습니다.");
    }
  }, [chatInput, activeRoomId, replyTarget, actor, client, loadRooms]);

  const uploadFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0 || !activeRoomId || !actorId) return;
      const currentReply = replyTarget;
      const captionText = chatInput.trim();
      setUploadingFile(true);
      try {
        for (let i = 0; i < files.length; i += 1) {
          const file = files[i];
          const att = await uploadChatAttachmentFile(file, actorId, client);
          const encoded = buildChatMessageContent({
            attachment: att,
            reply: i === 0 ? currentReply : null,
            text: i === 0 ? captionText : "",
          });
          const { data: newMsg, error } = await client
            .from("chat_message")
            .insert({
              room_id: activeRoomId,
              sender_type: actor,
              content: encoded,
              is_read: false,
            })
            .select()
            .single();
          if (error) throw error;
          if (newMsg) {
            setMessages((prev) =>
              prev.some((m) => m.message_id === newMsg.message_id)
                ? prev
                : [...prev, newMsg as CounselingChatMessage]
            );
          }
        }
        if (captionText) setChatInput("");
        if (currentReply) setReplyTarget(null);
        void loadRooms();
      } catch {
        alert("파일 전송에 실패했습니다.");
      } finally {
        setUploadingFile(false);
      }
    },
    [activeRoomId, actorId, replyTarget, chatInput, client, actor, loadRooms]
  );

  const deleteRoom = useCallback(
    async (roomId: string, e?: React.MouseEvent) => {
      e?.stopPropagation();
      const confirmMsg =
        actor === "parent"
          ? "해당 상담 대화방과 대화 내역을 모두 삭제하시겠습니까?\n삭제된 내용은 복구할 수 없습니다."
          : "⚠️ 해당 학부모님과의 대화방과 대화 내역을 모두 삭제하시겠습니까?";
      if (!confirm(confirmMsg)) return;

      try {
        await client.from("chat_message").delete().eq("room_id", roomId);
        await client.from("chat_room").delete().eq("room_id", roomId);
        if (String(activeRoomIdRef.current) === String(roomId)) {
          setActiveRoomId(null);
          setActiveView("list");
        }
        void loadRooms();
      } catch {
        alert("대화방 삭제 중 오류가 발생했습니다.");
      }
    },
    [actor, client, loadRooms]
  );

  // 드래그 앤 드롭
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

  // 패널 오픈 / 포커스 시 읽음 동기화
  useEffect(() => {
    if (!isSurfaceOpen || !enabled || !actorId) return;
    if (activeView === "room" && activeRoomId) {
      void client
        .from("chat_message")
        .update({ is_read: true })
        .eq("room_id", activeRoomId)
        .eq("sender_type", peerSenderType)
        .eq("is_read", false)
        .then(() => void loadRooms());
    } else {
      void loadRooms();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isSurfaceOpen]);

  useEffect(() => {
    if (!actorId || !enabled) return;
    const onFocus = async () => {
      if (
        surfaceOpenRef.current &&
        activeViewRef.current === "room" &&
        activeRoomIdRef.current
      ) {
        await client
          .from("chat_message")
          .update({ is_read: true })
          .eq("room_id", activeRoomIdRef.current)
          .eq("sender_type", peerSenderType)
          .eq("is_read", false);
      }
      void loadRooms();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [actorId, enabled, client, peerSenderType, loadRooms]);

  // 초기 로드 & 실시간 구독
  useEffect(() => {
    if (!actorId || !enabled) return;
    if (actor === "parent" && !parentAuthToken) return;

    void loadRooms();
    if (actor === "parent") {
      void loadAvailableStaffForParent();
    }

    const handleIncomingInsert = async (newMsg: CounselingChatMessage) => {
      setIsPeerTyping(false);
      const activelyViewing = isRoomActivelyViewed(newMsg.room_id);

      if (String(activeRoomIdRef.current) === String(newMsg.room_id)) {
        setMessages((prev) =>
          prev.some((m) => m.message_id === newMsg.message_id)
            ? prev
            : [...prev, newMsg]
        );
      }

      if (newMsg.sender_type === peerSenderType) {
        if (activelyViewing) {
          await client
            .from("chat_message")
            .update({ is_read: true })
            .eq("message_id", newMsg.message_id);
        } else {
          onIncomingUnreadRef.current?.(newMsg);
        }
      }
      void loadRooms();
    };

    const handleIncomingUpdate = (updated: CounselingChatMessage) => {
      if (String(activeRoomIdRef.current) === String(updated.room_id)) {
        setMessages((prev) =>
          prev.map((m) =>
            m.message_id === updated.message_id
              ? { ...m, is_read: updated.is_read }
              : m
          )
        );
      }
      void loadRooms();
    };

    if (actor === "instructor") {
      const unsubMsg = subscribePostgresChanges<CounselingChatMessage>(
        { table: "chat_message", events: ["INSERT", "UPDATE"] },
        async (payload) => {
          if (!payload.new) return;
          if (payload.eventType === "INSERT") {
            await handleIncomingInsert(payload.new);
          } else if (payload.eventType === "UPDATE") {
            handleIncomingUpdate(payload.new);
          }
        }
      );
      const unsubRoom = subscribePostgresChanges(
        { table: "chat_room", events: ["INSERT", "DELETE"] },
        () => void loadRooms()
      );

      return () => {
        unsubMsg();
        unsubRoom();
        if (activeChannelRef.current) {
          client.removeChannel(activeChannelRef.current);
          activeChannelRef.current = null;
        }
      };
    }

    // 학부모 전용 토큰 채널
    const channelName = `parent_chat_${actorId}`;
    client.getChannels().forEach((ch) => {
      if (ch.topic.includes(channelName)) client.removeChannel(ch);
    });

    parentGlobalChannelRef.current = client
      .channel(channelName)
      .on(
        "postgres_changes",
        { event: "INSERT", schema: "public", table: "chat_message" },
        async (payload) => {
          if (payload.new) {
            await handleIncomingInsert(payload.new as CounselingChatMessage);
          }
        }
      )
      .on(
        "postgres_changes",
        { event: "UPDATE", schema: "public", table: "chat_message" },
        (payload) => {
          if (payload.new) {
            handleIncomingUpdate(payload.new as CounselingChatMessage);
          }
        }
      )
      .subscribe();

    return () => {
      if (parentGlobalChannelRef.current) {
        client.removeChannel(parentGlobalChannelRef.current);
        parentGlobalChannelRef.current = null;
      }
      if (activeChannelRef.current) {
        client.removeChannel(activeChannelRef.current);
        activeChannelRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [actor, actorId, parentAuthToken, enabled]);

  // 반별 원생 그룹 파생 데이터
  const groupedStudentsByClass = useMemo(() => {
    const q = searchKeyword.trim().toLowerCase();
    const filtered = q
      ? students.filter(
          (s) =>
            s.name.toLowerCase().includes(q) ||
            s.parentPhone.includes(q) ||
            s.classNames.some((c) => c.toLowerCase().includes(q))
        )
      : students;

    const groups: Record<string, CounselingStudentItem[]> = {};
    filtered.forEach((s) => {
      s.classNames.forEach((cName) => {
        if (!groups[cName]) groups[cName] = [];
        if (!groups[cName].some((x) => x.student_id === s.student_id)) {
          groups[cName].push(s);
        }
      });
    });
    return groups;
  }, [students, searchKeyword]);

  const toggleClassExpand = useCallback((className: string) => {
    setExpandedClasses((prev) =>
      prev.includes(className)
        ? prev.filter((c) => c !== className)
        : [...prev, className]
    );
  }, []);

  return {
    activeView,
    setActiveView,
    rooms,
    loadingRooms,
    unreadCount,
    activeRoomId,
    setActiveRoomId,
    activePeerName,
    activePeerAvatar,
    messages,
    chatInput,
    setChatInput,
    replyTarget,
    setReplyTarget,
    uploadingFile,
    isFileDragging,
    isPeerTyping,

    // 디렉토리
    availableStaff,
    students,
    groupedStudentsByClass,
    loadingDirectory,
    searchKeyword,
    setSearchKeyword,
    expandedClasses,
    toggleClassExpand,
    showNewCounselingView,

    // 액션
    loadRooms,
    openRoom,
    startRoomWithParent,
    startRoomWithStaff,
    emitTyping,
    sendMessage,
    uploadFiles,
    deleteRoom,
    handleDragEnter,
    handleDragOver,
    handleDragLeave,
    handleDrop,
  };
}

export type ParentCounselingEngine = ReturnType<
  typeof useParentCounselingEngine
>;
