// src/lib/supabase.ts
import { createClient, SupabaseClient } from '@supabase/supabase-js';
import {
  clearServerSessionCookies,
  syncServerSessionCookies,
} from '@/lib/clientSessionSync';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL || 'https://kfwlmbwornivkrvoeqdh.supabase.co';
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imtmd2xtYndvcm5pdmtydm9lcWRoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk3NDUzNzQsImV4cCI6MjA5NTMyMTM3NH0.Kh9MPHzUxf9xLRYTH_UqoIhxOm4lybA_OL8Z60H9vqo';

function getSupabaseSingleton(): SupabaseClient {
  if (typeof window === 'undefined') {
    return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
  }

  const g = window as any;
  if (!g._supabaseInstance) {
    g._supabaseInstance = createClient(SUPABASE_URL, SUPABASE_ANON_KEY);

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
