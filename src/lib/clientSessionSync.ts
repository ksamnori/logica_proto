// src/lib/clientSessionSync.ts
// 브라우저 로그인·토큰 갱신·로그아웃 시 서버 httpOnly 세션 쿠키(/api/auth/session)를
// 순서 역전(Race Condition)이나 중복 호출 없이 안전하게 동기화합니다.

const SYNC_MARKER_COOKIE = "logica_session_synced";

let syncChain: Promise<any> = Promise.resolve();
let lastSyncedKey = "";

export function hasClientSessionSyncMarker(): boolean {
  if (typeof document === "undefined") return false;
  return /(?:^|;\s*)logica_session_synced=1(?:;|$)/.test(document.cookie);
}

export function syncServerSessionCookies(
  accessToken: string | undefined | null,
  preferredTenantId?: string | null,
  maxAgeSec?: number
): Promise<boolean> {
  if (typeof window === "undefined") return Promise.resolve(false);
  const tok = (accessToken || "").trim();
  if (!tok) return Promise.resolve(false);

  const pref = (preferredTenantId || "").trim();
  const dedupeKey = `${tok.slice(-24)}:${pref}:${maxAgeSec || ""}`;
  if (lastSyncedKey === dedupeKey && hasClientSessionSyncMarker()) {
    return Promise.resolve(true);
  }

  const nextTask = syncChain.then(async () => {
    try {
      const res = await fetch("/api/auth/session", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${tok}`,
        },
        body: JSON.stringify({
          accessToken: tok,
          preferredTenantId:
            pref && pref !== "hq" && pref !== "null" && pref !== "undefined"
              ? pref
              : undefined,
          maxAgeSec:
            typeof maxAgeSec === "number" && Number.isFinite(maxAgeSec)
              ? maxAgeSec
              : undefined,
        }),
      });
      if (res.ok) {
        lastSyncedKey = dedupeKey;
        return true;
      }
      return false;
    } catch {
      return false;
    }
  });

  syncChain = nextTask.catch(() => false);
  return nextTask;
}

export function clearServerSessionCookies(): Promise<void> {
  if (typeof window === "undefined") return Promise.resolve();
  lastSyncedKey = "";
  try {
    document.cookie = "logica_session_synced=; path=/; max-age=0;";
    document.cookie = "logica_tenant_id=; path=/; max-age=0;";
    document.cookie = "sb-access-token=; path=/; max-age=0;";
  } catch {
    // ignore cookie access error
  }

  const nextTask = syncChain.then(async () => {
    try {
      await fetch("/api/auth/session", {
        method: "DELETE",
        credentials: "same-origin",
        keepalive: true,
      });
    } catch {
      // ignore network error during logout
    }
  });

  syncChain = nextTask.catch(() => undefined);
  return nextTask;
}
