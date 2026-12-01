// src/lib/hq/hqAndroidBridge.ts
"use client";

import { hqFetch } from "./clientApi";

/**
 * Next.js/Vercel 빌드 시 @capacitor/* 패키지 의존성 없이도 안전하게 동작하도록
 * Capacitor Android WebView 런타임이 주입하는 window.Capacitor 객체를 동적으로 참조합니다.
 */
interface CapacitorPluginListenerHandle {
  remove: () => Promise<void> | void;
}

interface CapacitorRuntime {
  isNativePlatform?: () => boolean;
  getPlatform?: () => string;
  Plugins?: {
    PushNotifications?: {
      checkPermissions: () => Promise<{ receive: string }>;
      requestPermissions: () => Promise<{ receive: string }>;
      createChannel?: (channel: {
        id: string;
        name: string;
        description?: string;
        importance?: number;
        visibility?: number;
        sound?: string;
        vibration?: boolean;
      }) => Promise<void>;
      register: () => Promise<void>;
      addListener: (
        eventName: string,
        listenerFunc: (event: any) => void
      ) => Promise<CapacitorPluginListenerHandle> | CapacitorPluginListenerHandle;
      getDeliveredNotifications?: () => Promise<{
        notifications?: Array<{
          id: string;
          tag?: string;
          data?: Record<string, string>;
        }>;
      }>;
      removeDeliveredNotifications?: (opts: {
        notifications: Array<{ id: string; tag?: string }>;
      }) => Promise<void>;
    };
    App?: {
      addListener: (
        eventName: "backButton" | "appStateChange" | "pause" | "resume",
        listenerFunc: (event: { canGoBack?: boolean; isActive?: boolean }) => void
      ) => Promise<CapacitorPluginListenerHandle> | CapacitorPluginListenerHandle;
      exitApp?: () => void;
    };
    StatusBar?: {
      setBackgroundColor?: (opts: { color: string }) => Promise<void>;
      setStyle?: (opts: { style: "DARK" | "LIGHT" | "DEFAULT" }) => Promise<void>;
      setOverlaysWebView?: (opts: { overlay: boolean }) => Promise<void>;
    };
  };
}

export const LOCAL_FCM_TOKEN_KEY = "hq_android_fcm_token_v1";

function getCapRuntime(): CapacitorRuntime | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { Capacitor?: CapacitorRuntime };
  return w.Capacitor || null;
}

export function isHqAndroidApk(): boolean {
  const cap = getCapRuntime();
  if (!cap) return false;
  try {
    return Boolean(
      cap.isNativePlatform?.() && cap.getPlatform?.() === "android"
    );
  } catch {
    return false;
  }
}

function setNativeAppActiveState(active: boolean): void {
  if (typeof window === "undefined") return;
  const w = window as unknown as { _hqNativeAppActive?: boolean };
  const prev = w._hqNativeAppActive;
  w._hqNativeAppActive = active;
  if (prev !== active) {
    window.dispatchEvent(
      new CustomEvent("hq:app-visibility-change", {
        detail: { visible: active },
      })
    );
  }
}

/**
 * 현재 사용자가 앱/브라우저 화면을 실제로 보고 있는 활성 포그라운드 상태인지 판별
 * - 모바일 홈 버튼 / 화면 잠금 / 앱 전환 시 즉시 false 반환 (백그라운드 읽음 오처리 원천 차단)
 * - 안드로이드 APK에서는 가상 키보드 업/다운 시 document.hasFocus() 흔들림에 영향받지 않도록
 *   document.visibilityState + Capacitor 네이티브 Activity 활성 상태(_hqNativeAppActive)로 판별
 */
