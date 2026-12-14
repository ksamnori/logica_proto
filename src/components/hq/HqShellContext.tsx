// src/components/hq/HqShellContext.tsx
"use client";

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useRouter } from "next/navigation";
import { toast } from "react-toastify";
import { supabase } from "@/lib/supabase";
import {
  clearServerSessionCookies,
  syncServerSessionCookies,
} from "@/lib/clientSessionSync";
import { hasValidSupabaseUserSession } from "@/lib/hq/chatMessageHelper";
import {
  purgeAllSharedRealtimeChannels,
  subscribePostgresChanges,
} from "@/lib/postgresRealtimeHub";
import {
  formatShortMeetingSchedule,
  selectUpcoming7DayMeetingsForMe,
} from "@/components/hq/meetings/HqDashboardUpcomingMeetingsBoard";
import {
  fetchContestAccess,
  hasSupabaseSession,
} from "@/app/(dashboard)/contest-db/useContestDb";
import type { ContestAccessLevel } from "@/app/(dashboard)/contest-db/contestUtils";
import { hqFetch, setHqWorkspaceOverride } from "@/lib/hq/clientApi";
import { DEFAULT_HQ_COMPANY_SETTINGS } from "@/lib/hq/defaultCompanySettings";
import {
  type MemberPermissionSubject,
  type ResolvedMemberPermissionState,
  resolveMemberPermissions,
} from "@/lib/hq/hqPermissionEngine";
import { useHqHref } from "@/lib/hq/hqRoutes";
import { subscribeHqMeetingsBroadcast } from "@/lib/hq/meetingsRealtime";
import type {
  HqApprovalDoc,
  HqAttendanceRecord,
  HqCompanySettings,
  HqMeetingItem,
  HqMember,
  HqWorkflowNotificationItem,
  HqWorkMode,
} from "@/lib/hq/types";

interface HqShellState {
  instId: string;
  me: HqMember | null;
  members: HqMember[];
  ghostMembers: HqMember[];
  /** 셀프 가입 후 최고 관리자 승인을 기다리는 '가입대기' 구성원 (관리자에게만 전달) */
  pendingMembers: HqMember[];
  /** 가입 승인·반려 권한 (최고 관리자) */
  canApproveSignup: boolean;
  companySettings: HqCompanySettings;
  workspaceTenantId: string;
  workspaceTenantName: string;
  isExternalHq: boolean;
  isWorkspaceSwitched: boolean;
  switchWorkspace: (tenantId: string | null, tenantName?: string | null) => Promise<void>;
  isDevSuperAdmin: boolean;
  isHrManager: boolean;
  isHqAdmin: boolean;
  canAccessAnalytics: boolean;
  contestAccess: ContestAccessLevel;
  myPermissions: ResolvedMemberPermissionState;
  canAccessMenu: (canonicalHqPath: string) => boolean;
  hasHqPerm: (permKey: string) => boolean;
  canAccessTargetPerm: (
    permKey: string,
    target: MemberPermissionSubject | null | undefined
  ) => boolean;
  pendingApprovalCount: number;
  /** 새 결재 문서가 실시간으로 도착하여 우상단 알림이 깜빡이는 상태 */
  approvalAlertActive: boolean;
  /** 마지막 알림 해제 이후 새로 도착한 결재 문서 수 */
  newApprovalArrivedCount: number;
  dismissApprovalAlert: () => void;
  /** 상단 워크플로우 · 참조 · 댓글 통합 알림 목록 */
  workflowNotifications: HqWorkflowNotificationItem[];
  unreadWorkflowNotifCount: number;
  markWorkflowNotificationsRead: (opts?: {
    all?: boolean;
    notificationId?: string;
    approvalId?: string;
  }) => Promise<void>;
  /** 전체 본부 미팅 목록 (실시간 브로드캐스트 + 15초 폴링으로 자동 동기화) */
  meetings: HqMeetingItem[];
  /** 7일 이내 예정 미팅 중 내 참석응답/일정변경 재확인이 필요한 건수 */
  pendingMeetingAlertCount: number;
  /** 새 7일 이내 미팅 초대 또는 일정 변경이 실시간으로 감지되어 깜빡이는 상태 */
  meetingAlertActive: boolean;
  dismissMeetingAlert: () => void;
  refreshMeetings: () => Promise<void>;
  unsignedContractCount: number;
  unreadChatCount: number;
  myTodayAttendance: HqAttendanceRecord | null;
  myWeeklyMinutes: number;
  schemaMissing: boolean;
  sessionExpired: boolean;
  isBooting: boolean;
  sidebarCollapsed: boolean;
  toggleSidebar: () => void;
  chatDrawerOpen: boolean;
  openChatDrawer: () => void;
  closeChatDrawer: () => void;
  toggleChatDrawer: () => void;
  refreshMembers: () => Promise<void>;
  refreshCompanySettings: () => Promise<void>;
  refreshApprovalBadge: () => Promise<void>;
  refreshAttendanceState: () => Promise<void>;
  refreshContractBadge: () => Promise<void>;
  refreshPermissions: () => Promise<void>;
  refreshChatUnread: () => Promise<void>;
  quickCheckIn: (workMode?: HqWorkMode, locationNote?: string) => Promise<void>;
  quickCheckOut: () => Promise<void>;
  openProfileModal: (subModal?: "basic" | "hr" | null | unknown) => void;
  openSettingsModal: (initialTab?: string) => void;
  logout: () => Promise<void>;
}

