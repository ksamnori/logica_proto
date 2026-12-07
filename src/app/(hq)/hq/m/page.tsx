// src/app/(hq)/hq/m/page.tsx
"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import {
  ensureServiceWorkerAndSubscribe,
  isWebPushSupportedInBrowser,
} from "@/components/common/DesktopPushManager";
import { useHqShell } from "@/components/hq/HqShellContext";
import HqMobileApprovalsTab from "@/components/hq/mobile/HqMobileApprovalsTab";
import HqMobileCalendarTab, {
  type CalendarSubView,
} from "@/components/hq/mobile/HqMobileCalendarTab";
import HqMobileHomeTab, {
  type MobileQuickAction,
} from "@/components/hq/mobile/HqMobileHomeTab";
import HqMobileLeaveExpenseTab, {
  type LeaveExpenseSubMode,
} from "@/components/hq/mobile/HqMobileLeaveExpenseTab";
import HqMobileMessengerTab from "@/components/hq/mobile/HqMobileMessengerTab";
import { hqFetch, resolveStoragePublicUrl } from "@/lib/hq/clientApi";
import {
  dismissDeliveredChatRoomNotifications,
  dismissDeliveredTestNotifications,
  exitHqAndroidApp,
  type HqForegroundPushBanner,
  type HqPushNavigationPayload,
  isAndroidMobileBrowser,
  isHqAndroidApk,
  isHqAppActivelyVisible,
  mountHqAndroidBridge,
  syncSavedFcmTokenToServer,
  unregisterHqAndroidPushOnLogout,
} from "@/lib/hq/hqAndroidBridge";
import { consumeTopHqOverlayBack } from "@/lib/hq/overlayBackStack";
import { supabase } from "@/lib/supabase";
import { useHqHref } from "@/lib/hq/hqRoutes";

type MobileTabKey =
  | "HOME"
  | "APPROVALS"
  | "LEAVE_EXPENSE"
  | "CALENDAR"
  | "MESSENGER";

const TAB_HEADER_TITLES: Record<MobileTabKey, string> = {
  HOME: "팀플로우 모바일 홈",
  APPROVALS: "전자결재 · 워크플로우",
  LEAVE_EXPENSE: "내 휴가 · 경비 정산",
  CALENDAR: "통합 일정 · 미팅·회의",
  MESSENGER: "사내 메신저",
};

interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform: string }>;
}

const MOBILE_FONT_SCALE_STORAGE_KEY = "hq_mobile_font_scale";

const MOBILE_FONT_SCALE_OPTIONS: Array<{
  scale: number;
  label: string;
  desc: string;
}> = [
  { scale: 0.76, label: "아주 작게", desc: "최대한 많은 정보를 한 화면에 표시 (76%)" },
  { scale: 0.84, label: "작게", desc: "컴팩트하고 깔끔한 밀도 (84%)" },
  { scale: 0.92, label: "조금 작게", desc: "기본보다 약간 작게 (92%)" },
  { scale: 1.0, label: "기본", desc: "권장 표준 글자 크기 (100%)" },
  { scale: 1.08, label: "조금 크게", desc: "편안하게 읽히는 크기 (108%)" },
  { scale: 1.16, label: "크게", desc: "또렷하고 시원한 글자 (116%)" },
  { scale: 1.24, label: "아주 크게", desc: "큰 글씨 가독성 우선 모드 (124%)" },
];

function clampMobileFontScale(raw: number): number {
  if (!Number.isFinite(raw)) return 1.0;
  return Math.min(1.3, Math.max(0.72, Math.round(raw * 100) / 100));
}

