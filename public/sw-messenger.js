/* public/sw-messenger.js — Logica · 팀플로우 Web Push Service Worker (v5) */

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

function isMobileRuntime() {
  const ua = (self.navigator && self.navigator.userAgent) || "";
  return /Android|iPhone|iPad|iPod|Mobile/i.test(ua);
}

function resolveClickTargetUrl(data) {
  const rawUrl = String((data && data.url) || "/hq/messenger");
  const portal = String((data && data.portal) || "hq");
  const roomId = String((data && data.roomId) || "");
  const roomName = String((data && data.roomName) || "");
  const targetTab = String((data && data.targetTab) || "").toUpperCase();

  if (portal === "academy" || !isMobileRuntime()) {
    return rawUrl;
  }

  // hq. 서브도메인에서는 /m, 일반 도메인에서는 /hq/m 사용
  const isHqHost =
    self.location &&
    typeof self.location.hostname === "string" &&
    self.location.hostname.toLowerCase().startsWith("hq.");
  const mobileBase = isHqHost ? "/m" : "/hq/m";
  const params = new URLSearchParams();

  if (roomId || rawUrl.includes("messenger")) {
    params.set("tab", "MESSENGER");
    if (roomId) params.set("roomId", roomId);
    if (roomName) params.set("roomName", roomName);
  } else if (targetTab === "APPROVALS" || rawUrl.includes("approvals")) {
    params.set("tab", "APPROVALS");
  } else if (
    targetTab === "MEETINGS" ||
    targetTab === "CALENDAR" ||
    rawUrl.includes("meetings")
  ) {
    params.set("tab", "CALENDAR");
    if (targetTab === "MEETINGS" || rawUrl.includes("meetings")) {
      params.set("subView", "MEETINGS");
    }
  } else if (
    targetTab === "LEAVE_EXPENSE" ||
    rawUrl.includes("leaves") ||
    rawUrl.includes("expenses")
  ) {
    params.set("tab", "LEAVE_EXPENSE");
  }

  const qs = params.toString();
  return qs ? `${mobileBase}?${qs}` : mobileBase;
}

self.addEventListener("push", (event) => {
  if (!event.data) return;

  let payload = {};
  try {
    payload = event.data.json();
  } catch {
    payload = { title: "💬 새 메시지", body: event.data.text() };
  }

  const baseTitle = payload.title || "💬 새 메시지 도착";
  const body = payload.body || "메신저에서 새 내용을 확인해 주세요.";
  const MONO_BADGE = "/badge-teamflow-mono-v1.png?v=2026120704";
  const icon = payload.icon || "/icon-teamflow-192-v2.png?v=2026120703";
  const rawBadge = String(payload.badge || "");
  const badge =
    !rawBadge ||
    rawBadge.includes("favicon-hq") ||
    rawBadge.includes("icon-teamflow-192") ||
    rawBadge.includes("icon-hq")
      ? MONO_BADGE
      : rawBadge;

  const isMobile = isMobileRuntime();
  const roomId = payload.roomId || "";
  const roomName = payload.roomName || "";
  const msgId = payload.msgId || "";
  const portal = payload.portal || "hq";
  const targetTab = payload.targetTab || "";

  // 안드로이드 구 버전 상단 상태바에 ?! 아이콘이 여러 개 일렬로 쌓이지 않도록 모바일에서는 단일 태그로 병합
  const tag = isMobile
    ? "teamflow-mobile-push"
    : roomId
      ? `hq_chat__${roomId}`
      : payload.tag || "teamflow-web-push";

  const targetUrl = resolveClickTargetUrl({
    url: payload.url,
    portal,
    roomId,
    roomName,
    targetTab,
  });

  event.waitUntil(
    (async () => {
      let existingList = [];
      try {
        existingList = (await self.registration.getNotifications({ tag })) || [];
      } catch {
        existingList = [];
      }

      const prevNotif = existingList[0] || null;
      const prevData = (prevNotif && prevNotif.data) || {};
      // 포그라운드 Realtime이 동일 msgId로 방금 띄운 알림이면 중복 진동 방지
      const isSameMessageDup = Boolean(
        msgId && prevData.lastMsgId && String(prevData.lastMsgId) === String(msgId)
      );

      const prevCount = Number(prevData.unreadCount || 0);
      const nextCount = isSameMessageDup
        ? Math.max(1, prevCount)
        : prevNotif
          ? prevCount + 1
          : 1;

      const finalTitle =
        isMobile && nextCount > 1
          ? `${baseTitle} (+${nextCount - 1}건)`
          : baseTitle;

      await self.registration.showNotification(finalTitle, {
        body,
        icon,
        badge,
        tag,
        renotify: !isSameMessageDup,
        silent: isSameMessageDup,
        data: {
          url: targetUrl,
          portal,
          targetTab,
          roomId,
          roomName,
          lastMsgId: msgId || prevData.lastMsgId || "",
          unreadCount: nextCount,
        },
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = resolveClickTargetUrl(data);
  const roomId = data.roomId || "";
  const roomName = data.roomName || "";
  const targetTab = data.targetTab || "";
  const isMobile = isMobileRuntime();

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      // 모바일에서는 이미 열려 있는 모바일 워크스페이스(/m 또는 /hq/m) 창을 우선 포커스
      let matchedClient = null;
      for (const client of allClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin !== self.location.origin || !("focus" in client)) {
            continue;
          }
          const p = clientUrl.pathname;
          const isMobileClient =
            p === "/m" ||
            p.startsWith("/m/") ||
            p === "/hq/m" ||
            p.startsWith("/hq/m/");
          if (isMobile && isMobileClient) {
            matchedClient = client;
            break;
          }
          if (!isMobile && !matchedClient) {
            matchedClient = client;
          }
        } catch {
          // ignore
        }
      }

      if (matchedClient) {
        await matchedClient.focus();
        matchedClient.postMessage({
          type: "LOGICA_OPEN_CHAT_ROOM",
          payload: { url: targetUrl, roomId, roomName, targetTab },
        });
        return;
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});
