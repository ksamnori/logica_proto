// src/app/(hq)/hq/m/page.tsx
"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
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
  exitHqAndroidApp,
  type HqForegroundPushBanner,
  type HqPushNavigationPayload,
  isAndroidMobileBrowser,
  isHqAndroidApk,
  mountHqAndroidBridge,
  syncSavedFcmTokenToServer,
  unregisterHqAndroidPushOnLogout,
} from "@/lib/hq/hqAndroidBridge";
import { consumeTopHqOverlayBack } from "@/lib/hq/overlayBackStack";
import { useHqHref } from "@/lib/hq/hqRoutes";

type MobileTabKey =
  | "HOME"
  | "APPROVALS"
  | "LEAVE_EXPENSE"
  | "CALENDAR"
  | "MESSENGER";

const TAB_HEADER_TITLES: Record<MobileTabKey, string> = {
  HOME: "본부 모바일 홈",
  APPROVALS: "전자결재 · 워크플로우",
  LEAVE_EXPENSE: "내 휴가 · 경비 정산",
  CALENDAR: "통합 일정 · 미팅",
  MESSENGER: "사내 메신저",
};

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
    logout,
  } = useHqShell();

  const [activeTab, setActiveTab] = useState<MobileTabKey>("HOME");
  const [navLaunchId, setNavLaunchId] = useState(0);
  const [profileMenuOpen, setProfileMenuOpen] = useState(false);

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
  const [isChatRoomOpen, setIsChatRoomOpen] = useState(false);
  const [activeChatRoomId, setActiveChatRoomId] = useState<string | null>(null);
  const [exitConfirmOpen, setExitConfirmOpen] = useState(false);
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
        };
      }>("/api/hq/push");
      if (res?.data) {
        setPushStatusInfo(res.data);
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

  const stateRef = useRef({
    exitConfirmOpen,
    pushModalOpen,
    profileMenuOpen,
    activeTab,
    isChatRoomOpen,
    activeChatRoomId,
  });
  useEffect(() => {
    stateRef.current = {
      exitConfirmOpen,
      pushModalOpen,
      profileMenuOpen,
      activeTab,
      isChatRoomOpen,
      activeChatRoomId,
    };
  }, [
    exitConfirmOpen,
    pushModalOpen,
    profileMenuOpen,
    activeTab,
    isChatRoomOpen,
    activeChatRoomId,
  ]);

  useEffect(() => {
    setInAndroidApk(isHqAndroidApk());
    setInAndroidWeb(isAndroidMobileBrowser());
  }, []);

  useEffect(() => {
    const cleanup = mountHqAndroidBridge({
      memberId: me?.instructor_id || null,
      onNavigateFromPush: navigateByPushPayload,
      onForegroundPush: (banner) => {
        const cur = stateRef.current;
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
        // 1순위: 이미지 원본 뷰어나 문서 미리보기 모달이 열려 있으면 먼저 닫기
        if (consumeTopHqOverlayBack()) {
          return;
        }
        const cur = stateRef.current;
        if (cur.exitConfirmOpen) {
          setExitConfirmOpen(false);
          return;
        }
        if (cur.pushModalOpen) {
          setPushModalOpen(false);
          return;
        }
        if (cur.profileMenuOpen) {
          setProfileMenuOpen(false);
          return;
        }
        if (cur.activeTab === "MESSENGER" && cur.isChatRoomOpen) {
          window.dispatchEvent(new CustomEvent("hq:android-back"));
          return;
        }
        if (cur.activeTab !== "HOME") {
          setActiveTab("HOME");
          return;
        }
        // 홈 탭에서 뒤로가기를 누르면 종료 확인 팝업 표시
        setExitConfirmOpen(true);
      },
    });
    return () => {
      cleanup();
      if (fgBannerTimerRef.current) {
        window.clearTimeout(fgBannerTimerRef.current);
      }
    };
  }, [me?.instructor_id, navigateByPushPayload]);

  const switchToDesktop = () => {
    try {
      localStorage.setItem("hq_prefer_desktop", "1");
    } catch {
      // ignore
    }
    router.push(hqHref("/hq"));
  };

  return (
    <div className="flex-1 flex flex-col min-h-0 w-full max-w-lg mx-auto bg-[#F5F7FA] sm:shadow-xl sm:border-x sm:border-slate-200 relative overflow-hidden">
      {/* 상단 모바일 헤더 (채팅방 내부 진입 시 공간 확보를 위해 숨김) */}
      {!(activeTab === "MESSENGER" && isChatRoomOpen) && (
        <header className="h-[60px] bg-white border-b border-slate-200 px-4 flex items-center justify-between gap-2 shrink-0 z-20">
          <button
            type="button"
            onClick={() => setActiveTab("HOME")}
            className="flex items-center gap-2.5 min-w-0 text-left"
          >
            <div className="relative w-8 h-8 rounded-xl bg-white border border-slate-200/90 flex items-center justify-center shadow-xs shrink-0 overflow-hidden">
              <img
                src={companyLogoUrl || "/favicon-hq.png"}
                alt="HQ"
                className="w-full h-full object-contain p-0.5 bg-white"
              />
            </div>
            <div className="min-w-0">
              <div className="text-[16.5px] font-extrabold text-slate-900 leading-tight truncate">
                {companySettings?.company_name || "(주)천종현수학연구소"}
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

            <div className="relative">
              <button
                type="button"
                onClick={() => setProfileMenuOpen((v) => !v)}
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
                  <div className="absolute right-0 top-full mt-2 w-56 rounded-2xl bg-white border border-slate-200 shadow-xl py-1.5 z-40 text-[13.5px]">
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
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 flex items-center gap-2"
                    >
                      <span>👤</span>
                      <span>내 프로필 · 부재중 설정</span>
                    </button>
                    {inAndroidApk && (
                      <button
                        type="button"
                        onClick={() => {
                          setProfileMenuOpen(false);
                          setPushModalOpen(true);
                          void loadPushStatus();
                        }}
                        className="w-full px-3.5 py-2.5 text-left font-bold text-indigo-700 hover:bg-indigo-50 flex items-center gap-2"
                      >
                        <span>📲</span>
                        <span>푸시 알림 상태 · 테스트</span>
                      </button>
                    )}
                    {inAndroidWeb && (
                      <button
                        type="button"
                        onClick={() => {
                          setProfileMenuOpen(false);
                          void handleDownloadAndroidApk();
                        }}
                        className="w-full px-3.5 py-2.5 text-left font-bold text-emerald-700 hover:bg-emerald-50 flex items-center gap-2"
                      >
                        <span>🤖</span>
                        <span>안드로이드 앱(APK) 설치</span>
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setProfileMenuOpen(false);
                        switchToDesktop();
                      }}
                      className="w-full px-3.5 py-2.5 text-left font-bold text-slate-700 hover:bg-slate-50 flex items-center gap-2"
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
                      className="w-full px-3.5 py-2.5 text-left font-bold text-rose-600 hover:bg-rose-50 flex items-center gap-2 border-t border-slate-100"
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


      {/* 홈 화면 뒤로가기 앱 종료 확인 팝업 */}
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
                종료를 누르면 본부 모바일 앱이 닫힙니다.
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

      {/* Android APK 푸시 알림 상태 · 테스트 모달 */}
      {pushModalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 flex items-center justify-center p-4">
          <div className="w-full max-w-sm rounded-3xl bg-white shadow-2xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between">
              <div>
                <div className="text-[15px] font-extrabold text-slate-900">
                  📲 안드로이드 네이티브 푸시 설정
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
            onChatRoomOpenChange={(open: boolean) => setIsChatRoomOpen(open)}
            onActiveRoomIdChange={(rid: string | null) =>
              setActiveChatRoomId(rid)
            }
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