export function isHqAppActivelyVisible(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  if (document.visibilityState !== "visible" || document.hidden) {
    return false;
  }
  const w = window as unknown as { _hqNativeAppActive?: boolean };
  if (isHqAndroidApk()) {
    return w._hqNativeAppActive !== false;
  }
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

export function isAndroidMobileBrowser(): boolean {
  if (typeof navigator === "undefined") return false;
  if (isHqAndroidApk()) return false;
  const ua = navigator.userAgent || "";
  return /Android/i.test(ua) && !/iPhone|iPad|iPod/i.test(ua);
}

export interface HqPushNavigationPayload {
  targetTab?: string;
  subView?: string;
  approvalId?: string;
  roomId?: string;
  roomName?: string;
  meetingId?: string;
  eventType?: string;
}

export interface HqForegroundPushBanner {
  id: string;
  title: string;
  body: string;
  data: HqPushNavigationPayload;
}

export function exitHqAndroidApp(): void {
  const cap = getCapRuntime();
  try {
    cap?.Plugins?.App?.exitApp?.();
  } catch {
    // ignore
  }
}

export async function syncSavedFcmTokenToServer(): Promise<boolean> {
  if (!isHqAndroidApk()) return false;
  try {
    const saved = localStorage.getItem(LOCAL_FCM_TOKEN_KEY) || "";
    if (!saved) {
      const cap = getCapRuntime();
      await cap?.Plugins?.PushNotifications?.register();
      return true;
    }
    await hqFetch("/api/hq/push", {
      method: "POST",
      body: {
        action: "REGISTER_TOKEN",
        token: saved,
        device_label: getFriendlyAndroidModel(),
      },
    });
    return true;
  } catch {
    return false;
  }
}

export async function unregisterHqAndroidPushOnLogout(): Promise<void> {
  if (!isHqAndroidApk()) return;
  try {
    const saved = localStorage.getItem(LOCAL_FCM_TOKEN_KEY) || "";
    await hqFetch("/api/hq/push", {
      method: "POST",
      body: {
        action: "UNREGISTER_TOKEN",
        token: saved || undefined,
      },
    });
  } catch {
    // ignore
  }
}

function getFriendlyAndroidModel(): string {
  if (typeof navigator === "undefined") return "Android APK";
  const ua = navigator.userAgent || "";
  const match = ua.match(/Android\s+([0-9.]+);\s*([^;)]+)/i);
  if (match) {
    return `Android ${match[1]} · ${match[2].replace(/Build\/.*$/i, "").trim()}`;
  }
  return "Android APK";
}