export default function HqMobileWorkspacePage() {
  const router = useRouter();
  const hqHref = useHqHref();
  const {
    me,
    companySettings,
    pendingApprovalCount,
    approvalAlertActive,
    unreadChatCount,
    openProfileModal,
    refreshMembers,
    logout,
  } = useHqShell();

  const [activeTab, setActiveTab] = useState<MobileTabKey>("HOME");
  const [navLaunchId, setNavLaunchId] = useState(0);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);
  const [settingsMenuOpen, setSettingsMenuOpen] = useState(false);

  // 우상단 설정(⚙️) 전용 서브 모달 상태
  const [awayModalOpen, setAwayModalOpen] = useState(false);
  const [pushPrefsModalOpen, setPushPrefsModalOpen] = useState(false);
  const [autoReplyModalOpen, setAutoReplyModalOpen] = useState(false);
  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [fontModalOpen, setFontModalOpen] = useState(false);
  const [installModalOpen, setInstallModalOpen] = useState(false);
  const [settingsSaving, setSettingsSaving] = useState(false);

  // 모바일 화면 글자 크기 배율 (기본 1.00, 기기별 localStorage 즉시 유지)
  const [fontScale, setFontScale] = useState<number>(1.0);

  // PWA 원클릭 웹앱 설치 상태 (파일 다운로드 없는 간편 설치)
  const [deferredInstallPrompt, setDeferredInstallPrompt] =
    useState<BeforeInstallPromptEvent | null>(null);
  const [isStandalonePwa, setIsStandalonePwa] = useState(false);
  const [isIosDevice, setIsIosDevice] = useState(false);
  const [installBannerDismissed, setInstallBannerDismissed] = useState(false);
  const [webPushSubscribed, setWebPushSubscribed] = useState(false);

  // 1) 부재중 설정 폼
  const [awayForm, setAwayForm] = useState({
    away_active: false,
    away_reason: "회의 중",
    away_until: "",
  });

  // 2) 푸시 알림 구분 설정 (메신저 푸시 vs 그 외 업무 푸시)
  const [pushPrefs, setPushPrefs] = useState({
    messenger_push_enabled: true,
    other_push_enabled: true,
  });

  // 3) 메신저 근무시간 · 자동응답 설정 폼
  const [autoReplyForm, setAutoReplyForm] = useState({
    auto_reply_active: false,
    chat_allow_start: "09:00",
    chat_allow_end: "18:00",
    auto_reply_message:
      "현재 업무 외 시간이거나 부재중입니다. 확인 후 답변드리겠습니다.",
  });

  // 4) 로그인 비밀번호 변경 폼
  const [pwForm, setPwForm] = useState({
    password: "",
    confirm: "",
  });

  // 탭 간 빠른 실행 초기 상태
  const [openApprovalCreate, setOpenApprovalCreate] = useState(false);
  const [leaveExpenseMode, setLeaveExpenseMode] =
    useState<LeaveExpenseSubMode>("LEAVE");
  const [leaveExpenseSheet, setLeaveExpenseSheet] = useState<
    "LEAVE_CREATE" | "EXPENSE_CAMERA" | null
  >(null);
  const [calendarSubView, setCalendarSubView] =
    useState<CalendarSubView>("CALENDAR");
  const [openAiRecorder, setOpenAiRecorder] = useState(false);
  const [messengerSubTab, setMessengerSubTab] = useState<"new" | "list">("list");
  const [isChatRoomOpen, setIsChatRoomOpen] = useState(false);
  const [activeChatRoomId, setActiveChatRoomId] = useState<string | null>(null);
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);
  const [pwaExitToastOpen, setPwaExitToastOpen] = useState(false);
  const [pendingChatRoom, setPendingChatRoom] = useState<{
    roomId: string;
    roomName?: string;
    seq: number;
  } | null>(null);

  // Android 하이브리드 앱(APK) 런타임 · 푸시 알림 상태
  const [inAndroidApk, setInAndroidApk] = useState(false);
  const [inAndroidWeb, setInAndroidWeb] = useState(false);
  const [fgPushBanner, setFgPushBanner] =
    useState<HqForegroundPushBanner | null>(null);
  const [pushModalOpen, setPushModalOpen] = useState(false);
  const [pushStatusLoading, setPushStatusLoading] = useState(false);
  const [pushStatusInfo, setPushStatusInfo] = useState<{
    fcm_configured: boolean;
    project_id: string | null;
    my_device_count: number;
    my_devices: Array<{
      device_label: string;
      updated_at: string;
      token_tail: string;
    }>;
  } | null>(null);
  const [pushActionMsg, setPushActionMsg] = useState<string | null>(null);
  const fgBannerTimerRef = useRef<number | null>(null);
  const guardArmedRef = useRef<boolean>(false);
  const pwaExitArmedRef = useRef<boolean>(false);
  const pwaExitTimerRef = useRef<number | null>(null);
  const allowPwaExitRef = useRef<boolean>(false);
  const armSingleGuardRef = useRef<(() => void) | null>(null);

  const companyLogoUrl = resolveStoragePublicUrl(
    companySettings?.logo_image_url
  );
  const myAvatarUrl = resolveStoragePublicUrl(me?.profile_image_url);

  const handleQuickAction = useCallback((action: MobileQuickAction) => {
    setNavLaunchId((n) => n + 1);
    switch (action) {
      case "OPEN_APPROVALS":
        setOpenApprovalCreate(false);
        setActiveTab("APPROVALS");
        break;
      case "NEW_APPROVAL":
        setOpenApprovalCreate(true);
        setActiveTab("APPROVALS");
        break;
      case "REQUEST_LEAVE":
        setLeaveExpenseMode("LEAVE");
        setLeaveExpenseSheet("LEAVE_CREATE");
        setActiveTab("LEAVE_EXPENSE");
        break;
      case "SNAP_EXPENSE":
        setLeaveExpenseMode("EXPENSE");
        setLeaveExpenseSheet("EXPENSE_CAMERA");
        setActiveTab("LEAVE_EXPENSE");
        break;
      case "OPEN_CALENDAR":
        setCalendarSubView("CALENDAR");
        setOpenAiRecorder(false);
        setActiveTab("CALENDAR");
        break;
      case "OPEN_MEETINGS":
        setCalendarSubView("MEETINGS");
        setOpenAiRecorder(false);
        setActiveTab("CALENDAR");
        break;
      case "START_AI_RECORD":
        setCalendarSubView("MEETINGS");
        setOpenAiRecorder(true);
        setActiveTab("CALENDAR");
        break;
      case "OPEN_MESSENGER":
        setMessengerSubTab("list");
        setActiveTab("MESSENGER");
        break;
    }
  }, []);

  const navigateByPushPayload = useCallback(
    (payload: HqPushNavigationPayload) => {
      setFgPushBanner(null);
      setNavLaunchId((n) => n + 1);
      const tab = String(payload?.targetTab || "").toUpperCase();
      if (tab === "APPROVALS") {
        setOpenApprovalCreate(false);
        setActiveTab("APPROVALS");
        return;
      }
      if (tab === "LEAVE_EXPENSE") {
        setLeaveExpenseSheet(null);
        setActiveTab("LEAVE_EXPENSE");
        return;
      }
      if (tab === "CALENDAR" || tab === "MEETINGS") {
        setCalendarSubView(
          tab === "MEETINGS" || payload?.subView === "MEETINGS"
            ? "MEETINGS"
            : "CALENDAR"
        );
        setOpenAiRecorder(false);
        setActiveTab("CALENDAR");
        return;
      }
      if (tab === "MESSENGER") {
        setMessengerSubTab("list");
        setActiveTab("MESSENGER");
        if (payload?.roomId) {
          setPendingChatRoom({
            roomId: String(payload.roomId),
            roomName: payload.roomName ? String(payload.roomName) : undefined,
            seq: Date.now(),
          });
        }
        return;
      }
      setActiveTab("HOME");
    },
    []
  );

  const loadPushStatus = useCallback(async () => {
    setPushStatusLoading(true);
    setPushActionMsg(null);
    try {
      await syncSavedFcmTokenToServer();
      const res = await hqFetch<{
        success: boolean;
        data: {
          fcm_configured: boolean;
          project_id: string | null;
          my_device_count: number;
          my_devices: Array<{
            device_label: string;
            updated_at: string;
            token_tail: string;
          }>;
          push_prefs?: {
            messenger_push_enabled: boolean;
            other_push_enabled: boolean;
          };
        };
      }>("/api/hq/push");
      if (res?.data) {
        setPushStatusInfo(res.data);
        if (res.data.push_prefs) {
          setPushPrefs({
            messenger_push_enabled:
              res.data.push_prefs.messenger_push_enabled !== false,
            other_push_enabled:
              res.data.push_prefs.other_push_enabled !== false,
          });
        }
      }
    } catch (err: unknown) {
      setPushActionMsg(
        err instanceof Error ? err.message : "푸시 상태를 불러오지 못했습니다."
      );
    } finally {
      setPushStatusLoading(false);
    }
  }, []);

  const handleSendTestPush = async () => {
    setPushStatusLoading(true);
    setPushActionMsg(null);
    try {
      await syncSavedFcmTokenToServer();
      const res = await hqFetch<{
        success: boolean;
        data: { sentCount: number };
      }>("/api/hq/push", {
        method: "POST",
        body: { action: "TEST_PUSH" },
      });
      const sentCnt = res?.data?.sentCount ?? 0;
      setPushActionMsg(
        `✅ 테스트 푸시를 발송했습니다 (${sentCnt}대 수신 요청). 상단 알림창을 확인해 보세요!`
      );
      await loadPushStatus();
    } catch (err: unknown) {
      setPushActionMsg(
        `⚠️ ${err instanceof Error ? err.message : "테스트 발송 실패"}`
      );
    } finally {
      setPushStatusLoading(false);
    }
  };

  const handleDownloadAndroidApk = async () => {
    const apkUrl =
      process.env.NEXT_PUBLIC_HQ_ANDROID_APK_URL || "/downloads/hq-mobile.apk";
    try {
      const check = await fetch(apkUrl, { method: "HEAD" });
      if (!check.ok) {
        alert(
          "아직 서버(/public/downloads/hq-mobile.apk)에 APK 파일이 업로드되지 않았습니다.\nhq-android-apk 폴더에서 빌드 후 배포하거나 관리자에게 설치 파일을 요청해 주세요."
        );
        return;
      }
      window.location.href = apkUrl;
    } catch {
      window.location.href = apkUrl;
    }
  };

  // 앱 포그라운드 진입 시 상단바의 테스트 푸시 알림 자동 정리
  useEffect(() => {
    const clearTestPush = () => {
      if (isHqAppActivelyVisible() && !pushModalOpen) {
        void dismissDeliveredTestNotifications();
      }
    };
    clearTestPush();
    document.addEventListener("visibilitychange", clearTestPush);
    window.addEventListener("hq:app-visibility-change", clearTestPush);
    return () => {
      document.removeEventListener("visibilitychange", clearTestPush);
      window.removeEventListener("hq:app-visibility-change", clearTestPush);
    };
  }, [pushModalOpen]);

  // 초기 푸시 수신 설정 로드
  useEffect(() => {
    if (!me?.instructor_id) return;
    void hqFetch<{
      success: boolean;
      data?: {
        push_prefs?: {
          messenger_push_enabled: boolean;
          other_push_enabled: boolean;
        };
      };
    }>("/api/hq/push")
      .then((res) => {
        if (res?.data?.push_prefs) {
          setPushPrefs({
            messenger_push_enabled:
              res.data.push_prefs.messenger_push_enabled !== false,
            other_push_enabled:
              res.data.push_prefs.other_push_enabled !== false,
          });
        }
      })
      .catch(() => {});
  }, [me?.instructor_id]);

  const openAwaySettingsModal = () => {
    setSettingsMenuOpen(false);
    setAwayForm({
      away_active: Boolean(me?.profile_extra?.away_active),
      away_reason: me?.profile_extra?.away_reason || "회의 중",
      away_until: me?.profile_extra?.away_until || "",
    });
    setAwayModalOpen(true);
  };

  const handleSaveAwaySettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!me?.instructor_id) return;
    setSettingsSaving(true);
    try {
      await hqFetch("/api/hq/members", {
        method: "PATCH",
        body: {
          instructor_id: me.instructor_id,
          change_summary: awayForm.away_active
            ? `부재중 설정 (${awayForm.away_reason || "부재중"})`
            : "부재중 해제",
          profile_extra: {
            away_active: awayForm.away_active,
            away_reason: awayForm.away_reason.trim(),
            away_until: awayForm.away_until.trim(),
          },
        },
      });
      await refreshMembers();
      setAwayModalOpen(false);
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "부재중 설정 저장 실패");
    } finally {
      setSettingsSaving(false);
    }
  };

  const handleTogglePushPref = async (
    field: "messenger_push_enabled" | "other_push_enabled",
    nextVal: boolean
  ) => {
    const prevPrefs = { ...pushPrefs };
    const optimistic = { ...pushPrefs, [field]: nextVal };
    setPushPrefs(optimistic);
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: {
          push_prefs?: {
            messenger_push_enabled: boolean;
            other_push_enabled: boolean;
          };
        };
      }>("/api/hq/push", {
        method: "POST",
        body: {
          action: "UPDATE_PUSH_PREFS",
          messenger_push_enabled: optimistic.messenger_push_enabled,
          other_push_enabled: optimistic.other_push_enabled,
        },
      });
      if (res?.data?.push_prefs) {
        setPushPrefs({
          messenger_push_enabled:
            res.data.push_prefs.messenger_push_enabled !== false,
          other_push_enabled: res.data.push_prefs.other_push_enabled !== false,
        });
      }
    } catch (err: unknown) {
      setPushPrefs(prevPrefs);
      alert(
        err instanceof Error ? err.message : "푸시 알림 설정 저장에 실패했습니다."
      );
    }
  };

  const openAutoReplySettingsModal = () => {
    setSettingsMenuOpen(false);
    setAutoReplyForm({
      auto_reply_active: Boolean(me?.auto_reply_active),
      chat_allow_start: me?.chat_allow_start || "09:00",
      chat_allow_end: me?.chat_allow_end || "18:00",
      auto_reply_message:
        me?.auto_reply_message ||
        "현재 업무 외 시간이거나 부재중입니다. 확인 후 답변드리겠습니다.",
    });
    setAutoReplyModalOpen(true);
  };

  const handleSaveAutoReplySettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!me?.instructor_id) return;
    setSettingsSaving(true);
    try {
      await hqFetch("/api/hq/members", {
        method: "PATCH",
        body: {
          instructor_id: me.instructor_id,
          change_summary: "메신저 자동응답 설정 변경",
          auto_reply_active: autoReplyForm.auto_reply_active,
          chat_allow_start: autoReplyForm.chat_allow_start,
          chat_allow_end: autoReplyForm.chat_allow_end,
          auto_reply_message: autoReplyForm.auto_reply_message,
        },
      });
      await refreshMembers();
      setAutoReplyModalOpen(false);
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "자동응답 설정 저장에 실패했습니다."
      );
    } finally {
      setSettingsSaving(false);
    }
  };

  const handlePasswordChangeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (pwForm.password.length < 6) {
      alert("새 비밀번호는 최소 6자리 이상이어야 합니다.");
      return;
    }
    if (pwForm.password !== pwForm.confirm) {
      alert("비밀번호 확인이 일치하지 않습니다.");
      return;
    }
    setSettingsSaving(true);
    try {
      const { error } = await supabase.auth.updateUser({
        password: pwForm.password,
      });
      if (error) throw error;
      alert("✅ 비밀번호가 안전하게 변경되었습니다.");
      setPwForm({ password: "", confirm: "" });
      setPasswordModalOpen(false);
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "비밀번호 변경에 실패했습니다.");
    } finally {
      setSettingsSaving(false);
    }
  };

  const stateRef = useRef({
    exitConfirmOpen,
    pushModalOpen,
    pushPrefsModalOpen,
    awayModalOpen,
    autoReplyModalOpen,
    passwordModalOpen,
    fontModalOpen,
    installModalOpen,
    settingsMenuOpen,
    profileMenuOpen,
    activeTab,
    isChatRoomOpen,
    activeChatRoomId,
    pushPrefs,
  });
  useEffect(() => {
    stateRef.current = {
      exitConfirmOpen,
      pushModalOpen,
      pushPrefsModalOpen,
      awayModalOpen,
      autoReplyModalOpen,
      passwordModalOpen,
      fontModalOpen,
      installModalOpen,
      settingsMenuOpen,
      profileMenuOpen,
      activeTab,
      isChatRoomOpen,
      activeChatRoomId,
      pushPrefs,
    };
  }, [
    exitConfirmOpen,
    pushModalOpen,
    pushPrefsModalOpen,
    awayModalOpen,
    autoReplyModalOpen,
    passwordModalOpen,
    fontModalOpen,
    installModalOpen,
    settingsMenuOpen,
    profileMenuOpen,
    activeTab,
    isChatRoomOpen,
    activeChatRoomId,
    pushPrefs,
  ]);

  // 모바일 글자 크기 초기 로드 & CSS 변수 실시간 반영
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const saved = Number(localStorage.getItem(MOBILE_FONT_SCALE_STORAGE_KEY));
      if (Number.isFinite(saved) && saved >= 0.72 && saved <= 1.3) {
        setFontScale(clampMobileFontScale(saved));
      }
      if (sessionStorage.getItem("hq_pwa_banner_dismissed") === "1") {
        setInstallBannerDismissed(true);
      }
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const root = document.documentElement;
    root.setAttribute("data-hq-mobile-scale", "1");
    root.style.setProperty("--hq-m-font-scale", String(fontScale));
    return () => {
      root.removeAttribute("data-hq-mobile-scale");
      root.style.removeProperty("--hq-m-font-scale");
    };
  }, [fontScale]);

  const applyMobileFontScale = useCallback((next: number) => {
    const clamped = clampMobileFontScale(next);
    setFontScale(clamped);
    try {
      localStorage.setItem(MOBILE_FONT_SCALE_STORAGE_KEY, String(clamped));
    } catch {
      // ignore
    }
  }, []);

  // PWA 원클릭 설치 프롬프트 캡처 및 실행 환경 감지
  useEffect(() => {
    if (typeof window === "undefined") return;
    setInAndroidApk(isHqAndroidApk());
    setInAndroidWeb(isAndroidMobileBrowser());

    const ua = navigator.userAgent || "";
    setIsIosDevice(/iPhone|iPad|iPod/i.test(ua));

    const checkStandalone = () => {
      const standalone =
        window.matchMedia?.("(display-mode: standalone)")?.matches ||
        (navigator as unknown as { standalone?: boolean }).standalone === true;
      setIsStandalonePwa(Boolean(standalone));
    };
    checkStandalone();

    // PWA 설치 자격 충족 및 최신 서비스워커(v5) 즉시 갱신
    if (!isHqAndroidApk() && "serviceWorker" in navigator) {
      navigator.serviceWorker
        .register("/sw-messenger.js", { scope: "/", updateViaCache: "none" })
        .then((reg) => {
          void reg.update().catch(() => {});
          return reg.pushManager?.getSubscription();
        })
        .then((sub) => setWebPushSubscribed(Boolean(sub)))
        .catch(() => {});
    }

    // 푸시 알림 클릭으로 콜드 스타트 진입 시(?tab=MESSENGER&roomId=...) 해당 모바일 탭/대화방 즉시 오픈
    try {
      const sp = new URLSearchParams(window.location.search);
      const qTab = (sp.get("tab") || "").toUpperCase();
      const qRoomId = (sp.get("roomId") || sp.get("room") || "").trim();
      const qRoomName = (sp.get("roomName") || "").trim();
      const qSubView = (sp.get("subView") || "").toUpperCase();

      if (qRoomId || qTab === "MESSENGER") {
        setMessengerSubTab("list");
        setActiveTab("MESSENGER");
        if (qRoomId) {
          setPendingChatRoom({
            roomId: qRoomId,
            roomName: qRoomName || undefined,
            seq: Date.now(),
          });
        }
      } else if (qTab === "APPROVALS") {
        setOpenApprovalCreate(false);
        setActiveTab("APPROVALS");
      } else if (qTab === "CALENDAR" || qTab === "MEETINGS") {
        setCalendarSubView(
          qTab === "MEETINGS" || qSubView === "MEETINGS"
            ? "MEETINGS"
            : "CALENDAR"
        );
        setOpenAiRecorder(false);
        setActiveTab("CALENDAR");
      } else if (qTab === "LEAVE_EXPENSE") {
        setLeaveExpenseSheet(null);
        setActiveTab("LEAVE_EXPENSE");
      }

      if (qTab || qRoomId) {
        window.history.replaceState(
          window.history.state,
          "",
          window.location.pathname
        );
      }
    } catch {
      // ignore
    }

    // 앱을 열어 확인했을 때 상단 상태바에 남아 있는 Web Push 알림 아이콘 자동 정리
    const clearDeliveredWebPushIcons = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState !== "visible"
      ) {
        return;
      }
      if ("serviceWorker" in navigator) {
        navigator.serviceWorker
          .getRegistration("/")
          .then((reg) => reg?.getNotifications())
          .then((list) => {
            list?.forEach((n) => n.close());
          })
          .catch(() => {});
      }
    };
    clearDeliveredWebPushIcons();

    const onBeforeInstallPrompt = (e: Event) => {
      e.preventDefault();
      setDeferredInstallPrompt(e as BeforeInstallPromptEvent);
    };
    const onAppInstalled = () => {
      setDeferredInstallPrompt(null);
      setIsStandalonePwa(true);
      setInstallModalOpen(false);
    };
    const onOpenMobileChatRoom = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          roomId?: string;
          roomName?: string;
          targetTab?: string;
        }>
      ).detail;
      clearDeliveredWebPushIcons();
      if (detail?.roomId) {
        setMessengerSubTab("list");
        setActiveTab("MESSENGER");
        setPendingChatRoom({
          roomId: String(detail.roomId),
          roomName: detail.roomName ? String(detail.roomName) : undefined,
          seq: Date.now(),
        });
        return;
      }
      const tab = String(detail?.targetTab || "").toUpperCase();
      if (tab === "APPROVALS") setActiveTab("APPROVALS");
      else if (tab === "CALENDAR" || tab === "MEETINGS") {
        setCalendarSubView(tab === "MEETINGS" ? "MEETINGS" : "CALENDAR");
        setActiveTab("CALENDAR");
      } else if (tab === "LEAVE_EXPENSE") setActiveTab("LEAVE_EXPENSE");
      else if (tab === "MESSENGER") setActiveTab("MESSENGER");
    };

    window.addEventListener("beforeinstallprompt", onBeforeInstallPrompt);
    window.addEventListener("appinstalled", onAppInstalled);
    window.addEventListener("hq:mobile-open-chat-room", onOpenMobileChatRoom);
    window.addEventListener("focus", clearDeliveredWebPushIcons);
    document.addEventListener("visibilitychange", clearDeliveredWebPushIcons);
    return () => {
      window.removeEventListener("beforeinstallprompt", onBeforeInstallPrompt);
      window.removeEventListener("appinstalled", onAppInstalled);
      window.removeEventListener(
        "hq:mobile-open-chat-room",
        onOpenMobileChatRoom
      );
      window.removeEventListener("focus", clearDeliveredWebPushIcons);
      document.removeEventListener(
        "visibilitychange",
        clearDeliveredWebPushIcons
      );
    };
  }, []);

  const handleEasyPwaInstall = async () => {
    if (deferredInstallPrompt) {
      try {
        await deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        if (choice.outcome === "accepted") {
          setDeferredInstallPrompt(null);
          setInstallModalOpen(false);
        }
        return;
      } catch {
        // 프롬프트 호출 실패 시 안내 모달 오픈
      }
    }
    setInstallModalOpen(true);
  };

  const handleEnableWebPushOnMobile = async () => {
    setPushStatusLoading(true);
    setPushActionMsg(null);
    try {
      if (!isWebPushSupportedInBrowser()) {
        setPushActionMsg(
          isIosDevice && !isStandalonePwa
            ? "아이폰은 먼저 [홈 화면에 추가]로 앱을 설치해 실행한 뒤 푸시 알림을 켤 수 있습니다."
            : "현재 브라우저 환경에서는 웹 푸시를 사용할 수 없습니다."
        );
        return;
      }
      const perm = await Notification.requestPermission();
      if (perm !== "granted") {
        setPushActionMsg(
          "브라우저 알림 권한이 차단되어 있습니다. 주소창 좌측 자물쇠(권한)에서 알림을 허용해 주세요."
        );
        return;
      }
      const res = await ensureServiceWorkerAndSubscribe("hq");
      if (res.subscribed) {
        setWebPushSubscribed(true);
        setPushActionMsg(
          "✅ 모바일 웹앱 실시간 푸시 알림이 활성화되었습니다! 아래 [테스트 푸시 발송]으로 확인할 수 있습니다."
        );
        await loadPushStatus();
      } else {
        setPushActionMsg(`⚠️ ${res.error || "웹 푸시 등록에 실패했습니다."}`);
      }
    } catch (err: unknown) {
      setPushActionMsg(
        `⚠️ ${err instanceof Error ? err.message : "웹 푸시 활성화 실패"}`
      );
    } finally {
      setPushStatusLoading(false);
    }
  };

  useEffect(() => {
    /**
     * 단계별 모바일 뒤로가기 처리기
     * @returns 홈 탭 최상위 상태에서 앱 종료 단계로 진입해야 하면 true, 내부 화면·탭 이동을 소비했으면 false
     */
    const consumeMobileBackHierarchy = (): boolean => {
      // 1순위: 이미지 원본 뷰어나 문서 미리보기 모달이 열려 있으면 먼저 닫기
      if (consumeTopHqOverlayBack()) {
        return false;
      }
      const cur = stateRef.current;
      if (cur.exitConfirmOpen) {
        setExitConfirmOpen(false);
        return false;
      }
      if (cur.installModalOpen) {
        setInstallModalOpen(false);
        return false;
      }
      if (cur.fontModalOpen) {
        setFontModalOpen(false);
        return false;
      }
      if (cur.passwordModalOpen) {
        setPasswordModalOpen(false);
        return false;
      }
      if (cur.autoReplyModalOpen) {
        setAutoReplyModalOpen(false);
        return false;
      }
      if (cur.pushPrefsModalOpen) {
        setPushPrefsModalOpen(false);
        return false;
      }
      if (cur.awayModalOpen) {
        setAwayModalOpen(false);
        return false;
      }
      if (cur.pushModalOpen) {
        setPushModalOpen(false);
        return false;
      }
      if (cur.settingsMenuOpen) {
        setSettingsMenuOpen(false);
        return false;
      }
      if (cur.profileMenuOpen) {
        setProfileMenuOpen(false);
        return false;
      }
      // 2순위: 메신저 대화방 내부라면 메신저 탭(대화방 목록)으로 복귀
      if (cur.activeTab === "MESSENGER" && cur.isChatRoomOpen) {
        window.dispatchEvent(new CustomEvent("hq:android-back"));
        return false;
      }
      // 3순위: 홈 탭이 아닌 나머지 4개 탭(결재·휴가/경비·일정/미팅·메신저)에서는 홈 탭으로 이동
      if (cur.activeTab !== "HOME") {
        setActiveTab("HOME");
        return false;
      }
      // 4순위: 홈 탭에서 뒤로가기
      return true;
    };

    const cleanup = mountHqAndroidBridge({
      memberId: me?.instructor_id || null,
      onNavigateFromPush: navigateByPushPayload,
      onForegroundPush: (banner) => {
        const cur = stateRef.current;
        const isMessengerBanner =
          String(banner.data?.targetTab || "").toUpperCase() === "MESSENGER" ||
          String(banner.data?.eventType || "").toUpperCase() === "CHAT_MESSAGE";
        const isTestBanner =
          String(banner.data?.eventType || "").toUpperCase() === "TEST_PUSH";

        if (!isTestBanner) {
          if (isMessengerBanner && !cur.pushPrefs.messenger_push_enabled) {
            return;
          }
          if (!isMessengerBanner && !cur.pushPrefs.other_push_enabled) {
            return;
          }
        }

        // 현재 열려 있는 활성 대화방에서 상대가 보낸 메시지는 푸시 배너 및 상단 알림 제외!
        if (
          cur.activeTab === "MESSENGER" &&
          cur.isChatRoomOpen &&
          cur.activeChatRoomId &&
          String(banner.data?.roomId || "") === String(cur.activeChatRoomId)
        ) {
          void dismissDeliveredChatRoomNotifications(cur.activeChatRoomId);
          return;
        }
        setFgPushBanner(banner);
        if (fgBannerTimerRef.current) {
          window.clearTimeout(fgBannerTimerRef.current);
        }
        fgBannerTimerRef.current = window.setTimeout(() => {
          setFgPushBanner(null);
        }, 5000);
      },
      onHardwareBack: () => {
        const atHomeRoot = consumeMobileBackHierarchy();
        if (atHomeRoot) {
          // 네이티브 APK는 App.exitApp() 호출이 가능하므로 확인 모달 오픈
          setExitConfirmOpen(true);
        }
      },
    });

    // PWA 웹앱(홈 화면 설치) 및 모바일 브라우저: 단일 가드([Root(0), Guard(1)]) + 홈에서 뒤로 2번 눌러 종료
    // (브라우저 보안 정책상 JS 버튼 클릭으로는 PWA 창을 닫을 수 없고, Root(0) 상태에서 물리 뒤로가기를 눌러야 OS가 앱을 정상 종료함)
    let cleanupBrowserBack: (() => void) | null = null;
    if (typeof window !== "undefined" && !isHqAndroidApk()) {
      const armSingleGuard = () => {
        if (allowPwaExitRef.current) return;
        if (pwaExitTimerRef.current) {
          window.clearTimeout(pwaExitTimerRef.current);
          pwaExitTimerRef.current = null;
        }
        if (pwaExitArmedRef.current) {
          pwaExitArmedRef.current = false;
          setPwaExitToastOpen(false);
        }
        if (!guardArmedRef.current) {
          try {
            window.history.pushState(
              { __hqMobileSingleGuard: 1 },
              "",
              window.location.href
            );
            guardArmedRef.current = true;
          } catch {
            // ignore
          }
        }
      };

      armSingleGuardRef.current = armSingleGuard;
      armSingleGuard();

      // 사용자가 화면을 터치하거나 다른 탭을 조작하면 종료 대기 상태를 즉시 해제하고 가드 재장전
      const onUserGesture = () => {
        if (allowPwaExitRef.current) return;
        armSingleGuard();
      };

      const onPopState = () => {
        if (allowPwaExitRef.current) return;
        // 브라우저가 Guard(1) -> Root(0) 으로 한 칸 내려온 상태
        guardArmedRef.current = false;

        const atHomeRoot = consumeMobileBackHierarchy();
        if (!atHomeRoot) {
          // 대화방->메신저탭 또는 다른탭->홈탭 이동을 수행했으므로 즉시 Guard(1) 재장전
          armSingleGuard();
          return;
        }

        // 홈 탭에서 뒤로가기를 누른 경우: Root(0) 상태를 2.5초간 유지하여 한 번 더 뒤로가기를 누르면 OS가 즉시 앱을 종료하도록 함
        pwaExitArmedRef.current = true;
        setPwaExitToastOpen(true);
        if (pwaExitTimerRef.current) {
          window.clearTimeout(pwaExitTimerRef.current);
        }
        pwaExitTimerRef.current = window.setTimeout(() => {
          armSingleGuard();
        }, 2500);
      };

      window.addEventListener("pointerdown", onUserGesture, { passive: true });
      window.addEventListener("popstate", onPopState);
      cleanupBrowserBack = () => {
        window.removeEventListener("pointerdown", onUserGesture);
        window.removeEventListener("popstate", onPopState);
        if (pwaExitTimerRef.current) {
          window.clearTimeout(pwaExitTimerRef.current);
          pwaExitTimerRef.current = null;
        }
        armSingleGuardRef.current = null;
      };
    }

    return () => {
      cleanup();
      cleanupBrowserBack?.();
      if (fgBannerTimerRef.current) {
        window.clearTimeout(fgBannerTimerRef.current);
      }
    };
  }, [me?.instructor_id, navigateByPushPayload]);

  // 탭 전환·대화방 진입 시 항상 단일 히스토리 가드가 장전되어 있도록 보장 (다른 탭에서 뒤로가기 시 종료되는 현상 원천 차단)
  useEffect(() => {
    if (isHqAndroidApk()) return;
    armSingleGuardRef.current?.();
  }, [activeTab, isChatRoomOpen]);

  const currentFontLabel =
    MOBILE_FONT_SCALE_OPTIONS.find(
      (opt) => Math.abs(opt.scale - fontScale) < 0.02
    )?.label || `${Math.round(fontScale * 100)}%`;

  const isInstalledAppMode = inAndroidApk || isStandalonePwa;

  const switchToDesktop = () => {
    try {
      localStorage.setItem("hq_prefer_desktop", "1");
    } catch {
      // ignore
    }
    allowPwaExitRef.current = true;
    router.push(hqHref("/hq"));
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 w-full max-w-lg mx-auto bg-[#F5F7FA] sm:shadow-xl sm:border-x sm:border-slate-200 relative overflow-hidden">
      {/* 상단 모바일 헤더 (대화방 내부 진입 시 공간 확보를 위해 숨김) */}
      {!(activeTab === "MESSENGER" && isChatRoomOpen) && (
        <header className="h-[60px] bg-white border-b border-slate-200 px-4 flex items-center justify-between gap-2 shrink-0 z-20">
          <button
            type="button"
            onClick={() => setActiveTab("HOME")}
            className="flex items-center gap-2.5 min-w-0 text-left"
          >
            <div className="relative w-8 h-8 rounded-xl bg-white border border-slate-200/90 flex items-center justify-center shadow-xs shrink-0 overflow-hidden">
              {companyLogoUrl ? (
                <img
                  src={companyLogoUrl}
                  alt="워크스페이스 로고"
                  className="w-full h-full object-contain p-0.5 bg-white"
                />
              ) : (
                <img
                  src="/favicon-teamflow-v2.svg?v=2026120702"
                  alt="팀플로우"
                  className="w-full h-full object-cover"
                />
              )}
            </div>
            <div className="min-w-0">
              <div className="text-[16.5px] font-extrabold text-slate-900 leading-tight truncate">
                {companySettings?.company_name || "팀플로우"}
              </div>
              <div className="text-[12.5px] font-semibold text-slate-500 leading-tight truncate mt-0.5">
                {TAB_HEADER_TITLES[activeTab]}
              </div>
            </div>
          </button>

          <div className="flex items-center gap-2 shrink-0">
            {pendingApprovalCount > 0 && activeTab !== "APPROVALS" && (
              <button
                type="button"
                onClick={() => {
                  setOpenApprovalCreate(false);
                  setActiveTab("APPROVALS");
                }}
                className={`px-2.5 py-1 rounded-full text-[12.5px] font-extrabold flex items-center gap-1 ${
                  approvalAlertActive
                    ? "bg-rose-600 text-white animate-pulse"
                    : "bg-rose-50 text-rose-700 border border-rose-200"
                }`}
              >
                <span>🔔</span>
                <span>{pendingApprovalCount}</span>
              </button>
            )}

            {/* 내 프로필 이미지 좌측 설정(⚙️) 버튼 및 드롭다운 */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setProfileMenuOpen(false);
                  setSettingsMenuOpen((v: boolean) => !v);
                }}
                aria-label="모바일 설정 열기"
                className={`relative w-8 h-8 rounded-full border flex items-center justify-center transition-colors ${
                  settingsMenuOpen
                    ? "bg-slate-900 border-slate-900 text-white"
                    : "bg-slate-100 hover:bg-slate-200/80 border-slate-200 text-slate-600"
                }`}
              >
                <svg
                  viewBox="0 0 20 20"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={1.75}
                  className="w-4.5 h-4.5"
                >
                  <path
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    d="M8.325 3.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065Z"
                  />
                  <circle cx="10" cy="10" r="2.5" />
                </svg>
                {me?.profile_extra?.away_active && (
                  <span className="absolute -top-0.5 -right-0.5 w-2.5 h-2.5 rounded-full bg-amber-500 ring-2 ring-white" />
                )}
              </button>

              {settingsMenuOpen && (
                <>
                  <div
                    onClick={() => setSettingsMenuOpen(false)}
                    className="fixed inset-0 z-30"
                  />
                  <div className="absolute right-0 top-full mt-2 w-64 rounded-2xl bg-white border border-slate-200 shadow-xl py-1.5 z-40 text-[13.5px]">
                    <div className="px-3.5 py-2 border-b border-slate-100 flex items-center justify-between">
                      <span className="font-extrabold text-slate-900">
                        환경 · 알림 설정
                      </span>
                      {me?.profile_extra?.away_active && (
                        <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 text-[11px] font-extrabold">
                          부재중 ON
                        </span>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setSettingsMenuOpen(false);
                        setFontModalOpen(true);
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center justify-between gap-2"
                    >
                      <span className="flex items-center gap-2">
                        <span>🔤</span>
                        <span>화면 글자 크기</span>
                      </span>
                      <span className="px-2 py-0.5 rounded-full bg-slate-100 text-slate-600 text-[11px] font-extrabold">
                        {currentFontLabel} · {Math.round(fontScale * 100)}%
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setSettingsMenuOpen(false);
                        void handleEasyPwaInstall();
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center justify-between gap-2 border-b border-slate-100"
                    >
                      <span className="flex items-center gap-2">
                        <span>📥</span>
                        <span>홈 화면에 앱 바로 설치</span>
                      </span>
                      <span
                        className={`text-[11px] font-extrabold px-1.5 py-0.5 rounded-full ${
                          isInstalledAppMode
                            ? "bg-emerald-50 text-emerald-700"
                            : "bg-sky-50 text-sky-700"
                        }`}
                      >
                        {isInstalledAppMode ? "설치됨" : "간편설치"}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={openAwaySettingsModal}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center justify-between gap-2"
                    >
                      <span className="flex items-center gap-2">
                        <span>🌙</span>
                        <span>부재중 설정</span>
                      </span>
                      <span className="text-[11.5px] font-semibold text-slate-400">
                        {me?.profile_extra?.away_active ? "켜짐" : "꺼짐"}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setSettingsMenuOpen(false);
                        setPushModalOpen(true);
                        void loadPushStatus();
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center gap-2"
                    >
                      <span>📲</span>
                      <span>푸시 알림 상태 · 테스트</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setSettingsMenuOpen(false);
                        setPushPrefsModalOpen(true);
                        void loadPushStatus();
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center gap-2"
                    >
                      <span>🔔</span>
                      <span>푸시 알림 설정</span>
                    </button>

                    <button
                      type="button"
                      onClick={openAutoReplySettingsModal}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center justify-between gap-2"
                    >
                      <span className="flex items-center gap-2">
                        <span>💬</span>
                        <span>메신저 근무시간 자동응답</span>
                      </span>
                      {me?.auto_reply_active && (
                        <span className="w-2 h-2 rounded-full bg-emerald-500 shrink-0" />
                      )}
                    </button>

                    <button
                      type="button"
                      onClick={() => {
                        setSettingsMenuOpen(false);
                        setPwForm({ password: "", confirm: "" });
                        setPasswordModalOpen(true);
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center gap-2 border-t border-slate-100"
                    >
                      <span>🔑</span>
                      <span>로그인 비밀번호 변경</span>
                    </button>
                  </div>
                </>
              )}
            </div>

            {/* 최우측 내 프로필 이미지 버튼 (내 프로필 / PC 데스크톱 버전 보기 / 로그아웃 3개만 표시) */}
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setSettingsMenuOpen(false);
                  setProfileMenuOpen((v: boolean) => !v);
                }}
                className="w-8 h-8 rounded-full bg-slate-200 border border-slate-300 flex items-center justify-center text-[13.5px] font-extrabold text-slate-700 overflow-hidden"
              >
                {myAvatarUrl ? (
                  <img
                    src={myAvatarUrl}
                    alt={me?.name || "프로필"}
                    className="w-full h-full object-cover"
                  />
                ) : (
                  <span>{me?.name?.slice(0, 1) || "H"}</span>
                )}
              </button>

              {profileMenuOpen && (
                <>
                  <div
                    onClick={() => setProfileMenuOpen(false)}
                    className="fixed inset-0 z-30"
                  />
                  <div className="absolute right-0 top-full mt-2 w-52 rounded-2xl bg-white border border-slate-200 shadow-xl py-1.5 z-40 text-[13.5px]">
                    <div className="px-3.5 py-2 border-b border-slate-100">
                      <div className="font-extrabold text-slate-900">
                        {me?.name} {me?.job_title}
                      </div>
                      <div className="text-[12.5px] text-slate-400 mt-0.5">
                        {me?.department || "본부"}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        openProfileModal();
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center gap-2"
                    >
                      <span>👤</span>
                      <span>내 프로필</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        switchToDesktop();
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 active:bg-slate-100 flex items-center gap-2"
                    >
                      <span>🖥️</span>
                      <span>PC 데스크톱 버전 보기</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        if (confirm("로그아웃 하시겠습니까?")) {
                          void (async () => {
                            await unregisterHqAndroidPushOnLogout();
                            await logout();
                          })();
                        }
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-rose-600 hover:bg-rose-50 active:bg-rose-100 flex items-center gap-2 border-t border-slate-100"
                    >
                      <span>🚪</span>
                      <span>로그아웃</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </header>
      )}

      {/* 모바일 브라우저 접속 시 파일 다운로드 없는 원클릭 앱 설치 배너 */}
      {activeTab === "HOME" &&
        !isInstalledAppMode &&
        !installBannerDismissed && (
          <div className="bg-slate-900 text-white px-3.5 py-2.5 flex items-center justify-between gap-2.5 shrink-0 border-b border-slate-800">
            <div className="flex items-center gap-2.5 min-w-0">
              <img
                src="/favicon-teamflow-v2.svg?v=2026120702"
                alt="팀플로우"
                className="w-7 h-7 rounded-lg shrink-0 ring-1 ring-white/15"
              />
              <div className="min-w-0">
                <div className="text-[12.5px] font-extrabold leading-tight truncate">
                  파일 다운로드 없이 팀플로우 앱 설치
                </div>
                <div className="text-[11px] text-slate-300 truncate mt-0.5">
                  홈 화면 아이콘 추가 · 자동 업데이트 적용
                </div>
              </div>
            </div>
            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => void handleEasyPwaInstall()}
                className="px-3 py-1.5 rounded-xl bg-sky-400 hover:bg-sky-300 text-slate-950 text-[12px] font-extrabold"
              >
                바로 설치
              </button>
              <button
                type="button"
                aria-label="설치 배너 닫기"
                onClick={() => {
                  setInstallBannerDismissed(true);
                  try {
                    sessionStorage.setItem("hq_pwa_banner_dismissed", "1");
                  } catch {
                    // ignore
                  }
                }}
                className="w-6 h-6 rounded-full text-slate-400 hover:text-white text-[12px] font-bold flex items-center justify-center"
              >
                ✕
              </button>
            </div>
          </div>
        )}

      {/* 앱 실행 중 도착한 포그라운드 푸시 인앱 토스트 배너 */}
      {fgPushBanner && (
        <div className="absolute top-3 left-3 right-3 z-50">
          <div className="rounded-2xl bg-slate-900/95 text-white px-4 py-3 shadow-2xl border border-slate-700 flex items-start justify-between gap-3">
            <button
              type="button"
              onClick={() => navigateByPushPayload(fgPushBanner.data)}
              className="flex-1 min-w-0 text-left"
            >
              <div className="text-[13.5px] font-extrabold truncate">
                {fgPushBanner.title}
              </div>
              {fgPushBanner.body && (
                <div className="text-[12.5px] text-slate-200 line-clamp-2 mt-0.5">
                  {fgPushBanner.body}
                </div>
              )}
            </button>
            <button
              type="button"
              onClick={() => setFgPushBanner(null)}
              className="text-slate-400 hover:text-white text-[13.5px] font-bold px-1"
            >
              ✕
            </button>
          </div>
        </div>
      )}


      {/* PWA / 모바일 웹 전용: 홈 화면 뒤로가기 2회 종료 안내 토스트 */}
      {pwaExitToastOpen && (
        <div className="fixed bottom-20 inset-x-0 z-[210] flex justify-center px-5 pointer-events-none select-none">
          <div className="rounded-full bg-slate-900/95 text-white px-4 py-2.5 shadow-xl border border-slate-700/80 text-[13px] font-extrabold">
            &apos;뒤로&apos; 버튼을 한 번 더 누르면 앱이 종료됩니다.
          </div>
        </div>
      )}

      {/* 안드로이드 네이티브 APK 전용: 홈 화면 뒤로가기 앱 종료 확인 팝업 */}
      {exitConfirmOpen && (
        <div
          onClick={() => setExitConfirmOpen(false)}
          className="fixed inset-0 z-[210] bg-slate-900/55 backdrop-blur-[1px] flex items-center justify-center p-5 select-none"
        >
          <div
            onClick={(e: React.MouseEvent<HTMLDivElement>) =>
              e.stopPropagation()
            }
            className="w-full max-w-[310px] rounded-3xl bg-white shadow-2xl border border-slate-200 p-6 text-center space-y-4"
          >
            <div className="space-y-1.5">
              <div className="text-[16.5px] font-extrabold text-slate-900">
                앱을 종료하시겠습니까?
              </div>
              <div className="text-[13px] font-medium text-slate-500">
                종료를 누르면 팀플로우 앱이 닫힙니다.
              </div>
            </div>

            <div className="grid grid-cols-2 gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => setExitConfirmOpen(false)}
                className="py-2.5 rounded-2xl border border-slate-200 bg-slate-50 active:bg-slate-100 text-slate-700 text-[14px] font-extrabold cursor-pointer"
              >
                취소
              </button>
              <button
                type="button"
                onClick={() => {
                  setExitConfirmOpen(false);
                  exitHqAndroidApp();
                }}
                className="py-2.5 rounded-2xl bg-slate-900 active:bg-slate-950 text-white text-[14px] font-extrabold cursor-pointer"
              >
                종료
              </button>
            </div>
          </div>
        </div>
      )}


      {/* 1) 부재중 설정 모달 */}
      {awayModalOpen && (
        <div
          onClick={() => setAwayModalOpen(false)}
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveAwaySettings}
            onClick={(e: React.MouseEvent<HTMLFormElement>) =>
              e.stopPropagation()
            }
            className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <div className="text-[15.5px] font-extrabold text-slate-900">
                  🌙 부재중 설정
                </div>
                <div className="text-[12px] text-slate-500 mt-0.5">
                  자리 비움 · 외근 · 회의 상태를 동료에게 알립니다
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAwayModalOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-bold text-[13.5px]"
              >
                ✕
              </button>
            </div>

            <div className="p-5 space-y-4 text-[13.5px]">
              <label className="flex items-center justify-between p-3.5 rounded-2xl bg-slate-50 border border-slate-200/90 cursor-pointer">
                <div>
                  <div className="font-extrabold text-slate-900">
                    부재중 상태 표시
                  </div>
                  <div className="text-[12px] text-slate-500 mt-0.5">
                    활성화 시 내 상태에 부재중 배지가 표시됩니다
                  </div>
                </div>
                <input
                  type="checkbox"
                  checked={awayForm.away_active}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setAwayForm((prev) => ({
                      ...prev,
                      away_active: e.target.checked,
                    }))
                  }
                  className="w-5 h-5 accent-slate-900 rounded"
                />
              </label>

              <div className="space-y-1.5">
                <div className="text-[12.5px] font-bold text-slate-600">
                  부재 사유 빠른 선택 · 직접 입력
                </div>
                <div className="flex flex-wrap gap-1.5 pb-1">
                  {["회의 중", "외근 중", "식사 · 휴게 중", "연차 · 휴가", "집중 업무 중"].map(
                    (preset: string) => (
                      <button
                        key={preset}
                        type="button"
                        onClick={() =>
                          setAwayForm((prev) => ({
                            ...prev,
                            away_reason: preset,
                          }))
                        }
                        className={`px-2.5 py-1 rounded-full text-[12px] font-bold border transition-colors ${
                          awayForm.away_reason === preset
                            ? "bg-slate-900 border-slate-900 text-white"
                            : "bg-white border-slate-200 text-slate-600"
                        }`}
                      >
                        {preset}
                      </button>
                    )
                  )}
                </div>
                <input
                  type="text"
                  value={awayForm.away_reason}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setAwayForm((prev) => ({
                      ...prev,
                      away_reason: e.target.value,
                    }))
                  }
                  placeholder="부재중 상태 문구 입력"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-[13.5px] font-medium text-slate-900 outline-none focus:border-slate-900"
                />
              </div>

              <div className="space-y-1.5">
                <div className="text-[12.5px] font-bold text-slate-600">
                  복귀 예정 안내 (선택)
                </div>
                <input
                  type="text"
                  value={awayForm.away_until}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setAwayForm((prev) => ({
                      ...prev,
                      away_until: e.target.value,
                    }))
                  }
                  placeholder="예: 오후 3시 복귀 예정"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-[13.5px] font-medium text-slate-900 outline-none focus:border-slate-900"
                />
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setAwayModalOpen(false)}
                  className="py-2.5 rounded-xl border border-slate-200 font-bold text-slate-600"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={settingsSaving}
                  className="py-2.5 rounded-xl bg-slate-900 text-white font-extrabold disabled:opacity-50"
                >
                  {settingsSaving ? "저장 중..." : "저장"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* 2) 푸시 알림 설정 모달 (메신저 푸시 vs 그 외 업무 푸시 분리) */}
      {pushPrefsModalOpen && (
        <div
          onClick={() => setPushPrefsModalOpen(false)}
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
        >
          <div
            onClick={(e: React.MouseEvent<HTMLDivElement>) =>
              e.stopPropagation()
            }
            className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <div className="text-[15.5px] font-extrabold text-slate-900">
                  🔔 푸시 알림 설정
                </div>
                <div className="text-[12px] text-slate-500 mt-0.5">
                  메신저 알림과 그 외 업무 알림을 구분하여 설정합니다
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPushPrefsModalOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-bold text-[13.5px]"
              >
                ✕
              </button>
            </div>

            <div className="p-5 space-y-3 text-[13.5px]">
              {/* 메신저 푸시 토글 */}
              <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-extrabold text-slate-900 flex items-center gap-1.5">
                    <span>💬</span>
                    <span>메신저 푸시 알림</span>
                  </div>
                  <div className="text-[12px] text-slate-500 mt-0.5 leading-snug">
                    1:1 대화 및 그룹 대화방 새 메시지 수신 알림
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={pushPrefs.messenger_push_enabled}
                  onClick={() =>
                    void handleTogglePushPref(
                      "messenger_push_enabled",
                      !pushPrefs.messenger_push_enabled
                    )
                  }
                  className={`relative w-12 h-7 rounded-full transition-colors shrink-0 ${
                    pushPrefs.messenger_push_enabled
                      ? "bg-indigo-600"
                      : "bg-slate-300"
                  }`}
                >
                  <span
                    className={`absolute top-0.5 left-0.5 w-6 h-6 rounded-full bg-white shadow-xs transition-transform ${
                      pushPrefs.messenger_push_enabled
                        ? "translate-x-5"
                        : "translate-x-0"
                    }`}
                  />
                </button>
              </div>

              {/* 그 외 업무 푸시 토글 */}
              <div className="p-4 rounded-2xl border border-slate-200 bg-slate-50/70 flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-extrabold text-slate-900 flex items-center gap-1.5">
                    <span>📋</span>
                    <span>그 외 업무 푸시 알림</span>
                  </div>
                  <div className="text-[12px] text-slate-500 mt-0.5 leading-snug">
                    전자결재 승인·반려, 미팅 일정 초대·변경, 근무 관련 알림
                  </div>
                </div>
                <button
                  type="button"
                  role="switch"
                  aria-checked={pushPrefs.other_push_enabled}
                  onClick={() =>
                    void handleTogglePushPref(
                      "other_push_enabled",
                      !pushPrefs.other_push_enabled
                    )
                  }
                  className={`relative w-12 h-7 rounded-full transition-colors shrink-0 ${
                    pushPrefs.other_push_enabled
                      ? "bg-indigo-600"
                      : "bg-slate-300"
                  }`}
                >
                  <span
                    className={`absolute top-0.5 left-0.5 w-6 h-6 rounded-full bg-white shadow-xs transition-transform ${
                      pushPrefs.other_push_enabled
                        ? "translate-x-5"
                        : "translate-x-0"
                    }`}
                  />
                </button>
              </div>

              <div className="pt-1">
                <button
                  type="button"
                  onClick={() => setPushPrefsModalOpen(false)}
                  className="w-full py-2.5 rounded-xl bg-slate-900 text-white font-extrabold"
                >
                  확인
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 3) 메신저 근무시간 · 자동응답 설정 모달 */}
      {autoReplyModalOpen && (
        <div
          onClick={() => setAutoReplyModalOpen(false)}
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleSaveAutoReplySettings}
            onClick={(e: React.MouseEvent<HTMLFormElement>) =>
              e.stopPropagation()
            }
            className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <div className="text-[15.5px] font-extrabold text-slate-900">
                  💬 메신저 근무시간 자동응답
                </div>
                <div className="text-[12px] text-slate-500 mt-0.5">
                  업무 외 시간 메시지 수신 시 자동 안내 문구 발송
                </div>
              </div>
              <button
                type="button"
                onClick={() => setAutoReplyModalOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-bold text-[13.5px]"
              >
                ✕
              </button>
            </div>

            <div className="p-5 space-y-4 text-[13.5px]">
              <label className="flex items-center justify-between p-3.5 rounded-2xl bg-slate-50 border border-slate-200/90 cursor-pointer">
                <span className="font-extrabold text-slate-900">
                  업무 외 시간 자동응답 활성화
                </span>
                <input
                  type="checkbox"
                  checked={autoReplyForm.auto_reply_active}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setAutoReplyForm((prev) => ({
                      ...prev,
                      auto_reply_active: e.target.checked,
                    }))
                  }
                  className="w-5 h-5 accent-slate-900 rounded"
                />
              </label>

              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <div className="text-[12px] font-bold text-slate-600">
                    업무 시작 시각
                  </div>
                  <input
                    type="time"
                    value={autoReplyForm.chat_allow_start}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setAutoReplyForm((prev) => ({
                        ...prev,
                        chat_allow_start: e.target.value,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 font-semibold text-slate-800"
                  />
                </div>
                <div className="space-y-1">
                  <div className="text-[12px] font-bold text-slate-600">
                    업무 종료 시각
                  </div>
                  <input
                    type="time"
                    value={autoReplyForm.chat_allow_end}
                    onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                      setAutoReplyForm((prev) => ({
                        ...prev,
                        chat_allow_end: e.target.value,
                      }))
                    }
                    className="w-full px-3 py-2 rounded-xl border border-slate-300 font-semibold text-slate-800"
                  />
                </div>
              </div>

              <div className="space-y-1">
                <div className="text-[12px] font-bold text-slate-600">
                  자동응답 안내 문구
                </div>
                <textarea
                  rows={3}
                  value={autoReplyForm.auto_reply_message}
                  onChange={(e: React.ChangeEvent<HTMLTextAreaElement>) =>
                    setAutoReplyForm((prev) => ({
                      ...prev,
                      auto_reply_message: e.target.value,
                    }))
                  }
                  className="w-full px-3 py-2 rounded-xl border border-slate-300 resize-none text-slate-800 leading-relaxed"
                />
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setAutoReplyModalOpen(false)}
                  className="py-2.5 rounded-xl border border-slate-200 font-bold text-slate-600"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={settingsSaving}
                  className="py-2.5 rounded-xl bg-slate-900 text-white font-extrabold disabled:opacity-50"
                >
                  {settingsSaving ? "저장 중..." : "저장"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* 4) 로그인 비밀번호 변경 모달 */}
      {passwordModalOpen && (
        <div
          onClick={() => setPasswordModalOpen(false)}
          className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4"
        >
          <form
            onSubmit={handlePasswordChangeSubmit}
            onClick={(e: React.MouseEvent<HTMLFormElement>) =>
              e.stopPropagation()
            }
            className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div className="text-[15.5px] font-extrabold text-slate-900">
                🔑 로그인 비밀번호 변경
              </div>
              <button
                type="button"
                onClick={() => setPasswordModalOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-bold text-[13.5px]"
              >
                ✕
              </button>
            </div>

            <div className="p-5 space-y-4 text-[13.5px]">
              <div className="space-y-1">
                <div className="text-[12px] font-bold text-slate-600">
                  새 비밀번호 (6자리 이상)
                </div>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={pwForm.password}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setPwForm((prev) => ({
                      ...prev,
                      password: e.target.value,
                    }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300"
                />
              </div>

              <div className="space-y-1">
                <div className="text-[12px] font-bold text-slate-600">
                  새 비밀번호 확인
                </div>
                <input
                  type="password"
                  required
                  minLength={6}
                  value={pwForm.confirm}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) =>
                    setPwForm((prev) => ({
                      ...prev,
                      confirm: e.target.value,
                    }))
                  }
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300"
                />
              </div>

              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => setPasswordModalOpen(false)}
                  className="py-2.5 rounded-xl border border-slate-200 font-bold text-slate-600"
                >
                  취소
                </button>
                <button
                  type="submit"
                  disabled={settingsSaving}
                  className="py-2.5 rounded-xl bg-slate-900 text-white font-extrabold disabled:opacity-50"
                >
                  {settingsSaving ? "변경 중..." : "비밀번호 변경"}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* 5) 화면 글자 크기 설정 모달 */}
      {fontModalOpen && (
        <div
          onClick={() => setFontModalOpen(false)}
          className="fixed inset-0 z-50 bg-slate-900/55 flex items-center justify-center p-4"
        >
          <div
            onClick={(e: React.MouseEvent<HTMLDivElement>) =>
              e.stopPropagation()
            }
            className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
          >
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <div className="text-[15.5px] font-extrabold text-slate-900">
                  🔤 모바일 글자 크기 설정
                </div>
                <div className="text-[12px] text-slate-500 mt-0.5">
                  기기 설정과 무관하게 앱 전체 글자 크기를 바로 조절합니다
                </div>
              </div>
              <button
                type="button"
                onClick={() => setFontModalOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-bold text-[13.5px]"
              >
                ✕
              </button>
            </div>

            <div className="p-5 space-y-3.5 max-h-[78dvh] overflow-y-auto">
              {/* 실시간 미리보기 박스 */}
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-3.5 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11.5px] font-extrabold text-sky-700 bg-sky-50 border border-sky-200 px-2 py-0.5 rounded-full">
                    실시간 미리보기 ({Math.round(fontScale * 100)}%)
                  </span>
                  {Math.abs(fontScale - 1.0) >= 0.01 && (
                    <button
                      type="button"
                      onClick={() => applyMobileFontScale(1.0)}
                      className="text-[11.5px] font-bold text-slate-500 underline"
                    >
                      기본(100%) 복원
                    </button>
                  )}
                </div>
                <div className="text-[15px] font-extrabold text-slate-900">
                  주간 팀장 회의 사전 회의록 안내
                </div>
                <p className="text-[13.5px] text-slate-700 leading-relaxed">
                  결재 문서, 사내 메신저 대화, 휴가 신청 및 일정 목록의 글자 크기가 선택한 배율로 즉시 반영됩니다.
                </p>
              </div>

              {/* 5단계 프리셋 버튼 */}
              <div className="space-y-1.5">
                {MOBILE_FONT_SCALE_OPTIONS.map((opt) => {
                  const selected = Math.abs(fontScale - opt.scale) < 0.02;
                  return (
                    <button
                      key={opt.scale}
                      type="button"
                      onClick={() => applyMobileFontScale(opt.scale)}
                      className={`w-full px-3.5 py-2.5 rounded-2xl border text-left flex items-center justify-between gap-2 transition-all ${
                        selected
                          ? "bg-slate-900 text-white border-slate-900 shadow-sm"
                          : "bg-white text-slate-800 border-slate-200 hover:bg-slate-50"
                      }`}
                    >
                      <div>
                        <div className="text-[13.5px] font-extrabold">
                          {opt.label}
                        </div>
                        <div
                          className={`text-[11.5px] mt-0.5 ${
                            selected ? "text-slate-300" : "text-slate-500"
                          }`}
                        >
                          {opt.desc}
                        </div>
                      </div>
                      <span
                        className={`text-[12px] font-extrabold px-2 py-0.5 rounded-full shrink-0 ${
                          selected
                            ? "bg-sky-400 text-slate-950"
                            : "bg-slate-100 text-slate-600"
                        }`}
                      >
                        {Math.round(opt.scale * 100)}%
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* 미세 조절 (-4% / +4%) */}
              <div className="flex items-center justify-between gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => applyMobileFontScale(fontScale - 0.04)}
                  disabled={fontScale <= 0.72}
                  className="flex-1 py-2 rounded-xl border border-slate-200 bg-slate-50 font-extrabold text-[13px] text-slate-700 disabled:opacity-40"
                >
                  가 - 조금 작게
                </button>
                <button
                  type="button"
                  onClick={() => applyMobileFontScale(fontScale + 0.04)}
                  disabled={fontScale >= 1.29}
                  className="flex-1 py-2 rounded-xl border border-slate-200 bg-slate-50 font-extrabold text-[13px] text-slate-700 disabled:opacity-40"
                >
                  가 + 조금 크게
                </button>
              </div>

              <button
                type="button"
                onClick={() => setFontModalOpen(false)}
                className="w-full py-2.5 rounded-xl bg-slate-900 text-white font-extrabold text-[14px]"
              >
                완료
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 6) 파일 다운로드 없는 웹앱(PWA) 간편 설치 안내 모달 */}
      {installModalOpen && (
        <div
          onClick={() => setInstallModalOpen(false)}
          className="fixed inset-0 z-50 bg-slate-900/55 flex items-center justify-center p-4"
        >
          <div
            onClick={(e: React.MouseEvent<HTMLDivElement>) =>
              e.stopPropagation()
            }
            className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden"
          >
            <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between">
              <div className="flex items-center gap-2.5">
                <img
                  src="/favicon-teamflow-v2.svg?v=2026120702"
                  alt="팀플로우"
                  className="w-9 h-9 rounded-xl ring-1 ring-white/15"
                />
                <div>
                  <div className="text-[15px] font-extrabold">
                    팀플로우 앱 간편 설치
                  </div>
                  <div className="text-[11.5px] text-slate-300 mt-0.5">
                    APK 파일 다운로드 없이 3초 설치 · 자동 업데이트
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setInstallModalOpen(false)}
                className="w-8 h-8 rounded-full bg-white/10 text-white font-bold text-[13.5px]"
              >
                ✕
              </button>
            </div>

            <div className="p-5 space-y-3.5 text-[13.5px]">
              {isInstalledAppMode ? (
                <div className="rounded-2xl bg-emerald-50 border border-emerald-200 p-4 text-emerald-900 space-y-1">
                  <div className="font-extrabold">
                    ✅ 현재 팀플로우 앱 모드로 실행 중입니다
                  </div>
                  <p className="text-[12.5px] text-emerald-800 leading-relaxed">
                    홈 화면에 설치된 웹앱은 앞으로 기능이나 아이콘이 업데이트될 때 재설치 없이 자동으로 최신 버전이 반영됩니다.
                  </p>
                </div>
              ) : deferredInstallPrompt ? (
                <div className="space-y-3">
                  <p className="text-slate-700 leading-relaxed">
                    아래 버튼을 누르면 설치 파일을 내려받거나 보안 경고를 거칠 필요 없이 스마트폰 홈 화면에 <strong>팀플로우</strong> 앱이 바로 추가됩니다.
                  </p>
                  <button
                    type="button"
                    onClick={() => void handleEasyPwaInstall()}
                    className="w-full py-3 rounded-2xl bg-slate-900 text-white font-extrabold text-[14.5px] shadow-md"
                  >
                    📲 지금 홈 화면에 앱 바로 설치
                  </button>
                </div>
              ) : isIosDevice ? (
                <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 space-y-2.5 text-slate-800">
                  <div className="font-extrabold text-slate-900">
                    🍎 아이폰 · 아이패드 (Safari) 2단계 설치
                  </div>
                  <ol className="list-decimal list-inside space-y-1.5 text-[13px] text-slate-700 leading-relaxed">
                    <li>
                      브라우저 하단(또는 상단)의 <strong>공유 버튼 [⬆️]</strong>을 누릅니다.
                    </li>
                    <li>
                      메뉴에서 <strong>[홈 화면에 추가]</strong> → 우측 상단 <strong>[추가]</strong>를 누르면 홈 화면에 <strong>팀플로우</strong> 앱이 바로 생성됩니다.
                    </li>
                  </ol>
                </div>
              ) : (
                <div className="rounded-2xl bg-slate-50 border border-slate-200 p-4 space-y-2.5 text-slate-800">
                  <div className="font-extrabold text-slate-900">
                    🤖 안드로이드 · PC 브라우저 간편 설치
                  </div>
                  <ol className="list-decimal list-inside space-y-1.5 text-[13px] text-slate-700 leading-relaxed">
                    <li>
                      크롬/삼성인터넷 우측 상단(또는 하단) 메뉴 <strong>[⋮]</strong> 또는 <strong>[≡]</strong> 버튼을 누릅니다.
                    </li>
                    <li>
                      <strong>[앱 설치]</strong> 또는 <strong>[홈 화면에 추가 → 앱 설치]</strong>를 누르면 파일 다운로드 없이 앱으로 바로 설치됩니다.
                    </li>
                  </ol>
                </div>
              )}

              {inAndroidWeb && !inAndroidApk && (
                <div className="pt-2 border-t border-slate-100 flex items-center justify-between text-[12px] text-slate-500">
                  <span>기존 APK 설치 파일이 필요한 경우</span>
                  <button
                    type="button"
                    onClick={() => void handleDownloadAndroidApk()}
                    className="font-bold text-slate-600 underline"
                  >
                    APK 직접 다운로드
                  </button>
                </div>
              )}

              <button
                type="button"
                onClick={() => setInstallModalOpen(false)}
                className="w-full py-2.5 rounded-xl border border-slate-200 font-extrabold text-slate-700"
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 푸시 알림 상태 · 테스트 모달 */}
      {pushModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <div className="text-[15px] font-extrabold text-slate-900">
                  📲 모바일 푸시 알림 상태 · 테스트
                </div>
                <div className="text-[12.5px] text-slate-500 mt-0.5">
                  결재 · 사내 메신저 · 미팅 초대 실시간 알림
                </div>
              </div>
              <button
                type="button"
                onClick={() => setPushModalOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-bold text-[13.5px]"
              >
                ✕
              </button>
            </div>
            <div className="p-5 space-y-3 text-[13.5px]">
              <div className="rounded-2xl bg-slate-50 border border-slate-200/80 p-3.5 space-y-1.5">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-500">서버 FCM 연동</span>
                  <span
                    className={`font-extrabold ${
                      pushStatusInfo?.fcm_configured
                        ? "text-emerald-600"
                        : "text-amber-600"
                    }`}
                  >
                    {pushStatusLoading
                      ? "확인 중..."
                      : pushStatusInfo?.fcm_configured
                      ? `연결됨 (${pushStatusInfo.project_id})`
                      : "환경변수 설정 대기"}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-500">내 등록 기기 수</span>
                  <span className="font-extrabold text-slate-900">
                    {pushStatusInfo?.my_device_count ?? 0}대
                  </span>
                </div>
              </div>

              {pushStatusInfo?.my_devices &&
                pushStatusInfo.my_devices.length > 0 && (
                  <div className="space-y-1.5">
                    <div className="text-[12.5px] font-bold text-slate-500">
                      등록된 내 안드로이드 기기
                    </div>
                    {pushStatusInfo.my_devices.map((dev, i) => (
                      <div
                        key={i}
                        className="rounded-xl border border-slate-200 px-3 py-2 flex items-center justify-between text-[12.5px]"
                      >
                        <span className="font-bold text-slate-700 truncate">
                          {dev.device_label}
                        </span>
                        <span className="text-slate-400 font-mono shrink-0 ml-2">
                          …{dev.token_tail}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

              {pushActionMsg && (
                <div className="rounded-xl bg-indigo-50 border border-indigo-100 px-3 py-2.5 text-[12.5px] font-semibold text-indigo-900 leading-relaxed">
                  {pushActionMsg}
                </div>
              )}

              {!inAndroidApk && (
                <div className="rounded-2xl bg-sky-50/70 border border-sky-200 p-3.5 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-extrabold text-slate-800 text-[13px]">
                      웹앱(PWA) 브라우저 푸시
                    </span>
                    <span
                      className={`text-[12px] font-extrabold ${
                        webPushSubscribed ? "text-emerald-700" : "text-sky-700"
                      }`}
                    >
                      {webPushSubscribed ? "활성화됨 ✓" : "미등록"}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={pushStatusLoading}
                    onClick={() => void handleEnableWebPushOnMobile()}
                    className="w-full py-2 rounded-xl bg-slate-900 text-white text-[12.5px] font-extrabold disabled:opacity-50"
                  >
                    {webPushSubscribed
                      ? "🔔 웹앱 푸시 구독 갱신하기"
                      : "🔔 이 기기에서 웹앱 푸시 알림 켜기"}
                  </button>
                </div>
              )}

              <div className="grid grid-cols-2 gap-2 pt-1">
                <button
                  type="button"
                  disabled={pushStatusLoading}
                  onClick={() => void loadPushStatus()}
                  className="py-2.5 rounded-xl border border-slate-200 font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50"
                >
                  토큰 재동기화
                </button>
                <button
                  type="button"
                  disabled={pushStatusLoading}
                  onClick={() => void handleSendTestPush()}
                  className="py-2.5 rounded-xl bg-indigo-600 text-white font-extrabold hover:bg-indigo-700 disabled:opacity-50"
                >
                  테스트 푸시 발송
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* 메인 탭 뷰포트 */}
      <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
        {activeTab === "HOME" && (
          <HqMobileHomeTab onAction={handleQuickAction} />
        )}

        {activeTab === "APPROVALS" && (
          <HqMobileApprovalsTab
            key={`apr-${navLaunchId}`}
            defaultOpenCreate={openApprovalCreate}
            onJumpToLeaveRequest={() => {
              setNavLaunchId((n) => n + 1);
              setLeaveExpenseMode("LEAVE");
              setLeaveExpenseSheet("LEAVE_CREATE");
              setActiveTab("LEAVE_EXPENSE");
            }}
          />
        )}

        {activeTab === "LEAVE_EXPENSE" && (
          <HqMobileLeaveExpenseTab
            key={`le-${navLaunchId}`}
            defaultSubMode={leaveExpenseMode}
            defaultOpenSheet={leaveExpenseSheet}
          />
        )}

        {activeTab === "CALENDAR" && (
          <HqMobileCalendarTab
            key={`cal-${navLaunchId}`}
            defaultSubView={calendarSubView}
            defaultOpenAiRecorder={openAiRecorder}
            onJumpToLeaveRequest={() => {
              setNavLaunchId((n) => n + 1);
              setLeaveExpenseMode("LEAVE");
              setLeaveExpenseSheet("LEAVE_CREATE");
              setActiveTab("LEAVE_EXPENSE");
            }}
          />
        )}

        {activeTab === "MESSENGER" && (
          <HqMobileMessengerTab
            subTab={messengerSubTab}
            onSubTabChange={setMessengerSubTab}
            onChatRoomOpenChange={setIsChatRoomOpen}
            onActiveRoomIdChange={setActiveChatRoomId}
            initialOpenRoom={pendingChatRoom}
          />
        )}
      </div>

      {/* 하단 5탭 고정 내비게이션 바 */}
      {!(activeTab === "MESSENGER" && isChatRoomOpen) && (
        <nav className="bg-white border-t border-slate-200 px-1.5 pt-1.5 pb-[max(0.45rem,env(safe-area-inset-bottom))] grid grid-cols-5 shrink-0 z-20 select-none">
          {(
            [
              { key: "HOME", icon: "🏠", label: "홈", badge: 0 },
              {
                key: "APPROVALS",
                icon: "✍️",
                label: "결재",
                badge: pendingApprovalCount,
              },
              {
                key: "LEAVE_EXPENSE",
                icon: "🌴",
                label: "휴가·경비",
                badge: 0,
              },
              {
                key: "CALENDAR",
                icon: "📅",
                label: "일정·미팅",
                badge: 0,
              },
              {
                key: "MESSENGER",
                icon: "💬",
                label: "메신저",
                badge: unreadChatCount,
              },
            ] as const
          ).map((item) => {
            const active = activeTab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  if (item.key === "MESSENGER") {
                    if (activeTab !== "MESSENGER") {
                      setMessengerSubTab("list");
                      setActiveTab("MESSENGER");
                    } else {
                      setMessengerSubTab((prev: "new" | "list") =>
                        prev === "list" ? "new" : "list"
                      );
                    }
                    return;
                  }
                  if (item.key === "APPROVALS") setOpenApprovalCreate(false);
                  if (item.key === "LEAVE_EXPENSE") setLeaveExpenseSheet(null);
                  if (item.key === "CALENDAR") setOpenAiRecorder(false);
                  setActiveTab(item.key);
                }}
                className={`relative py-1 rounded-xl flex flex-col items-center justify-center gap-0.5 transition-colors ${
                  active ? "text-brand" : "text-slate-400 active:text-slate-600"
                }`}
              >
                <span className="text-[20px] leading-none relative">
                  {item.icon}
                  {item.badge > 0 && (
                    <span className="absolute -top-1 -right-2.5 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-600 text-white text-[10.5px] font-extrabold flex items-center justify-center ring-2 ring-white">
                      {item.badge > 99 ? "99+" : item.badge}
                    </span>
                  )}
                </span>
                <span
                  className={`text-[11.5px] ${
                    active ? "font-extrabold text-slate-900" : "font-semibold"
                  }`}
                >
                  {item.label}
                </span>
              </button>
            );
          })}
        </nav>
      )}
    </div>
  );
}
