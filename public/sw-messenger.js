/* public/sw-messenger.js — Logica · 팀플로우 Web Push Service Worker (v4) */

self.addEventListener("install", (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener("activate", (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", (event) => {
  if (!event.data) return;

  let payload = {};
  try {
    payload = event.data.json();
  } catch {
    payload = { title: "💬 새 메시지", body: event.data.text() };
  }

  const title = payload.title || "💬 새 메시지 도착";
  const body = payload.body || "메신저에서 새 내용을 확인해 주세요.";
  const MONO_BADGE = "/badge-teamflow-mono-v1.png?v=2026120704";
  const icon = payload.icon || "/icon-teamflow-192-v2.png?v=2026120703";
  // 안드로이드 상단 상태바(badge)는 불투명 배경 이미지를 넣으면 흰색 정사각형으로 뭉개지므로 투명 모노크롬 실루엣 아이콘 강제 사용
  const rawBadge = String(payload.badge || "");
  const badge =
    !rawBadge ||
    rawBadge.includes("favicon-hq") ||
    rawBadge.includes("icon-teamflow-192") ||
    rawBadge.includes("icon-hq")
      ? MONO_BADGE
      : rawBadge;
  const tag = payload.tag || `logica-push-${Date.now()}`;
  const targetUrl = payload.url || "/hq/messenger";
  const roomId = payload.roomId || "";
  const roomName = payload.roomName || "";

  event.waitUntil(
    (async () => {
      // 이미 열린 탭의 Realtime 리스너가 동일 메시지(동일 tag) 알림을 먼저 띄웠는지 확인
      let alreadyShown = false;
      try {
        const existing = await self.registration.getNotifications({ tag });
        alreadyShown = Array.isArray(existing) && existing.length > 0;
      } catch {
        alreadyShown = false;
      }

      // Chrome/Edge userVisibleOnly 정책 준수: 항상 showNotification 호출하되,
      // 이미 Realtime이 먼저 띄운 동일 메시지라면 조용히(renotify: false, silent: true) 갱신만 수행
      await self.registration.showNotification(title, {
        body,
        icon,
        badge,
        tag,
        renotify: !alreadyShown,
        silent: alreadyShown,
        data: {
          url: targetUrl,
          roomId,
          roomName,
        },
      });
    })()
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const data = event.notification.data || {};
  const targetUrl = data.url || "/hq/messenger";
  const roomId = data.roomId || "";
  const roomName = data.roomName || "";

  event.waitUntil(
    (async () => {
      const allClients = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });

      for (const client of allClients) {
        try {
          const clientUrl = new URL(client.url);
          if (clientUrl.origin === self.location.origin && "focus" in client) {
            await client.focus();
            client.postMessage({
              type: "LOGICA_OPEN_CHAT_ROOM",
              payload: { url: targetUrl, roomId, roomName },
            });
            return;
          }
        } catch {
          // ignore
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })()
  );
});