export function mountHqAndroidBridge(callbacks: {
  memberId?: string | null;
  onNavigateFromPush: (data: HqPushNavigationPayload) => void;
  onForegroundPush: (banner: HqForegroundPushBanner) => void;
  onHardwareBack: () => void;
}): () => void {
  if (!isHqAndroidApk()) {
    return () => {};
  }

  const cap = getCapRuntime();
  const handles: CapacitorPluginListenerHandle[] = [];
  let disposed = false;

  const trackHandle = async (
    maybePromise:
      | Promise<CapacitorPluginListenerHandle>
      | CapacitorPluginListenerHandle
      | undefined
  ) => {
    if (!maybePromise) return;
    try {
      const handle = await maybePromise;
      if (disposed) {
        await handle?.remove?.();
      } else if (handle) {
        handles.push(handle);
      }
    } catch {
      // ignore
    }
  };

  // 1) 상단 상태바 색상·아이콘 정렬 (흰색 헤더 + 어두운 아이콘)
  const statusBar = cap?.Plugins?.StatusBar;
  if (statusBar) {
    void statusBar.setOverlaysWebView?.({ overlay: false }).catch(() => {});
    void statusBar.setBackgroundColor?.({ color: "#FFFFFF" }).catch(() => {});
    void statusBar.setStyle?.({ style: "LIGHT" }).catch(() => {});
  }

  // 2) 안드로이드 물리 뒤로가기 버튼 및 포그라운드/백그라운드(홈 버튼) 생명주기 감지
  const appPlugin = cap?.Plugins?.App;
  if (appPlugin?.addListener) {
    void trackHandle(
      appPlugin.addListener("backButton", () => {
        callbacks.onHardwareBack();
      })
    );
    void trackHandle(
      appPlugin.addListener("appStateChange", (state: { isActive?: boolean }) => {
        setNativeAppActiveState(state?.isActive !== false);
      })
    );
    void trackHandle(
      appPlugin.addListener("pause", () => {
        setNativeAppActiveState(false);
      })
    );
    void trackHandle(
      appPlugin.addListener("resume", () => {
        setNativeAppActiveState(true);
      })
    );
  }

  // 3) 네이티브 FCM 푸시 권한 요청 · 고우선순위 채널 생성 · 토큰 서버 동기화
  const pushPlugin = cap?.Plugins?.PushNotifications;
  if (pushPlugin && callbacks.memberId) {
    void trackHandle(
      pushPlugin.addListener("registration", async (tokenObj: { value?: string }) => {
        const fcmToken = String(tokenObj?.value || "").trim();
        if (!fcmToken) return;
        try {
          localStorage.setItem(LOCAL_FCM_TOKEN_KEY, fcmToken);
        } catch {
          // ignore
        }
        try {
          await hqFetch("/api/hq/push", {
            method: "POST",
            body: {
              action: "REGISTER_TOKEN",
              token: fcmToken,
              device_label: getFriendlyAndroidModel(),
            },
          });
        } catch {
          // ignore
        }
      })
    );

    void trackHandle(
      pushPlugin.addListener("pushNotificationReceived", (notification: any) => {
        const rawData = (notification?.data || {}) as Record<string, string>;
        const title = String(
          notification?.title || rawData.title || "본부 새 알림"
        );
        const body = String(notification?.body || rawData.body || "");
        callbacks.onForegroundPush({
          id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          title,
          body,
          data: rawData,
        });
      })
    );

    void trackHandle(
      pushPlugin.addListener("pushNotificationActionPerformed", (action: any) => {
        const rawData = (action?.notification?.data || {}) as HqPushNavigationPayload;
        callbacks.onNavigateFromPush(rawData);
      })
    );

    void (async () => {
      try {
        await pushPlugin.createChannel?.({
          id: "hq_default_high",
          name: "본부 업무 알림 (결재·메신저·일정)",
          description: "전자결재, 사내 메신저, 미팅 일정 실시간 푸시 알림",
          importance: 5,
          visibility: 1,
          vibration: true,
        });
      } catch {
        // ignore on older WebView
      }

      try {
        let perm = await pushPlugin.checkPermissions();
        if (perm.receive === "prompt" || perm.receive === "prompt-with-rationale") {
          perm = await pushPlugin.requestPermissions();
        }
        if (perm.receive === "granted") {
          await pushPlugin.register();
        }
      } catch {
        // ignore if google-services.json not configured yet
      }
    })();
  }

  return () => {
    disposed = true;
    handles.forEach((h) => {
      try {
        void h.remove();
      } catch {
        // ignore
      }
    });
  };
}

export async function dismissDeliveredChatRoomNotifications(
  roomId: string
): Promise<void> {
  if (!roomId || !isHqAndroidApk()) return;
  try {
    const pushPlugin = getCapRuntime()?.Plugins?.PushNotifications;
    if (
      !pushPlugin?.getDeliveredNotifications ||
      !pushPlugin?.removeDeliveredNotifications
    ) {
      return;
    }
    const res = await pushPlugin.getDeliveredNotifications();
    const matched = (res?.notifications || []).filter(
      (n: { id: string; tag?: string; data?: Record<string, string> }) =>
        String(n?.data?.roomId || "") === String(roomId)
    );
    if (matched.length > 0) {
      await pushPlugin.removeDeliveredNotifications({
        notifications: matched.map((n: { id: string; tag?: string }) => ({
          id: n.id,
          tag: n.tag,
        })),
      });
    }
  } catch {
    // ignore
  }
}
