// src/lib/clinicApiGuard.ts
import { NextRequest } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { jwtVerify } from "jose";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const STUDENT_JWT_SECRET = new TextEncoder().encode(
  process.env.SESSION_SECRET_KEY || "fallback-secret-key"
);

interface CachedVerifyEntry {
  actorKey: string;
  expiresAt: number;
}

interface GlobalClinicGuardState {
  rateBuckets: Map<string, number[]>;
  verifiedCache: Map<string, CachedVerifyEntry>;
  dedupeCache: Map<string, number>;
  lastGcAt: number;
}

function getGuardState(): GlobalClinicGuardState {
  const g = globalThis as unknown as {
    __logicaClinicApiGuard?: GlobalClinicGuardState;
  };
  if (!g.__logicaClinicApiGuard) {
    g.__logicaClinicApiGuard = {
      rateBuckets: new Map(),
      verifiedCache: new Map(),
      dedupeCache: new Map(),
      lastGcAt: Date.now(),
    };
  }
  const state = g.__logicaClinicApiGuard;
  const now = Date.now();
  if (now - state.lastGcAt > 60_000) {
    state.lastGcAt = now;
    for (const [k, v] of state.verifiedCache.entries()) {
      if (v.expiresAt <= now) state.verifiedCache.delete(k);
    }
    for (const [k, exp] of state.dedupeCache.entries()) {
      if (exp <= now) state.dedupeCache.delete(k);
    }
    for (const [k, arr] of state.rateBuckets.entries()) {
      const recent = arr.filter((ts) => now - ts < 120_000);
      if (recent.length === 0) state.rateBuckets.delete(k);
      else state.rateBuckets.set(k, recent);
    }
  }
  return state;
}

