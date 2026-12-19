// src/components/common/DesktopPushManager.tsx
"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { hqFetch } from "@/lib/hq/clientApi";
import {
  getChatMessagePreview,
  hasValidSupabaseUserSession,
} from "@/lib/hq/chatMessageHelper";
import { isHqAndroidApk } from "@/lib/hq/hqAndroidBridge";
import { useHqHref } from "@/lib/hq/hqRoutes";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import { supabase } from "@/lib/supabase";

interface IncomingWebPushToast {
  id: string;
  title: string;
  body: string;
  roomId?: string;
  roomName?: string;
  url?: string;
}

interface RoomCacheEntry {
  isMember: boolean;
  title: string;
  roomType: string;
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; i += 1) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function detectDesktopBrowserLabel(): string {
  if (typeof navigator === "undefined") return "Web Browser";
  const ua = navigator.userAgent || "";
  const isStandalone =
    typeof window !== "undefined" &&
    (window.matchMedia?.("(display-mode: standalone)")?.matches ||
      (navigator as unknown as { standalone?: boolean }).standalone === true);
  const os = /Android/i.test(ua)
    ? "Android"
    : /iPhone|iPad|iPod/i.test(ua)
      ? "iOS"
      : /Windows/i.test(ua)
        ? "Windows"
        : /Macintosh|Mac OS/i.test(ua)
          ? "macOS"
          : /Linux/i.test(ua)
            ? "Linux"
            : "Web";
  const browser = /SamsungBrowser/i.test(ua)
    ? "Samsung Internet"
    : /Whale/i.test(ua)
      ? "Whale"
      : /Edg\//i.test(ua)
        ? "Edge"
        : /Firefox/i.test(ua)
          ? "Firefox"
          : /Chrome|CriOS/i.test(ua)
            ? "Chrome"
            : /Safari/i.test(ua)
              ? "Safari"
              : "Browser";
  return `${os} · ${browser}${isStandalone ? " (앱)" : ""}`;
}

export function isWebPushSupportedInBrowser(): boolean {
  if (typeof window === "undefined") return false;
  if (isHqAndroidApk()) return false;
  return (
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    "Notification" in window &&
    window.isSecureContext
  );
}

export async function ensureServiceWorkerAndSubscribe(
  portal: "hq" | "academy"
): Promise<{ subscribed: boolean; endpoint?: string; error?: string }> {
  if (!isWebPushSupportedInBrowser()) {
    return {
      subscribed: false,
      error: "현재 브라우저는 Web Push를 지원하지 않습니다. (HTTPS 또는 localhost 필요)",
    };
  }

  const reg = await navigator.serviceWorker.register("/sw-messenger.js", {
    scope: "/",
    updateViaCache: "none",
  });
  void reg.update().catch(() => {});
  await navigator.serviceWorker.ready;

  const metaRes = await hqFetch<{
    success: boolean;
    data?: { web_push_public_key?: string };
  }>("/api/hq/push");

  const publicKey = String(metaRes?.data?.web_push_public_key || "").trim();
  if (!publicKey) {
    return { subscribed: false, error: "서버 Web Push 키를 불러오지 못했습니다." };
  }

  let sub = await reg.pushManager.getSubscription();
  if (!sub) {
    sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: urlBase64ToUint8Array(publicKey),
    });
  }

  const subJson = sub.toJSON();
  if (!subJson?.endpoint || !subJson.keys?.p256dh || !subJson.keys?.auth) {
    return { subscribed: false, error: "브라우저 푸시 구독 정보를 생성하지 못했습니다." };
  }

  await hqFetch("/api/hq/push", {
    method: "POST",
    body: {
      action: "REGISTER_WEB_PUSH",
      portal,
      device_label: detectDesktopBrowserLabel(),
      subscription: {
        endpoint: subJson.endpoint,
        keys: {
          p256dh: subJson.keys.p256dh,
          auth: subJson.keys.auth,
        },
      },
    },
  });

  return { subscribed: true, endpoint: subJson.endpoint };
}

