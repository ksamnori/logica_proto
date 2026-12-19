// src/lib/hq/hqAndroidBridge.ts
"use client";

import { hqFetch } from "./clientApi";

/**
 * Next.js/Vercel 빌드 시 @capacitor/* 패키지 의존성 없이도 안전하게 동작하도록
 * Capacitor Android WebView 런타임이 주입하는 window.Capacitor 객체를 동적으로 참조합니다.
 */
interface DeliveredOsNotification {
  id: number | string;
  tag?: string | null;
  title?: string | null;
  body?: string | null;
  group?: string | null;
  groupSummary?: boolean;
  data?: Record<string, unknown>;
}

interface NormalizedDeliveredNotification {
  raw: DeliveredOsNotification;
  numId: number;
  tag: string;
  title: string;
  body: string;
  isSummary: boolean;
  data: Record<string, unknown>;
}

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
        notifications?: DeliveredOsNotification[];
      }>;
      removeDeliveredNotifications?: (opts: {
        notifications: Array<{ id: number; tag?: string }>;
      }) => Promise<void>;
      removeAllDeliveredNotifications?: () => Promise<void>;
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

function normalizeDeliveredNotification(
  n: DeliveredOsNotification
): NormalizedDeliveredNotification {
  const data =
    n?.data && typeof n.data === "object"
      ? (n.data as Record<string, unknown>)
      : {};
  const parsedId = Number(n?.id);
  const numId = Number.isFinite(parsedId) ? parsedId : 0;
  const tag = typeof n?.tag === "string" ? n.tag : "";
  const title = String(
    n?.title ??
      data["title"] ??
      data["android.title"] ??
      data["gcm.notification.title"] ??
      ""
  ).trim();
  const body = String(
    n?.body ??
      data["body"] ??
      data["android.text"] ??
      data["gcm.notification.body"] ??
      ""
  ).trim();
  const isSummary = Boolean(
    n?.groupSummary || tag === "ranker_group" || numId === 2147483647
  );
  return { raw: n, numId, tag, title, body, isSummary, data };
}

async function runDeliveredNotificationRemovalPass(
  predicate: (item: NormalizedDeliveredNotification) => boolean
): Promise<void> {
  if (!isHqAndroidApk()) return;
  try {
    const pushPlugin = getCapRuntime()?.Plugins?.PushNotifications;
    if (
      !pushPlugin?.getDeliveredNotifications ||
      !pushPlugin?.removeDeliveredNotifications
    ) {
      return;
    }

    const res = await pushPlugin.getDeliveredNotifications();
    const rawList = Array.isArray(res?.notifications) ? res.notifications : [];
    if (rawList.length === 0) return;

    const normalized = rawList.map(normalizeDeliveredNotification);
    const toRemove = normalized.filter(
      (item) => !item.isSummary && predicate(item)
    );
    if (toRemove.length === 0) return;

    const removePayload = toRemove.map((item) => {
      const entry: { id: number; tag?: string } = { id: item.numId };
      if (item.tag.length > 0) {
        entry.tag = item.tag;
      }
      return entry;
    });

    await pushPlugin.removeDeliveredNotifications({
      notifications: removePayload,
    });

    // 실제 알림이 모두 제거되고 안드로이드 OS 자동 그룹 요약(summary) 껍데기만 남은 경우 전체 정리
    const removedSet = new Set(toRemove);
    const remainingReal = normalized.filter(
      (item) => !item.isSummary && !removedSet.has(item)
    );
    if (remainingReal.length === 0) {
      await pushPlugin.removeAllDeliveredNotifications?.();
    }
  } catch {
    // ignore native bridge error
  }
}

async function removeDeliveredNotificationsWithRetry(
  predicate: (item: NormalizedDeliveredNotification) => boolean
): Promise<void> {
  if (!isHqAndroidApk()) return;
  await runDeliveredNotificationRemovalPass(predicate);
  if (typeof window !== "undefined") {
    window.setTimeout(() => {
      void runDeliveredNotificationRemovalPass(predicate);
    }, 450);
  }
}

function matchesChatRoomNotification(
  item: NormalizedDeliveredNotification,
  roomId: string,
  roomName?: string
): boolean {
  const cleanId = String(roomId || "").trim();
  if (!cleanId) return false;
  if (item.tag === `hq_chat__${cleanId}`) return true;
  if (String(item.data.roomId || "") === cleanId) return true;

  // 이전 버전(태그 미지정 FCM-Notification) 알림 호환 매칭
  const cleanName = String(roomName || "")
    .replace(/\(나\)$/g, "")
    .trim();
  if (
    cleanName &&
    (!item.tag || item.tag.startsWith("FCM-Notification")) &&
    item.title.startsWith("💬")
  ) {
    const strippedTitle = item.title.replace(/^💬\s*/, "").trim();
    if (strippedTitle === cleanName || strippedTitle.includes(cleanName)) {
      return true;
    }
    const firstToken = cleanName.split(/\s+/)[0] || "";
    if (firstToken.length >= 2 && strippedTitle.startsWith(firstToken)) {
      return true;
    }
  }
  return false;
}

async function closeWebPushNotificationsByPredicate(
  predicate: (notif: Notification) => boolean
): Promise<void> {
  if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) {
    return;
  }
  try {
    const reg = await navigator.serviceWorker.getRegistration("/");
    if (!reg || typeof reg.getNotifications !== "function") return;
    const list = await reg.getNotifications();
    for (const n of list || []) {
      if (predicate(n)) {
        n.close();
      }
    }
  } catch {
    // ignore serviceWorker lookup error
  }
}

/**
 * 특정 대화방을 열거나 포그라운드로 복귀하여 확인했을 때 상단바의 해당 대화방 알림 제거
 */