const HqShellContext = createContext<HqShellState | null>(null);

export function useHqShell(): HqShellState {
  const ctx = useContext(HqShellContext);
  if (!ctx) {
    throw new Error("useHqShell must be used inside HqShellProvider");
  }
  return ctx;
}

export function useOptionalHqShell(): HqShellState | null {
  return useContext(HqShellContext);
}

export function HqShellProvider({
  children,
  onOpenProfile,
  onOpenSettings,
}: {
  children: React.ReactNode;
  onOpenProfile: (subModal?: "basic" | "hr" | null | unknown) => void;
  onOpenSettings?: (initialTab?: string) => void;
}) {
  const router = useRouter();
  const hqHref = useHqHref();

  const [instId, setInstId] = useState("");
  const [me, setMe] = useState<HqMember | null>(null);
  const [members, setMembers] = useState<HqMember[]>([]);
  const [ghostMembers, setGhostMembers] = useState<HqMember[]>([]);
  const [pendingMembers, setPendingMembers] = useState<HqMember[]>([]);
  const [canApproveSignup, setCanApproveSignup] = useState(false);
  const [companySettings, setCompanySettings] = useState<HqCompanySettings>(
    DEFAULT_HQ_COMPANY_SETTINGS
  );
  const [workspaceTenantId, setWorkspaceTenantId] = useState<string>("");
  const [workspaceTenantName, setWorkspaceTenantName] = useState<string>("");
  const [isExternalHq, setIsExternalHq] = useState<boolean>(false);
  const [isWorkspaceSwitched, setIsWorkspaceSwitched] = useState<boolean>(false);
  const [isDevSuperAdmin, setIsDevSuperAdmin] = useState(false);
  const [isHrManager, setIsHrManager] = useState(false);
  const [isHqAdmin, setIsHqAdmin] = useState(false);
  const [canAccessAnalytics, setCanAccessAnalytics] = useState(false);
  const [contestAccess, setContestAccess] = useState<ContestAccessLevel>(null);
  const [pendingApprovalCount, setPendingApprovalCount] = useState(0);
  const [approvalAlertActive, setApprovalAlertActive] = useState(false);
  const [newApprovalArrivedCount, setNewApprovalArrivedCount] = useState(0);
  const [workflowNotifications, setWorkflowNotifications] = useState<
    HqWorkflowNotificationItem[]
  >([]);
  const lastPendingCountRef = useRef<number | null>(null);
  const lastApprovalsSigRef = useRef<string>("");
  const seenWorkflowNotifIdsRef = useRef<Set<string> | null>(null);
  const [meetings, setMeetings] = useState<HqMeetingItem[]>([]);
  const [pendingMeetingAlertCount, setPendingMeetingAlertCount] = useState(0);
  const [meetingAlertActive, setMeetingAlertActive] = useState(false);
  const lastMeetingsJsonRef = useRef<string>("");
  const seenMeetingAlertsRef = useRef<Set<string> | null>(null);
  const [unsignedContractCount, setUnsignedContractCount] = useState(0);
  const [unreadChatCount, setUnreadChatCount] = useState(0);
  const [myTodayAttendance, setMyTodayAttendance] =
    useState<HqAttendanceRecord | null>(null);
  const [myWeeklyMinutes, setMyWeeklyMinutes] = useState(0);
  const [schemaMissing, setSchemaMissing] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [isBooting, setIsBooting] = useState(true);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [chatDrawerOpen, setChatDrawerOpen] = useState(false);

  const openChatDrawer = useCallback(() => setChatDrawerOpen(true), []);
  const closeChatDrawer = useCallback(() => setChatDrawerOpen(false), []);
  const toggleChatDrawer = useCallback(
    () => setChatDrawerOpen((prev) => !prev),
    []
  );

  useEffect(() => {
    try {
      if (localStorage.getItem("logica_hq_sidebar_collapsed") === "1") {
        setSidebarCollapsed(true);
      }
    } catch {
      // ignore
    }
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarCollapsed((prev) => {
      const next = !prev;
      try {
        localStorage.setItem("logica_hq_sidebar_collapsed", next ? "1" : "0");
      } catch {
        // ignore
      }
      return next;
    });
  }, []);

  const logout = useCallback(async () => {
    purgeAllSharedRealtimeChannels({ defaultClientOnly: true });
    await supabase.auth.signOut({ scope: "local" }).catch(() => {});
    localStorage.clear();
    sessionStorage.clear();
    await clearServerSessionCookies();
    router.replace(hqHref("/hq/login"));
  }, [hqHref, router]);

  const refreshMembers = useCallback(async () => {
    try {
      const res = await hqFetch<{
        success: boolean;
        schemaMissing: boolean;
        extSchemaMissing?: boolean;
        data: {
          meId: string;
          meProfile?: HqMember | null;
          workspaceTenantId?: string;
          workspaceTenantName?: string;
          isExternalHq?: boolean;
          isWorkspaceSwitched?: boolean;
          isDevSuperAdmin?: boolean;
          isHrManager: boolean;
          isHqAdmin: boolean;
          members: HqMember[];
          ghostMembers?: HqMember[];
          pendingMembers?: HqMember[];
          canApproveSignup?: boolean;
        };
      }>("/api/hq/members");

      setSchemaMissing(Boolean(res.schemaMissing || res.extSchemaMissing));
      if (res.data.workspaceTenantId) {
        setWorkspaceTenantId(res.data.workspaceTenantId);
      }
      if (res.data.workspaceTenantName) {
        setWorkspaceTenantName(res.data.workspaceTenantName);
      }
      setIsExternalHq(Boolean(res.data.isExternalHq));
      setIsWorkspaceSwitched(Boolean(res.data.isWorkspaceSwitched));
      setIsDevSuperAdmin(Boolean(res.data.isDevSuperAdmin));
      setIsHrManager(Boolean(res.data.isHrManager));
      setIsHqAdmin(Boolean(res.data.isHqAdmin));
      setMembers(res.data.members || []);
      setGhostMembers(res.data.ghostMembers || []);
      setPendingMembers(res.data.pendingMembers || []);
      setCanApproveSignup(Boolean(res.data.canApproveSignup));

      const myRow =
        res.data.meProfile ||
        (res.data.members || []).find((m) => m.instructor_id === res.data.meId) ||
        null;
      setMe(myRow);
      if (myRow) {
        localStorage.setItem("logica_instructor_name", myRow.name);
        localStorage.setItem("logica_instructor_position", myRow.job_title);
        if (myRow.tenant_id) {
          localStorage.setItem("logica_tenant_id", myRow.tenant_id);
        }
      }
    } catch (err: any) {
      const msg = String(err?.message || "");
      if (/403|본부\(HQ\) 소속/.test(msg)) {
        alert("🏢 본부(HQ) 임직원 전용 워크스페이스입니다.");
        await logout();
      } else if (/401|만료|로그인/.test(msg)) {
        setSessionExpired(true);
      }
    }
  }, [logout]);

  const refreshCompanySettings = useCallback(async () => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { settings: HqCompanySettings };
      }>("/api/hq/settings");
      if (res.data?.settings) {
        setCompanySettings(res.data.settings);
      }
    } catch {
      // ignore offline/unauth
    }
  }, []);

  const refreshApprovalBadge = useCallback(async () => {
    try {
      const res = await hqFetch<{
        success: boolean;
        schemaMissing: boolean;
        data: {
          myPendingCount: number;
          docs?: HqApprovalDoc[];
          notifications?: HqWorkflowNotificationItem[];
          unreadNotificationCount?: number;
          canViewCompanyArchive?: boolean;
          canDeleteCompanyDoc?: boolean;
        };
      }>("/api/hq/approvals");
      if (res.schemaMissing) setSchemaMissing(true);
      const nextCount = Number(res.data?.myPendingCount || 0);
      const prevCount = lastPendingCountRef.current;
      lastPendingCountRef.current = nextCount;
      setPendingApprovalCount(nextCount);

      const notifs = Array.isArray(res.data?.notifications)
        ? res.data.notifications
        : [];
      setWorkflowNotifications(notifs);

      // 1) 신규 상단 알림(참조 도착·승인요청·승인완료·반려·댓글) 실시간 토스트 및 벨 활성화
      if (seenWorkflowNotifIdsRef.current === null) {
        seenWorkflowNotifIdsRef.current = new Set(notifs.map((n) => n.id));
      } else {
        const newlyArrived = notifs.filter(
          (n) => !n.read_at && !seenWorkflowNotifIdsRef.current?.has(n.id)
        );
        notifs.forEach((n) => seenWorkflowNotifIdsRef.current?.add(n.id));

        if (newlyArrived.length > 0) {
          setNewApprovalArrivedCount((c) => c + newlyArrived.length);
          setApprovalAlertActive(true);
          newlyArrived.slice(0, 2).forEach((n) => {
            const prefix =
              n.kind === "CC_REQUESTED"
                ? "🔔 [참조 · 승인요청]"
                : n.kind === "CC_COMPLETED"
                  ? "📌 [참조 · 승인완료]"
                  : n.kind === "APPROVAL_TURN"
                    ? "✍️ [승인 요청]"
                    : n.kind === "DOC_APPROVED"
                      ? "✅ [승인 완료]"
                      : n.kind === "DOC_REJECTED"
                        ? "↩️ [문서 반려]"
                        : "💬 [문서 댓글]";
            toast.info(`${prefix} ${n.message}`, { autoClose: 5500 });
          });
        }
      }

      // 2) 기존 결재 대기 건수 증가 감지 보조
      if (prevCount !== null && nextCount > prevCount) {
        const added = nextCount - prevCount;
        setApprovalAlertActive(true);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("hq:approval-incoming", {
              detail: { added, total: nextCount },
            })
          );
        }
      } else if (nextCount === 0 && notifs.every((n) => Boolean(n.read_at))) {
        setApprovalAlertActive(false);
        setNewApprovalArrivedCount(0);
      }

      // 3) 열려 있는 내 문서함(/hq/approvals) 및 상세 모달에 실시간 문서 목록 동기화 브로드캐스트
      const docsList = Array.isArray(res.data?.docs) ? res.data.docs : [];
      const sig = JSON.stringify({
        p: nextCount,
        d: docsList.map((d) => [
          d.approval_id,
          d.status,
          d.current_step_order,
          d.updated_at,
          d.workflow_meta?.comments?.length || 0,
        ]),
        n: notifs.map((n) => [n.id, Boolean(n.read_at)]),
      });
      if (sig !== lastApprovalsSigRef.current) {
        lastApprovalsSigRef.current = sig;
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("hq:approvals-remote-sync", {
              detail: res.data,
            })
          );
        }
      }
    } catch {
      // ignore badge fetch errors when offline/unauth
    }
  }, []);

  const unreadWorkflowNotifCount = useMemo(
    () => workflowNotifications.filter((n) => !n.read_at).length,
    [workflowNotifications]
  );

  const markWorkflowNotificationsRead = useCallback(
    async (opts?: {
      all?: boolean;
      notificationId?: string;
      approvalId?: string;
    }) => {
      const nowIso = new Date().toISOString();
      setWorkflowNotifications((prev) =>
        prev.map((n) => {
          if (n.read_at) return n;
          if (
            opts?.all ||
            (opts?.notificationId && n.id === opts.notificationId) ||
            (opts?.approvalId && n.approval_id === opts.approvalId)
          ) {
            return { ...n, read_at: nowIso };
          }
          return n;
        })
      );
      if (opts?.all) {
        setApprovalAlertActive(false);
        setNewApprovalArrivedCount(0);
      }
      try {
        await hqFetch("/api/hq/workflows", {
          method: "POST",
          body: {
            action: "MARK_NOTIFICATIONS_READ",
            all: Boolean(opts?.all),
            notification_id: opts?.notificationId,
            approval_id: opts?.approvalId,
          },
        });
      } catch {
        // ignore
      }
    },
    []
  );

  const dismissApprovalAlert = useCallback(() => {
    setApprovalAlertActive(false);
    setNewApprovalArrivedCount(0);
  }, []);

  const refreshMeetings = useCallback(async () => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings");
      const list = Array.isArray(res.data?.meetings) ? res.data.meetings : [];
      const nextSig = JSON.stringify(list);
      if (nextSig !== lastMeetingsJsonRef.current) {
        lastMeetingsJsonRef.current = nextSig;
        setMeetings(list);
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("hq:meetings-remote-sync", {
              detail: { meetings: list },
            })
          );
        }
      }
    } catch {
      // ignore offline/unauth
    }
  }, []);

  const dismissMeetingAlert = useCallback(() => {
    setMeetingAlertActive(false);
  }, []);

  // 내 7일 이내 예정 미팅 미응답/일시변경 건수 계산 및 실시간 토스트 알림 감지
  useEffect(() => {
    if (!me) {
      setPendingMeetingAlertCount(0);
      setMeetingAlertActive(false);
      return;
    }

    const evaluateMeetingAlerts = () => {
      const { entries, unrespondedCount, scheduleChangedCount } =
        selectUpcoming7DayMeetingsForMe(meetings, me, Date.now());
      const nextTotal = unrespondedCount + scheduleChangedCount;
      setPendingMeetingAlertCount(nextTotal);

      const activeKeys = entries
        .filter((e) => e.needsScheduleReconfirm || e.needsInitialRsvp)
        .map((e) => ({
          key: `${e.meeting.id}:v${e.meeting.schedule_version || 1}:${
            e.needsScheduleReconfirm ? "chg" : "new"
          }`,
          entry: e,
        }));

      if (seenMeetingAlertsRef.current === null) {
        // 최초 부트 시점에는 현재 대기 목록만 기준점으로 등록
        seenMeetingAlertsRef.current = new Set(activeKeys.map((x) => x.key));
        return;
      }

      let newlyDetected = false;
      activeKeys.forEach(({ key, entry }) => {
        if (!seenMeetingAlertsRef.current?.has(key)) {
          seenMeetingAlertsRef.current?.add(key);
          newlyDetected = true;
          const schedStr = formatShortMeetingSchedule(
            entry.meeting.start_at,
            entry.meeting.end_at
          );
          if (entry.needsScheduleReconfirm) {
            toast.warning(
              `🔄 미팅 일시가 변경되었습니다: 「${entry.meeting.title}」 (${schedStr})`,
              { autoClose: 6000 }
            );
          } else if (entry.needsInitialRsvp) {
            toast.info(
              `📅 새 미팅 참석 확인 요청: 「${entry.meeting.title}」 (${schedStr})`,
              { autoClose: 6000 }
            );
          }
        }
      });

      if (newlyDetected) {
        setMeetingAlertActive(true);
      } else if (nextTotal === 0) {
        setMeetingAlertActive(false);
      }
    };

    evaluateMeetingAlerts();
    // 날짜가 자정을 넘겨 D-7 이내로 진입하거나 회의 시작 시각이 지날 때도 30초 내 반영
    const clockTimer = window.setInterval(evaluateMeetingAlerts, 30_000);
    return () => window.clearInterval(clockTimer);
  }, [meetings, me]);

  const refreshAttendanceState = useCallback(async () => {
    try {
      const res = await hqFetch<{
        success: boolean;
        schemaMissing: boolean;
        data: {
          myToday: HqAttendanceRecord | null;
          myWeeklyMinutes: number;
        };
      }>("/api/hq/attendance");
      if (res.schemaMissing) setSchemaMissing(true);
      setMyTodayAttendance(res.data?.myToday || null);
      setMyWeeklyMinutes(Number(res.data?.myWeeklyMinutes || 0));
    } catch {
      // ignore
    }
  }, []);

  const refreshContractBadge = useCallback(async () => {
    try {
      const res = await hqFetch<{
        success: boolean;
        schemaMissing: boolean;
        data: { myUnsignedCount: number };
      }>("/api/hq/contracts");
      if (res.schemaMissing) setSchemaMissing(true);
      setUnsignedContractCount(Number(res.data?.myUnsignedCount || 0));
    } catch {
      // ignore
    }
  }, []);

  const quickCheckIn = useCallback(
    async (workMode: HqWorkMode = "OFFICE", locationNote?: string) => {
      await hqFetch("/api/hq/attendance", {
        method: "POST",
        body: {
          action: "CHECK_IN",
          work_mode: workMode,
          location_note: locationNote,
        },
      });
      await refreshAttendanceState();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new CustomEvent("hq:attendance-updated"));
      }
    },
    [refreshAttendanceState]
  );

  const quickCheckOut = useCallback(async () => {
    await hqFetch("/api/hq/attendance", {
      method: "POST",
      body: { action: "CHECK_OUT" },
    });
    await refreshAttendanceState();
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent("hq:attendance-updated"));
    }
  }, [refreshAttendanceState]);

  const refreshPermissions = useCallback(async () => {
    if (!(await hasSupabaseSession())) {
      setContestAccess(null);
      setCanAccessAnalytics(false);
      setSessionExpired(true);
      return;
    }
    setSessionExpired(false);
    fetchContestAccess().then(setContestAccess);
    supabase
      .rpc("has_hq_permission", { p_permission: "admission_analytics" })
      .then(({ data }) => setCanAccessAnalytics(data === true));
    supabase
      .rpc("is_hq_admin")
      .then(({ data }) => {
        if (data === true) setIsHqAdmin(true);
      });
  }, []);

  const refreshChatUnread = useCallback(async () => {
    const uid = instId || localStorage.getItem("logica_instructor_id") || "";
    if (!uid) return;
    try {
      let myRooms: Array<{ room_id: string; last_read_at?: string | null }> = [];
      let msgs: Array<{
        room_id: string;
        sender_id: string;
        content?: string | null;
        created_at: string;
      }> = [];

      if (await hasValidSupabaseUserSession()) {
        const { data: roomData, error: roomErr } = await supabase
          .from("internal_chat_member")
          .select("room_id, last_read_at")
          .eq("instructor_id", uid)
          .or("is_active.eq.true,is_active.is.null");

        if (!roomErr) {
          myRooms = (roomData || []) as any[];
          if (myRooms.length > 0) {
            const roomIds = myRooms.map((r) => r.room_id);
            const { data: msgData } = await supabase
              .from("internal_chat_message")
              .select("room_id, sender_id, content, created_at")
              .in("room_id", roomIds)
              .neq("sender_id", uid)
              .order("created_at", { ascending: false })
              .limit(300);
            msgs = (msgData || []) as any[];
          }
        } else {
          const srv = await hqFetch<{
            success: boolean;
            data?: { memberRows?: any[]; msgsData?: any[] };
          }>("/api/hq/messenger", {
            method: "POST",
            body: { action: "LIST_ROOMS" },
          }).catch(() => null);
          myRooms = srv?.data?.memberRows || [];
          msgs = (srv?.data?.msgsData || []).filter(
            (m: any) => String(m.sender_id) !== String(uid)
          );
        }
      } else {
        const srv = await hqFetch<{
          success: boolean;
          data?: { memberRows?: any[]; msgsData?: any[] };
        }>("/api/hq/messenger", {
          method: "POST",
          body: { action: "LIST_ROOMS" },
        }).catch(() => null);
        if (!srv?.success || !srv.data) return;
        myRooms = srv.data.memberRows || [];
        msgs = (srv.data.msgsData || []).filter(
          (m: any) => String(m.sender_id) !== String(uid)
        );
      }

      if (myRooms.length === 0) {
        setUnreadChatCount(0);
        return;
      }

      const readMap = new Map<string, number>();
      myRooms.forEach((r: any) => {
        readMap.set(
          String(r.room_id),
          new Date(r.last_read_at || "1970-01-01T00:00:00Z").getTime()
        );
      });

      let unread = 0;
      (msgs || []).forEach((m: any) => {
        if (String(m.content || "").startsWith("[SYSTEM]")) return;
        const lastRead = readMap.get(String(m.room_id)) || 0;
        if (new Date(m.created_at).getTime() > lastRead) unread++;
      });
      setUnreadChatCount(unread);
    } catch {
      // ignore
    }
  }, [instId]);

  useEffect(() => {
    let mounted = true;

    const boot = async () => {
      let {
        data: { session },
      } = await supabase.auth.getSession();

      if (!session?.access_token) {
        const refreshed = await supabase.auth
          .refreshSession()
          .catch(() => ({ data: { session: null } }));
        if (refreshed?.data?.session?.access_token) {
          session = refreshed.data.session;
        }
      }

      let uid =
        session?.user?.id || localStorage.getItem("logica_instructor_id") || "";
      if (!uid) {
        router.replace(hqHref("/hq/login"));
        return;
      }

      if (session?.access_token) {
        void syncServerSessionCookies(session.access_token);
        localStorage.setItem("logica_instructor_id", session.user.id);
        uid = session.user.id;
      }

      if (!mounted) return;
      setInstId(uid);

      await Promise.all([
        refreshMembers(),
        refreshCompanySettings(),
        refreshApprovalBadge(),
        refreshMeetings(),
        refreshAttendanceState(),
        refreshContractBadge(),
        refreshPermissions(),
      ]);

      if (mounted) setIsBooting(false);
    };

    boot();
    return () => {
      mounted = false;
    };
  }, [
    hqHref,
    router,
    refreshMembers,
    refreshCompanySettings,
    refreshApprovalBadge,
    refreshMeetings,
    refreshAttendanceState,
    refreshContractBadge,
    refreshPermissions,
  ]);

  useEffect(() => {
    if (!instId) return;
    refreshChatUnread();

    const unsubMsg = subscribePostgresChanges(
      { table: "internal_chat_message", events: ["INSERT", "DELETE"] },
      () => {
        refreshChatUnread();
      }
    );

    const unsubChatMember = subscribePostgresChanges(
      { table: "internal_chat_member", events: ["INSERT", "UPDATE", "DELETE"] },
      () => {
        refreshChatUnread();
      }
    );

    const onApprovalChange = () => {
      refreshApprovalBadge();
      refreshMembers();
      refreshAttendanceState();
    };
    const onAttendanceChange = () => {
      refreshAttendanceState();
    };
    const onContractChange = () => {
      refreshContractBadge();
      refreshMembers();
    };
    const onLocalMeetingsChange = () => {
      refreshMeetings();
    };

    window.addEventListener("hq:approval-updated", onApprovalChange);
    window.addEventListener("hq:attendance-updated", onAttendanceChange);
    window.addEventListener("hq:contract-updated", onContractChange);
    window.addEventListener("hq:meetings-updated", onLocalMeetingsChange);

    // =====================================================================
    // 결재 문서 실시간 감지: Supabase Realtime(결재 단계/문서 변경) + 30초 폴링 + 탭 복귀 즉시 갱신
    // =====================================================================
    let approvalDebounce: ReturnType<typeof setTimeout> | null = null;
    const scheduleApprovalRefresh = () => {
      if (approvalDebounce) clearTimeout(approvalDebounce);
      approvalDebounce = setTimeout(() => {
        approvalDebounce = null;
        refreshApprovalBadge();
      }, 700);
    };

    const unsubApprovalStep = subscribePostgresChanges(
      { table: "hq_approval_step", events: ["INSERT", "UPDATE", "DELETE"] },
      () => {
        scheduleApprovalRefresh();
      }
    );
    const unsubApprovalDoc = subscribePostgresChanges(
      { table: "hq_approval_doc", events: ["INSERT", "UPDATE", "DELETE"] },
      () => scheduleApprovalRefresh()
    );

    // =====================================================================
    // 미팅(일정 변경·새 초대·RSVP) 및 워크플로우 메타(참조·댓글·알림) 실시간 감지
    // =====================================================================
    let meetingsDebounce: ReturnType<typeof setTimeout> | null = null;
    const scheduleMeetingsRefresh = () => {
      if (meetingsDebounce) clearTimeout(meetingsDebounce);
      meetingsDebounce = setTimeout(() => {
        meetingsDebounce = null;
        refreshMeetings();
      }, 300);
    };

    const unsubMeetingsBroadcast = subscribeHqMeetingsBroadcast(() => {
      scheduleMeetingsRefresh();
    });

    const unsubKvSettings = subscribePostgresChanges(
      { table: "hq_company_settings", events: ["INSERT", "UPDATE"] },
      (payload) => {
        const row: any = payload.new || {};
        const sk = String(row.setting_key || "");
        if (!sk || sk === "HQ_MEETINGS" || sk.endsWith(":HQ_MEETINGS")) {
          scheduleMeetingsRefresh();
        }
        if (!sk || sk === "WORKFLOW_META" || sk.endsWith(":WORKFLOW_META")) {
          scheduleApprovalRefresh();
        }
      }
    );

    const approvalPollTimer = window.setInterval(() => {
      if (document.visibilityState === "visible") {
        refreshApprovalBadge();
      }
    }, 10_000);

    const meetingsPollTimer = window.setInterval(() => {
      if (document.visibilityState !== "hidden") {
        refreshMeetings();
      }
    }, 15_000);

    const onVisibleAgain = () => {
      if (document.visibilityState === "visible") {
        scheduleApprovalRefresh();
        scheduleMeetingsRefresh();
      }
    };
    document.addEventListener("visibilitychange", onVisibleAgain);
    window.addEventListener("focus", onVisibleAgain);

    return () => {
      unsubMsg();
      unsubChatMember();
      unsubApprovalStep();
      unsubApprovalDoc();
      unsubMeetingsBroadcast();
      unsubKvSettings();
      if (approvalDebounce) clearTimeout(approvalDebounce);
      if (meetingsDebounce) clearTimeout(meetingsDebounce);
      window.clearInterval(approvalPollTimer);
      window.clearInterval(meetingsPollTimer);
      document.removeEventListener("visibilitychange", onVisibleAgain);
      window.removeEventListener("focus", onVisibleAgain);
      window.removeEventListener("hq:approval-updated", onApprovalChange);
      window.removeEventListener("hq:attendance-updated", onAttendanceChange);
      window.removeEventListener("hq:contract-updated", onContractChange);
      window.removeEventListener("hq:meetings-updated", onLocalMeetingsChange);
    };
  }, [
    instId,
    refreshChatUnread,
    refreshApprovalBadge,
    refreshMeetings,
    refreshMembers,
    refreshAttendanceState,
    refreshContractBadge,
  ]);

  // 로그인 설정의 PC/모바일 자동 로그아웃 주기 만료 체크
  useEffect(() => {
    if (!instId) return;
    const checkExpiry = () => {
      const expStr = localStorage.getItem("hq_session_expires_at");
      if (expStr && Number(expStr) > 0 && Date.now() > Number(expStr)) {
        logout();
      }
    };
    checkExpiry();
    const timer = window.setInterval(checkExpiry, 60000);
    return () => window.clearInterval(timer);
  }, [instId, logout]);

  const myPermissions = useMemo(
    () =>
      resolveMemberPermissions({
        member: me,
        rawSettings: companySettings.extra_settings?.permission_settings,
        isDbHqAdmin: isHqAdmin,
        canAccessAnalyticsRpc: canAccessAnalytics,
        hasContestAccess: Boolean(contestAccess),
      }),
    [
      me,
      companySettings.extra_settings?.permission_settings,
      isHqAdmin,
      canAccessAnalytics,
      contestAccess,
    ]
  );

  const effectiveIsDevSuperAdmin =
    isDevSuperAdmin ||
    me?.rank_code === "SUPER_ADMIN" ||
    (me?.rank_level ?? 0) >= 6;
  const effectiveIsHqAdmin =
    effectiveIsDevSuperAdmin || isHqAdmin || myPermissions.isSuperAdmin;
  const effectiveIsHrManager =
    isHrManager ||
    effectiveIsHqAdmin ||
    Boolean(
      myPermissions.effectivePermissions["hr.employment_manage"] ||
        myPermissions.effectivePermissions["payroll.run"] ||
        myPermissions.effectivePermissions["company.basic_manage"] ||
        myPermissions.effectivePermissions["permission.manage"]
    );

  const enabledModules = companySettings.extra_settings?.enabled_modules;

  const canAccessMenu = useCallback(
    (canonicalPath: string) => {
      // Lv.6 최고관리자(유령 계정 포함)는 비활성 모듈·세부 권한 제약 없이 모든 메뉴 열람 허용
      if (effectiveIsDevSuperAdmin) {
        return true;
      }
      if (
        canonicalPath.startsWith("/hq/publishing") &&
        enabledModules?.publishing === false
      ) {
        return false;
      }
      if (
        canonicalPath.startsWith("/hq/manuscript-review") ||
        canonicalPath.startsWith("/hq/board-preview")
      ) {
        if (isExternalHq) return false;
        if (enabledModules?.editorial === false) return false;
        return myPermissions.canAccessRoute("/hq/editorial");
      }
      if (
        canonicalPath.startsWith("/hq/editorial") &&
        enabledModules?.editorial === false
      ) {
        return false;
      }
      if (
        canonicalPath.startsWith("/hq/analytics") &&
        enabledModules?.analytics === false
      ) {
        return false;
      }
      if (
        canonicalPath.startsWith("/hq/contest-db") &&
        enabledModules?.contest_db === false
      ) {
        return false;
      }
      if (canonicalPath.startsWith("/hq/tenants")) {
        return effectiveIsDevSuperAdmin;
      }
      return myPermissions.canAccessRoute(canonicalPath);
    },
    [enabledModules, effectiveIsDevSuperAdmin, isExternalHq, myPermissions]
  );

  const switchWorkspace = useCallback(
    async (tenantId: string | null, tenantName?: string | null) => {
      setHqWorkspaceOverride(tenantId, tenantName);
      lastPendingCountRef.current = null;
      lastApprovalsSigRef.current = "";
      seenWorkflowNotifIdsRef.current = null;
      setIsBooting(true);
      try {
        await Promise.all([
          refreshMembers(),
          refreshCompanySettings(),
          refreshApprovalBadge(),
          refreshMeetings(),
          refreshAttendanceState(),
          refreshContractBadge(),
          refreshPermissions(),
        ]);
      } finally {
        setIsBooting(false);
      }
    },
    [
      refreshApprovalBadge,
      refreshAttendanceState,
      refreshCompanySettings,
      refreshContractBadge,
      refreshMeetings,
      refreshMembers,
      refreshPermissions,
    ]
  );

  const hasHqPerm = useCallback(
    (permKey: string) =>
      effectiveIsHqAdmin || Boolean(myPermissions.effectivePermissions[permKey]),
    [effectiveIsHqAdmin, myPermissions]
  );

  const canAccessTargetPerm = useCallback(
    (
      permKey: string,
      target: MemberPermissionSubject | null | undefined
    ): boolean => {
      if (!target) return false;
      if (effectiveIsHqAdmin) return true;
      return myPermissions.canAccessTargetMember(
        permKey,
        target,
        companySettings.extra_settings?.org_chart_nodes
      );
    },
    [
      companySettings.extra_settings?.org_chart_nodes,
      effectiveIsHqAdmin,
      myPermissions,
    ]
  );

  // 지정 출·퇴근 시각 도래 시 자동 근무 시작·퇴근 상태가 즉시 반영되도록 1분 주기 동기화 (유령 구성원 제외)
  useEffect(() => {
    if (!me?.instructor_id || me?.is_ghost) return;
    const timer = setInterval(() => {
      refreshAttendanceState();
    }, 60_000);
    return () => clearInterval(timer);
  }, [me?.instructor_id, me?.is_ghost, refreshAttendanceState]);

  const openSettingsModal = useCallback(
    (initialTab?: string) => {
      if (onOpenSettings) {
        onOpenSettings(initialTab);
      } else {
        router.push(
          hqHref(
            initialTab ? `/hq/settings?tab=${initialTab}` : "/hq/settings"
          )
        );
      }
    },
    [hqHref, onOpenSettings, router]
  );

  return (
    <HqShellContext.Provider
      value={{
        instId,
        me,
        members,
        ghostMembers,
        pendingMembers,
        canApproveSignup:
          effectiveIsDevSuperAdmin || (canApproveSignup && effectiveIsHqAdmin),
        companySettings,
        workspaceTenantId,
        workspaceTenantName,
        isExternalHq,
        isWorkspaceSwitched,
        switchWorkspace,
        isDevSuperAdmin: effectiveIsDevSuperAdmin,
        isHrManager: effectiveIsHrManager,
        isHqAdmin: effectiveIsHqAdmin,
        canAccessAnalytics:
          effectiveIsDevSuperAdmin ||
          canAccessAnalytics ||
          myPermissions.canAccessRoute("/hq/analytics"),
        contestAccess,
        myPermissions,
        canAccessMenu,
        hasHqPerm,
        canAccessTargetPerm,
        pendingApprovalCount,
        approvalAlertActive,
        newApprovalArrivedCount,
        dismissApprovalAlert,
        workflowNotifications,
        unreadWorkflowNotifCount,
        markWorkflowNotificationsRead,
        meetings,
        pendingMeetingAlertCount,
        meetingAlertActive,
        dismissMeetingAlert,
        refreshMeetings,
        unsignedContractCount,
        unreadChatCount,
        myTodayAttendance,
        myWeeklyMinutes,
        schemaMissing,
        sessionExpired,
        isBooting,
        sidebarCollapsed,
        toggleSidebar,
        chatDrawerOpen,
        openChatDrawer,
        closeChatDrawer,
        toggleChatDrawer,
        refreshMembers,
        refreshCompanySettings,
        refreshApprovalBadge,
        refreshAttendanceState,
        refreshContractBadge,
        refreshPermissions,
        refreshChatUnread,
        quickCheckIn,
        quickCheckOut,
        openProfileModal: onOpenProfile,
        openSettingsModal,
        logout,
      }}
    >
      {children}
    </HqShellContext.Provider>
  );
}