/**
 * 데스크톱 웹 전역 알림 매니저 (듀얼 엔진):
 * 1) 탭이 열려 있을 때(백그라운드·최소화·다른 창 작업 포함): Supabase Realtime INSERT 즉시 감지 -> OS 우측하단 네이티브 알림 + 인앱 토스트 표시 (모바일/외부 서버에서 보낸 메시지도 100% 수신)
 * 2) 탭이 완전히 닫혀 있을 때: W3C Web Push(sw-messenger.js) 백그라운드 수신 -> OS 우측하단 네이티브 알림 표시
 * 3) 동일 message_id 태그(`logica-msg-<id>`) 공유로 중복 울림 원천 방지
 */
export function DesktopPushManager({
  portal,
  instId,
}: {
  portal: "hq" | "academy";
  instId?: string;
}) {
  const router = useRouter();
  const hqHref = useHqHref();
  const [toasts, setToasts] = useState<IncomingWebPushToast[]>([]);
  const timersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(
    new Map()
  );
  const roomCacheRef = useRef<Map<string, RoomCacheEntry>>(new Map());
  const senderCacheRef = useRef<Map<string, string>>(new Map());
  const shownMessageIdsRef = useRef<Set<string>>(new Set());

  const openChatRoom = useCallback(
    (payload: {
      roomId?: string;
      roomName?: string;
      targetTab?: string;
      url?: string;
    }) => {
      const roomId = String(payload.roomId || "").trim();
      const roomName = String(payload.roomName || "대화방").trim();
      const targetTab = String(payload.targetTab || "").trim();
      if (portal === "hq") {
        const curPath =
          typeof window !== "undefined" ? window.location.pathname : "";
        const onMobilePortal =
          curPath === "/hq/m" ||
          curPath.startsWith("/hq/m/") ||
          curPath === "/m" ||
          curPath.startsWith("/m/");
        if (onMobilePortal) {
          window.dispatchEvent(
            new CustomEvent("hq:mobile-open-chat-room", {
              detail: { roomId, roomName, targetTab },
            })
          );
          return;
        }
        if (roomId) {
          const handoff = { roomId, roomName, draftText: "" };
          try {
            sessionStorage.setItem(
              "hq_messenger_open_room",
              JSON.stringify(handoff)
            );
          } catch {
            // ignore
          }
          window.dispatchEvent(
            new CustomEvent("hq:open-messenger-room", { detail: handoff })
          );
          router.push(
            `${hqHref("/hq/messenger")}?roomId=${encodeURIComponent(roomId)}`
          );
          return;
        }
        router.push(hqHref("/hq/messenger"));
        return;
      }

      if (roomId) {
        router.push(`/messenger?room=${encodeURIComponent(roomId)}`);
      } else if (payload.url) {
        router.push(payload.url);
      } else {
        router.push("/messenger");
      }
    },
    [portal, router, hqHref]
  );

  const enqueueInAppToast = useCallback(
    (item: Omit<IncomingWebPushToast, "id">, dedupKey?: string) => {
      const id =
        dedupKey || `toast-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      setToasts((prev) => {
        if (prev.some((x) => x.id === id)) return prev;
        return [...prev.slice(-2), { ...item, id }];
      });
      const existing = timersRef.current.get(id);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        timersRef.current.delete(id);
        setToasts((prev) => prev.filter((x) => x.id !== id));
      }, 6000);
      timersRef.current.set(id, timer);
    },
    []
  );

  const dismissToast = useCallback((id: string) => {
    const t = timersRef.current.get(id);
    if (t) {
      clearTimeout(t);
      timersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  // 이미 알림이 허용된 브라우저라면 조용히 SW 등록 + 구독 동기화 (모바일 웹앱 복귀 시에도 주기적 자가 복구)
  useEffect(() => {
    if (!instId || !isWebPushSupportedInBrowser()) return;
    let lastSyncedAt = 0;

    const syncSubscriptionIfGranted = (force = false) => {
      if (Notification.permission === "granted") {
        const now = Date.now();
        if (!force && now - lastSyncedAt < 20 * 60_000) return;
        lastSyncedAt = now;
        void ensureServiceWorkerAndSubscribe(portal)
          .then((res) => {
            if (res.subscribed) {
              window.dispatchEvent(new CustomEvent("logica:web-push-state"));
            }
          })
          .catch(() => {});
      } else {
        navigator.serviceWorker
          .register("/sw-messenger.js", { scope: "/", updateViaCache: "none" })
          .catch(() => {});
      }
    };

    syncSubscriptionIfGranted(true);

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        syncSubscriptionIfGranted(false);
      }
    };
    const onForceResync = () => syncSubscriptionIfGranted(true);

    document.addEventListener("visibilitychange", onVisibility);
    window.addEventListener("online", onForceResync);
    window.addEventListener("logica:resync-web-push", onForceResync);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("online", onForceResync);
      window.removeEventListener("logica:resync-web-push", onForceResync);
    };
  }, [instId, portal]);

  // 실시간 메시지 수신 리스너 (탭이 열려 있는 동안 다른 창 작업·최소화 상태에서도 즉시 OS 우측하단 토스트 표시)
  useEffect(() => {
    if (!instId || isHqAndroidApk()) return;

    let cancelled = false;

    // 내 참여 대화방 캐시 초기 적재 (anon 42501 차단)
    void (async () => {
      let rows: any[] | null = null;
      if (await hasValidSupabaseUserSession()) {
        const { data, error } = await supabase
          .from("internal_chat_member")
          .select("room_id, is_active, internal_chat_room(title, room_type)")
          .eq("instructor_id", instId);
        if (!error && data) rows = data as any[];
      }
      if (!rows) {
        const srv = await hqFetch<{
          success: boolean;
          data?: { memberRows?: any[] };
        }>("/api/hq/messenger", {
          method: "POST",
          body: { action: "LIST_ROOMS" },
        }).catch(() => null);
        rows = srv?.data?.memberRows || null;
      }
      if (cancelled || !rows) return;
      for (const row of rows) {
        const rId = String(row.room_id || "");
        if (!rId) continue;
        const meta = Array.isArray(row.internal_chat_room)
          ? row.internal_chat_room[0]
          : row.internal_chat_room;
        const roomType = String(meta?.room_type || "DIRECT").toUpperCase();
        roomCacheRef.current.set(rId, {
          isMember: roomType === "DIRECT" || row.is_active !== false,
          title: String(meta?.title || "대화방"),
          roomType,
        });
      }
    })();

    const resolveRoomInfo = async (
      roomId: string
    ): Promise<RoomCacheEntry | null> => {
      const cached = roomCacheRef.current.get(roomId);
      if (cached && cached.isMember) return cached;

      if (!(await hasValidSupabaseUserSession())) {
        return {
          isMember: false,
          title: "",
          roomType: "",
        };
      }

      const { data } = await supabase
        .from("internal_chat_member")
        .select("room_id, is_active, internal_chat_room(title, room_type)")
        .eq("room_id", roomId)
        .eq("instructor_id", instId)
        .maybeSingle();

      if (!data) {
        return {
          isMember: false,
          title: "",
          roomType: "",
        };
      }

      const meta = Array.isArray((data as any).internal_chat_room)
        ? (data as any).internal_chat_room[0]
        : (data as any).internal_chat_room;
      const roomType = String(meta?.room_type || "DIRECT").toUpperCase();
      const entry: RoomCacheEntry = {
        isMember: roomType === "DIRECT" || (data as any).is_active !== false,
        title: String(meta?.title || "대화방"),
        roomType,
      };
      roomCacheRef.current.set(roomId, entry);
      return entry;
    };

    const resolveSenderLabel = async (senderId: string): Promise<string> => {
      const cached = senderCacheRef.current.get(senderId);
      if (cached) return cached;
      const { data } = await supabase
        .from("instructor")
        .select("name, position, chat_position")
        .eq("instructor_id", senderId)
        .maybeSingle();
      const pos = String(data?.chat_position || data?.position || "").trim();
      const name = String(data?.name || "구성원").trim();
      const label = pos ? `${name} ${pos}` : name;
      senderCacheRef.current.set(senderId, label);
      return label;
    };

    const unsub = subscribePostgresChanges(
      { table: "internal_chat_message", events: ["INSERT"] },
      async (payload) => {
        const msg = payload.new as
          | {
              message_id?: string;
              room_id?: string;
              sender_id?: string;
              content?: string;
            }
          | undefined;
        if (!msg?.message_id || !msg?.room_id || !msg?.sender_id) return;

        // 1. 내가 보낸 메시지는 알림 제외
        if (String(msg.sender_id) === String(instId)) return;

        // 2. 현재 이 창에 포커스가 있고 바로 그 대화방을 보고 있는 중이면 알림 제외
        const activeLocalRoom = (
          window as unknown as { __logicaActiveVisibleRoomId?: string | null }
        ).__logicaActiveVisibleRoomId;
        const isViewingThisRoomNow =
          document.visibilityState === "visible" &&
          document.hasFocus() &&
          Boolean(activeLocalRoom) &&
          String(activeLocalRoom) === String(msg.room_id);
        if (isViewingThisRoomNow) return;

        // 3. 중복 방지
        const msgId = String(msg.message_id);
        if (shownMessageIdsRef.current.has(msgId)) return;

        // 4. 내가 참여 중인 대화방인지 확인
        const roomInfo = await resolveRoomInfo(String(msg.room_id));
        if (!roomInfo?.isMember) return;

        shownMessageIdsRef.current.add(msgId);
        if (shownMessageIdsRef.current.size > 200) {
          const first = shownMessageIdsRef.current.values().next().value;
          if (first) shownMessageIdsRef.current.delete(first);
        }

        const senderLabel = await resolveSenderLabel(String(msg.sender_id));
        const senderShort = senderLabel.split(" ")[0] || senderLabel;
        const isGroup = roomInfo.roomType.toUpperCase() === "GROUP";
        const preview =
          getChatMessagePreview(String(msg.content || ""), 85) ||
          "새 메시지가 도착했습니다.";

        const title =
          isGroup && roomInfo.title ? `💬 ${roomInfo.title}` : `💬 ${senderLabel}`;
        const body =
          isGroup && roomInfo.title ? `${senderShort}: ${preview}` : preview;
        const roomName = isGroup && roomInfo.title ? roomInfo.title : senderLabel;
        const isMobileUa =
          typeof navigator !== "undefined" &&
          /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || "");
        const url =
          portal === "academy"
            ? `/messenger?room=${encodeURIComponent(msg.room_id)}`
            : isMobileUa
              ? `${hqHref("/hq/m")}?tab=MESSENGER&roomId=${encodeURIComponent(
                  msg.room_id
                )}&roomName=${encodeURIComponent(roomName)}`
              : `/hq/messenger?roomId=${encodeURIComponent(msg.room_id)}`;
        const icon =
          portal === "academy"
            ? "/favicon.png"
            : "/icon-teamflow-192-v2.png?v=2026120703";
        const badge =
          portal === "academy"
            ? "/favicon.png"
            : "/badge-teamflow-mono-v1.png?v=2026120704";
        const tag = `hq_chat__${msg.room_id}`;

        // 5. 브라우저 알림 권한이 허용되어 있으면 OS 우측 하단 네이티브 토스트 즉시 표시!
        if (
          typeof Notification !== "undefined" &&
          Notification.permission === "granted"
        ) {
          let shownViaSw = false;
          try {
            const reg =
              "serviceWorker" in navigator
                ? await navigator.serviceWorker.getRegistration("/")
                : undefined;
            if (reg?.active && typeof reg.showNotification === "function") {
              await reg.showNotification(title, {
                body,
                icon,
                badge,
                tag,
                silent: false,
                data: {
                  url,
                  portal,
                  targetTab: "MESSENGER",
                  roomId: msg.room_id,
                  roomName,
                  lastMsgId: msgId,
                  unreadCount: 1,
                },
              });
              shownViaSw = true;
            }
          } catch {
            shownViaSw = false;
          }

          if (!shownViaSw) {
            try {
              const nativeNotif = new Notification(title, { body, icon, tag });
              nativeNotif.onclick = () => {
                window.focus();
                openChatRoom({ roomId: msg.room_id, roomName, url });
                nativeNotif.close();
              };
            } catch {
              // fallback to in-app toast below
            }
          }
        }

        // 6. 현재 브라우저 창을 보고 있는 상태(다른 메뉴 열람 중)라면 우측 하단 인앱 토스트도 함께 표시
        if (document.visibilityState === "visible" && document.hasFocus()) {
          enqueueInAppToast(
            {
              title,
              body,
              roomId: msg.room_id,
              roomName,
              url,
            },
            tag
          );
        }
      }
    );

    return () => {
      cancelled = true;
      unsub();
    };
  }, [instId, portal, enqueueInAppToast, openChatRoom]);

  // Service Worker 클릭 이벤트 수신 (OS 알림 클릭 시 해당 대화방으로 이동)
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;

    const onSwMessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg !== "object") return;

      if (msg.type === "LOGICA_OPEN_CHAT_ROOM" && msg.payload) {
        openChatRoom(msg.payload);
      } else if (msg.type === "LOGICA_RESYNC_WEB_PUSH") {
        window.dispatchEvent(new CustomEvent("logica:resync-web-push"));
      }
    };

    navigator.serviceWorker.addEventListener("message", onSwMessage);
    const activeTimers = timersRef.current;
    return () => {
      navigator.serviceWorker.removeEventListener("message", onSwMessage);
      activeTimers.forEach((t) => clearTimeout(t));
      activeTimers.clear();
    };
  }, [openChatRoom]);

  if (toasts.length === 0) return null;

  return (
    <div
      className={`print:hidden fixed bottom-5 z-[10060] flex flex-col gap-2.5 w-[330px] max-w-[calc(100vw-24px)] pointer-events-none ${
        portal === "academy" ? "right-6 sm:right-24" : "right-5"
      }`}
    >
      {toasts.map((t) => (
        <div
          key={t.id}
          onClick={() => {
            dismissToast(t.id);
            openChatRoom(t);
          }}
          className="pointer-events-auto cursor-pointer rounded-2xl bg-slate-900/95 hover:bg-slate-900 text-white border border-slate-700/80 shadow-2xl px-4 py-3 flex items-start gap-3 transition-all"
        >
          <div className="w-9 h-9 rounded-xl bg-indigo-500/25 border border-indigo-400/35 flex items-center justify-center text-base shrink-0 mt-0.5">
            💬
          </div>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-extrabold text-white truncate">
              {t.title}
            </div>
            <p className="text-[11.5px] text-slate-200 line-clamp-2 mt-0.5 leading-snug">
              {t.body}
            </p>
            <div className="text-[10px] font-bold text-indigo-300 mt-1">
              클릭하여 대화방 열기 →
            </div>
          </div>
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              dismissToast(t.id);
            }}
            className="text-slate-400 hover:text-white text-xs font-bold px-1 shrink-0"
            title="닫기"
          >
            ✕
          </button>
        </div>
      ))}
    </div>
  );
}

/**
 * 상단 헤더용 데스크톱 알림(Web Push) 원클릭 켜기·끄기·테스트 버튼
 */
export function DesktopPushToggleButton({
  portal,
  compact = false,
}: {
  portal: "hq" | "academy";
  compact?: boolean;
}) {
  const [supported, setSupported] = useState(false);
  const [permission, setPermission] = useState<NotificationPermission>("default");
  const [subscribed, setSubscribed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const syncStatus = useCallback(async () => {
    if (!isWebPushSupportedInBrowser()) {
      setSupported(false);
      return;
    }
    setSupported(true);
    setPermission(Notification.permission);
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager?.getSubscription();
      setSubscribed(Boolean(sub && Notification.permission === "granted"));
    } catch {
      setSubscribed(false);
    }
  }, []);

  useEffect(() => {
    void syncStatus();
    const onState = () => void syncStatus();
    window.addEventListener("logica:web-push-state", onState);
    return () => window.removeEventListener("logica:web-push-state", onState);
  }, [syncStatus]);

  useEffect(() => {
    if (!menuOpen) return;
    const onOutside = (e: MouseEvent) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, [menuOpen]);

  const handleEnable = async () => {
    if (busy) return;
    if (Notification.permission === "denied") {
      alert(
        "브라우저에서 알림이 차단되어 있습니다.\n주소창 왼쪽의 🔒(사이트 설정) 아이콘에서 '알림'을 [허용]으로 변경한 뒤 다시 눌러 주세요."
      );
      return;
    }

    setBusy(true);
    try {
      const perm = await Notification.requestPermission();
      setPermission(perm);
      if (perm !== "granted") {
        alert("알림 권한이 허용되지 않았습니다.");
        return;
      }

      const res = await ensureServiceWorkerAndSubscribe(portal);
      if (!res.subscribed) {
        alert(res.error || "PC 알림 설정에 실패했습니다.");
        return;
      }
      setSubscribed(true);
      window.dispatchEvent(new CustomEvent("logica:web-push-state"));

      await hqFetch("/api/hq/push", {
        method: "POST",
        body: { action: "TEST_WEB_PUSH" },
      }).catch(() => {});
    } catch (err: unknown) {
      alert(
        err instanceof Error
          ? err.message
          : "PC 알림 활성화 중 오류가 발생했습니다."
      );
    } finally {
      setBusy(false);
    }
  };

  const handleTestPush = async () => {
    setBusy(true);
    setMenuOpen(false);
    try {
      await hqFetch("/api/hq/push", {
        method: "POST",
        body: { action: "TEST_WEB_PUSH" },
      });
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "테스트 알림 발송에 실패했습니다."
      );
    } finally {
      setBusy(false);
    }
  };

  const handleDisable = async () => {
    setBusy(true);
    setMenuOpen(false);
    try {
      const reg = await navigator.serviceWorker.getRegistration("/");
      const sub = await reg?.pushManager?.getSubscription();
      const endpoint = sub?.endpoint;
      if (sub) {
        await sub.unsubscribe();
      }
      await hqFetch("/api/hq/push", {
        method: "POST",
        body: { action: "UNREGISTER_WEB_PUSH", endpoint },
      }).catch(() => {});
      setSubscribed(false);
      window.dispatchEvent(new CustomEvent("logica:web-push-state"));
    } finally {
      setBusy(false);
    }
  };

  if (!supported) return null;

  return (
    <div ref={wrapRef} className="relative shrink-0 allow-guest-interaction">
      {subscribed ? (
        <button
          type="button"
          disabled={busy}
          onClick={() => setMenuOpen((v) => !v)}
          title="PC 데스크톱 알림 켜짐 (다른 창·탭 닫힘 상태에서도 수신)"
          className={`flex items-center gap-1 rounded-xl border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-extrabold transition-colors ${
            compact ? "px-2 py-1.5 text-[11px]" : "px-2.5 py-1.5 text-xs"
          }`}
        >
          <span>🔔</span>
          <span className="hidden xl:inline">PC 알림 ON</span>
        </button>
      ) : (
        <button
          type="button"
          disabled={busy}
          onClick={() => void handleEnable()}
          title={
            permission === "denied"
              ? "브라우저 주소창 사이트 설정에서 알림을 허용해 주세요"
              : "PC 우측 하단 데스크톱 알림 켜기 (다른 창 작업·탭 닫힘 시에도 수신)"
          }
          className={`flex items-center gap-1 rounded-xl border font-extrabold transition-colors ${
            permission === "denied"
              ? "border-rose-200 bg-rose-50 text-rose-600 hover:bg-rose-100"
              : "border-indigo-200 bg-indigo-50 hover:bg-indigo-100 text-indigo-700"
          } ${compact ? "px-2 py-1.5 text-[11px]" : "px-2.5 py-1.5 text-xs"}`}
        >
          <span>{permission === "denied" ? "🔕" : "🔔"}</span>
          <span className="hidden xl:inline">
            {busy
              ? "연결 중..."
              : permission === "denied"
                ? "알림 차단됨"
                : "PC 알림 켜기"}
          </span>
        </button>
      )}

      {menuOpen && subscribed && (
        <div className="absolute right-0 top-full mt-1.5 w-52 rounded-2xl bg-white border border-slate-200 shadow-2xl p-2 z-50 space-y-1">
          <div className="px-2.5 py-1.5 text-[10.5px] font-bold text-slate-400 border-b border-slate-100">
            이 PC 브라우저 알림 켜짐
          </div>
          <button
            type="button"
            onClick={() => void handleTestPush()}
            className="w-full text-left px-2.5 py-2 rounded-xl hover:bg-indigo-50 text-xs font-extrabold text-indigo-700 flex items-center gap-1.5"
          >
            <span>🔔</span> 테스트 알림 보내기
          </button>
          <button
            type="button"
            onClick={() => void handleDisable()}
            className="w-full text-left px-2.5 py-2 rounded-xl hover:bg-rose-50 text-xs font-bold text-rose-600 flex items-center gap-1.5"
          >
            <span>🔕</span> 이 PC 알림 끄기
          </button>
        </div>
      )}
    </div>
  );
}
