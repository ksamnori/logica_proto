// src/lib/supabase.ts
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  clearServerSessionCookies,
  syncServerSessionCookies,
} from '@/lib/clientSessionSync';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://kfwlmbwornivkrvoeqdh.supabase.co';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imtmd2xtYndvcm5pdmtydm9lcWRoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk3NDUzNzQsImV4cCI6MjA5NTMyMTM3NH0.Kh9MPHzUxf9xLRYTH_UqoIhxOm4lybA_OL8Z60H9vqo';

// anon 역할의 모든 권한이 REVOKE된 교직원·학부모·출결·결제 전용 테이블:
// 세션 만료·로그아웃·토큰 갱신 경합 순간 @supabase/supabase-js가 Authorization 헤더를 anon 키로 자동 폴백해
// PostgREST로 전송하면 DB 로그에 42501(permission denied)이 기록되므로 네트워크 전송 전에 로컬에서 즉시 차단합니다.
const ANON_REVOKED_REST_TABLE_RE =
  /\/rest\/v1\/(?:internal_chat_room|internal_chat_member|internal_chat_message|parent_payment_method|parent|attendance)(?:[/?]|$)/;

const ANON_REVOKED_EMBED_SELECT_RE =
  /(?:^|[,(:])\s*(?:parent|attendance|parent_payment_method|internal_chat_room|internal_chat_member|internal_chat_message)\s*(?:![a-zA-Z0-9_]+)?\s*\(/;

function targetsAnonRevokedResource(urlStr: string): boolean {
  if (ANON_REVOKED_REST_TABLE_RE.test(urlStr)) return true;
  if (!urlStr.includes('/rest/v1/')) return false;
  try {
    const parsed = new URL(urlStr, SUPABASE_URL);
    const selectParam = parsed.searchParams.get('select');
    if (selectParam && ANON_REVOKED_EMBED_SELECT_RE.test(selectParam)) {
      return true;
    }
  } catch {
    // URL 파싱 실패 시 정규식 폴백
  }
  return false;
}

const guardedBrowserFetch: typeof fetch = async (input, init) => {
  try {
    const urlStr =
      typeof input === 'string'
        ? input
        : input instanceof URL
          ? input.href
          : input.url;

    if (targetsAnonRevokedResource(urlStr)) {
      const headers =
        init?.headers instanceof Headers
          ? init.headers
          : new Headers(init?.headers || undefined);
      const auth = headers.get('Authorization') || headers.get('authorization') || '';
      const bearerToken = auth.replace(/^Bearer\s+/i, '').trim();

      if (!bearerToken || bearerToken === SUPABASE_ANON_KEY) {
        return new Response(
          JSON.stringify({
            code: '42501',
            details: null,
            hint: null,
            message: 'Blocked unauthenticated anon request locally',
          }),
          {
            status: 403,
            headers: { 'Content-Type': 'application/json' },
          }
        );
      }
    }
  } catch {
    // URL/헤더 파싱 예외 시 기본 fetch 진행
  }
  return fetch(input, init);
};

function getSupabaseSingleton(): SupabaseClient {
  if (typeof window === 'undefined') {
    return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        fetch: guardedBrowserFetch,
      },
    });
  }

  const g = window as any;
  if (!g._supabaseInstance) {
    g._supabaseInstance = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: {
        fetch: guardedBrowserFetch,
      },
    });

    // 토큰 자동 갱신(TOKEN_REFRESHED), 로그인(SIGNED_IN), 로그아웃(SIGNED_OUT) 시 httpOnly 서버 세션 쿠키 동기화
    if (!g._supabaseAuthListenerBound) {
      g._supabaseAuthListenerBound = true;
      g._supabaseInstance.auth.onAuthStateChange((event: string, session: any) => {
        if (event === 'SIGNED_OUT') {
          void clearServerSessionCookies();
          return;
        }
        if (
          (event === 'INITIAL_SESSION' || event === 'SIGNED_IN' || event === 'TOKEN_REFRESHED') &&
          session?.access_token
        ) {
          try {
            g._supabaseInstance.realtime.setAuth(session.access_token);
          } catch {
            // ignore
          }
          let preferredTenant: string | null = null;
          try {
            const cachedInstId = localStorage.getItem('logica_instructor_id');
            const cachedTenantId = (localStorage.getItem('logica_tenant_id') || '').trim();
            if (cachedInstId && cachedInstId === session.user?.id && cachedTenantId) {
              preferredTenant = cachedTenantId;
            }
          } catch {
            // 스토리지 접근 불가 환경 무시
          }
          void syncServerSessionCookies(session.access_token, preferredTenant);
        }
      });
    }
  }
  return g._supabaseInstance;
}

export const supabase = getSupabaseSingleton();
export const CLINIC_ROOM = 'logica-clinic-room';