export async function dismissDeliveredChatRoomNotifications(
  roomId: string,
  roomName?: string
): Promise<void> {
  if (!roomId) return;
  const cleanId = String(roomId).trim();
  if (!isHqAndroidApk()) {
    await closeWebPushNotificationsByPredicate(
      (n) =>
        n.tag === `hq_chat__${cleanId}` ||
        String((n as any).data?.roomId || "") === cleanId
    );
    return;
  }
  await removeDeliveredNotificationsWithRetry((item) =>
    matchesChatRoomNotification(item, roomId, roomName)
  );
}

/**
 * 메신저 대화방 목록 조회 시 이미 미읽음 수가 0개인 방들의 잔여 상단바 알림 일괄 제거
 */
export async function dismissReadChatRoomsNotifications(
  readRooms: Array<{ roomId: string; roomName?: string }>,
  allRoomsRead = false
): Promise<void> {
  if (readRooms.length === 0 && !allRoomsRead) return;
  if (!isHqAndroidApk()) {
    const readIdSet = new Set(readRooms.map((r) => String(r.roomId).trim()));
    await closeWebPushNotificationsByPredicate((n) => {
      const tag = String(n.tag || "");
      const dataRoomId = String((n as any).data?.roomId || "");
      if (allRoomsRead) {
        return tag.startsWith("hq_chat__") || Boolean(dataRoomId);
      }
      return (
        (dataRoomId && readIdSet.has(dataRoomId)) ||
        Array.from(readIdSet).some((id) => tag === `hq_chat__${id}`)
      );
    });
    return;
  }
  await removeDeliveredNotificationsWithRetry((item) => {
    if (allRoomsRead) {
      if (item.tag.startsWith("hq_chat__")) return true;
      if (String(item.data.targetTab || "").toUpperCase() === "MESSENGER") {
        return true;
      }
      if (item.title.startsWith("💬")) return true;
    }
    return readRooms.some((r) =>
      matchesChatRoomNotification(item, r.roomId, r.roomName)
    );
  });
}

/**
 * 전자결재·근무승인·참조 문서를 열람했을 때 해당 상단바 알림 제거
 */
export async function dismissDeliveredApprovalNotifications(opts: {
  approvalId?: string;
  docTitle?: string;
  clearNonPendingIds?: string[];
  clearAllApprovals?: boolean;
}): Promise<void> {
  if (!isHqAndroidApk()) return;
  const targetIdSet = new Set<string>();
  if (opts.approvalId) targetIdSet.add(String(opts.approvalId).trim());
  for (const id of opts.clearNonPendingIds || []) {
    if (id) targetIdSet.add(String(id).trim());
  }
  const cleanTitle = String(opts.docTitle || "").trim();

  if (
    targetIdSet.size === 0 &&
    !cleanTitle &&
    !opts.clearAllApprovals
  ) {
    return;
  }

  await removeDeliveredNotificationsWithRetry((item) => {
    if (opts.clearAllApprovals) {
      if (item.tag.startsWith("hq_approval__")) return true;
      if (String(item.data.targetTab || "").toUpperCase() === "APPROVALS") {
        return true;
      }
      if (/(결재|근무 승인|참조 문서)/.test(item.title)) return true;
    }

    if (item.tag.startsWith("hq_approval__")) {
      const idFromTag = item.tag.slice("hq_approval__".length);
      if (targetIdSet.has(idFromTag)) return true;
    }

    const dataApprovalId = String(item.data.approvalId || "").trim();
    if (dataApprovalId && targetIdSet.has(dataApprovalId)) {
      return true;
    }

    if (
      cleanTitle &&
      (!item.tag || item.tag.startsWith("FCM-Notification")) &&
      /(결재|근무 승인|참조 문서)/.test(item.title) &&
      item.body.includes(cleanTitle)
    ) {
      return true;
    }

    return false;
  });
}

/**
 * 미팅·일정 탭 또는 특정 미팅 상세를 확인했을 때 상단바 미팅 알림 제거
 */
export async function dismissDeliveredMeetingNotifications(opts: {
  meetingId?: string;
  meetingTitle?: string;
  clearAllMeetings?: boolean;
}): Promise<void> {
  if (!isHqAndroidApk()) return;
  const cleanId = String(opts.meetingId || "").trim();
  const cleanTitle = String(opts.meetingTitle || "").trim();
  if (!cleanId && !cleanTitle && !opts.clearAllMeetings) return;

  await removeDeliveredNotificationsWithRetry((item) => {
    if (opts.clearAllMeetings) {
      if (item.tag.startsWith("hq_meeting__")) return true;
      if (String(item.data.targetTab || "").toUpperCase() === "MEETINGS") {
        return true;
      }
      if (item.title.startsWith("📅")) return true;
    }
    if (cleanId) {
      if (item.tag === `hq_meeting__${cleanId}`) return true;
      if (String(item.data.meetingId || "") === cleanId) return true;
    }
    if (
      cleanTitle &&
      (!item.tag || item.tag.startsWith("FCM-Notification")) &&
      item.title.startsWith("📅") &&
      item.body.includes(cleanTitle)
    ) {
      return true;
    }
    return false;
  });
}

/**
 * 푸시 테스트 알림을 앱 진입 시 자동 정리
 */
export async function dismissDeliveredTestNotifications(): Promise<void> {
  if (!isHqAndroidApk()) return;
  await removeDeliveredNotificationsWithRetry(
    (item) =>
      item.tag === "hq_test_push" ||
      String(item.data.eventType || "") === "TEST_PUSH" ||
      item.title.includes("푸시 테스트")
  );
}