export function getClientIpFromRequest(req: NextRequest): string {
  const xff = req.headers.get("x-forwarded-for");
  if (xff) {
    const first = xff.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "unknown";
}

export function checkSlidingWindowRateLimit(
  bucketKey: string,
  maxRequests: number,
  windowMs: number
): { allowed: boolean; retryAfterSec: number } {
  const state = getGuardState();
  const now = Date.now();
  const prev = state.rateBuckets.get(bucketKey) || [];
  const active = prev.filter((ts) => now - ts < windowMs);

  if (active.length >= maxRequests) {
    const oldest = active[0] || now;
    const retryAfterSec = Math.max(
      1,
      Math.ceil((windowMs - (now - oldest)) / 1000)
    );
    state.rateBuckets.set(bucketKey, active);
    return { allowed: false, retryAfterSec };
  }

  active.push(now);
  state.rateBuckets.set(bucketKey, active);
  return { allowed: true, retryAfterSec: 0 };
}

/**
 * 짧은 시간 내 동일 이벤트 중복 유입 차단 (예: CTI 웹훅 재전송/도배 방지)
 */
export function isDuplicateBurst(dedupeKey: string, ttlMs: number): boolean {
  const state = getGuardState();
  const now = Date.now();
  const existingExp = state.dedupeCache.get(dedupeKey);
  if (existingExp && existingExp > now) {
    return true;
  }
  state.dedupeCache.set(dedupeKey, now + ttlMs);
  return false;
}

function isSameOriginBrowserRequest(req: NextRequest): boolean {
  const expectedHost = (
    req.headers.get("x-forwarded-host") ||
    req.headers.get("host") ||
    ""
  )
    .toLowerCase()
    .split(":")[0]
    .trim();
  if (!expectedHost) return false;

  const origin = req.headers.get("origin");
  if (origin) {
    try {
      return new URL(origin).hostname.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const referer = req.headers.get("referer");
  if (referer) {
    try {
      return new URL(referer).hostname.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  return false;
}

function extractSupabaseToken(req: NextRequest): string | null {
  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const direct = req.cookies.get("sb-access-token")?.value?.trim();
  if (direct) return direct;

  const authCookie = req.cookies
    .getAll()
    .find((c) => c.name.startsWith("sb-") && c.name.endsWith("-auth-token"));
  if (authCookie) {
    try {
      const parsed = JSON.parse(authCookie.value);
      if (Array.isArray(parsed) && typeof parsed[0] === "string" && parsed[0]) {
        return parsed[0];
      }
    } catch {
      // ignore malformed cookie
    }
  }
  return null;
}

/**
 * 클리닉 AI 엔드포인트(/api/clinic-grade, /api/clinic-hint) 무중단 최소 방어 검증기
 * 1순위: 학생 로그인 서명 쿠키(logica_student_session) 검증 (DB 조회 0회)
 * 2순위: 강사/관리자 Supabase 세션 토큰 검증 (/exam/clinic-preview 미리보기 호환)
 * 3순위: 로컬 HTTP 태블릿·쿠키 만료 패드 호환 — 동일 출처(Same-Origin) + 재원생 UUID 확인(5분 캐시)
 */
export async function verifyClinicApiCaller(
  req: NextRequest,
  fallbackStudentId?: unknown
): Promise<{ authorized: boolean; actorKey: string }> {
  const state = getGuardState();
  const now = Date.now();

  // 1. 학생 JWT 세션 쿠키 (studentAuth.ts 에서 발급한 httpOnly 쿠키)
  const studentJwt = req.cookies.get("logica_student_session")?.value?.trim();
  if (studentJwt) {
    try {
      const { payload } = await jwtVerify(studentJwt, STUDENT_JWT_SECRET);
      const sid =
        typeof payload.student_id === "string" ? payload.student_id.trim() : "";
      if (sid) {
        return { authorized: true, actorKey: `student:${sid}` };
      }
    } catch {
      // 만료되었거나 서명 불일치 시 아래 강사 토큰 / 패드 폴백으로 진행
    }
  }

  // 2. 강사/관리자 Supabase 토큰 (/exam/clinic-preview 등)
  const sbToken = extractSupabaseToken(req);
  if (sbToken) {
    const cacheKey = `sb:${sbToken.slice(-32)}`;
    const cached = state.verifiedCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { authorized: true, actorKey: cached.actorKey };
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
    const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
    if (supabaseUrl && supabaseAnonKey) {
      try {
        const supabase = createClient(supabaseUrl, supabaseAnonKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const {
          data: { user },
          error,
        } = await supabase.auth.getUser(sbToken);
        if (!error && user?.id) {
          const actorKey = `staff:${user.id}`;
          state.verifiedCache.set(cacheKey, {
            actorKey,
            expiresAt: now + 60_000,
          });
          return { authorized: true, actorKey };
        }
      } catch {
        // 네트워크 일시 오류 시 패드 폴백으로 진행
      }
    }
  }

  // 3. 쿠키가 유실된 학원 패드 폴백: 동일 출처 요청 + 유효한 재원생 UUID 검증
  const candidateId = String(
    fallbackStudentId || req.headers.get("x-clinic-student-id") || ""
  ).trim();

  if (UUID_RE.test(candidateId) && isSameOriginBrowserRequest(req)) {
    const cacheKey = `pad:${candidateId}`;
    const cached = state.verifiedCache.get(cacheKey);
    if (cached && cached.expiresAt > now) {
      return { authorized: true, actorKey: cached.actorKey };
    }

    const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
    const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
    if (supabaseUrl && serviceKey) {
      try {
        const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
          auth: { persistSession: false, autoRefreshToken: false },
        });
        const { data: student } = await supabaseAdmin
          .from("student")
          .select("student_id, status")
          .eq("student_id", candidateId)
          .maybeSingle();

        if (student?.student_id && student.status !== "퇴원") {
          const actorKey = `student:${student.student_id}`;
          state.verifiedCache.set(cacheKey, {
            actorKey,
            expiresAt: now + 5 * 60_000,
          });
          return { authorized: true, actorKey };
        }
      } catch {
        // ignore DB error
      }
    }
  }

  return { authorized: false, actorKey: "anonymous" };
}
