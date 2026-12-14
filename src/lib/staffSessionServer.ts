// src/lib/staffSessionServer.ts
import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";
import { SignJWT, jwtVerify } from "jose";
import {
  ensureCleanSupabaseServerEnv,
  getCleanSupabaseServiceRoleKey,
  getCleanSupabaseUrl,
} from "./supabaseEnvSanitizer";

ensureCleanSupabaseServerEnv();

export const STAFF_SESSION_COOKIE = "logica_staff_session";
export const SB_ACCESS_COOKIE = "sb-access-token";
export const LEGACY_TENANT_COOKIE = "logica_tenant_id";
export const SESSION_SYNC_MARKER_COOKIE = "logica_session_synced";
export const STAFF_SESSION_MAX_AGE = 60 * 60 * 24 * 7; // 7일

const BLOCKED_STAFF_STATUS_SET = new Set([
  "퇴사",
  "퇴직",
  "해임",
  "종료",
  "정지",
  "가입대기",
]);

export function isBlockedStaffStatus(
  status?: string | null,
  deletedAt?: string | null
): boolean {
  if (deletedAt && String(deletedAt).trim().length > 0) return true;
  const s = String(status || "").trim();
  if (!s) return false;
  if (BLOCKED_STAFF_STATUS_SET.has(s)) return true;
  return s.includes("퇴사") || s.includes("퇴직");
}

// 서명 쿠키(logica_staff_session) 보유자도 퇴사 처리 직후 30초 이내 서버 액션에서 즉시 차단하기 위한 경량 상태 캐시
const ACTIVE_STAFF_CACHE_TTL_MS = 30_000;
const staffActiveStatusCache = new Map<
  string,
  { active: boolean; expiresAt: number }
>();

export function invalidateStaffActiveStatusCache(userId?: string) {
  if (!userId) {
    staffActiveStatusCache.clear();
    return;
  }
  staffActiveStatusCache.delete(String(userId).trim());
}

export interface VerifiedStaffSession {
  userId: string;
  tenantId: string;
  role: string;
  isSuperAdmin: boolean;
}

function getStaffSigningKey(): Uint8Array {
  const rawSecret =
    process.env.SESSION_SECRET_KEY ||
    getCleanSupabaseServiceRoleKey() ||
    "logica-local-dev-staff-secret";
  const derived = crypto
    .createHmac("sha256", rawSecret)
    .update("logica-staff-http-only-session-v1")
    .digest();
  return new Uint8Array(derived);
}

function getSupabaseAdmin() {
  return createClient(
    getCleanSupabaseUrl(),
    getCleanSupabaseServiceRoleKey(),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );
}

export function computeIsGlobalSuperAdmin(
  role?: string | null,
  position?: string | null,
  tenantType?: string | null
): boolean {
  const r = String(role || "").trim().toUpperCase();
  const p = String(position || "").trim();
  const t = String(tenantType || "").trim().toUpperCase();
  return (
    r === "SUPER_ADMIN" ||
    r === "HQ" ||
    t === "HQ" ||
    p.includes("최고관리자") ||
    p.includes("대장")
  );
}

export async function signStaffSessionToken(
  session: VerifiedStaffSession,
  maxAgeSec: number = STAFF_SESSION_MAX_AGE
): Promise<string> {
  return new SignJWT({
    tid: session.tenantId || "",
    role: session.role || "TEACHER",
    sa: session.isSuperAdmin === true,
  })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(session.userId)
    .setIssuedAt()
    .setExpirationTime(`${maxAgeSec}s`)
    .sign(getStaffSigningKey());
}

export async function verifyStaffStillActiveInDb(
  userId: string
): Promise<boolean> {
  const uid = String(userId || "").trim();
  if (!uid) return false;

  const now = Date.now();
  const cached = staffActiveStatusCache.get(uid);
  if (cached && cached.expiresAt > now) {
    return cached.active;
  }

  try {
    const supabaseAdmin = getSupabaseAdmin();
    const { data: inst, error } = await supabaseAdmin
      .from("instructor")
      .select("*")
      .eq("instructor_id", uid)
      .maybeSingle();

    if (error) {
      // 일시적 네트워크/환경변수 오류 시에는 서명 검증 결과를 유지하되 캐시하지 않음
      return true;
    }
    const isActive =
      Boolean(inst) &&
      !isBlockedStaffStatus((inst as any)?.status, (inst as any)?.deleted_at);
    staffActiveStatusCache.set(uid, {
      active: isActive,
      expiresAt: now + ACTIVE_STAFF_CACHE_TTL_MS,
    });
    return isActive;
  } catch {
    return true;
  }
}

export async function verifyStaffSessionToken(
  token: string | undefined | null
): Promise<VerifiedStaffSession | null> {
  if (!token || !token.trim()) return null;
  try {
    const { payload } = await jwtVerify(token.trim(), getStaffSigningKey(), {
      algorithms: ["HS256"],
    });
    const userId = typeof payload.sub === "string" ? payload.sub.trim() : "";
    if (!userId) return null;

    // 서명 쿠키가 유효하더라도 DB에서 퇴사/퇴직 처리된 계정은 즉시 거부
    const stillActive = await verifyStaffStillActiveInDb(userId);
    if (!stillActive) return null;

    return {
      userId,
      tenantId: typeof payload.tid === "string" ? payload.tid.trim() : "",
      role: typeof payload.role === "string" ? payload.role : "TEACHER",
      isSuperAdmin: payload.sa === true,
    };
  } catch {
    return null;
  }
}

/**
 * Supabase Access Token을 검증하고 DB `instructor` 원장에서 실제 소속 지점·권한을 조회합니다.
 */
export async function resolveStaffFromAccessToken(
  accessToken: string | undefined | null
): Promise<VerifiedStaffSession | null> {
  const tok = (accessToken || "").trim();
  if (!tok) return null;

  try {
    const supabaseAdmin = getSupabaseAdmin();
    const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(tok);
    const userId = userData?.user?.id;
    if (userErr || !userId) return null;

    const { data: inst } = await supabaseAdmin
      .from("instructor")
      .select("*, academy_tenant(tenant_type)")
      .eq("instructor_id", userId)
      .maybeSingle();

    if (!inst) {
      staffActiveStatusCache.set(userId, {
        active: false,
        expiresAt: Date.now() + ACTIVE_STAFF_CACHE_TTL_MS,
      });
      return null;
    }
    if (isBlockedStaffStatus((inst as any).status, (inst as any).deleted_at)) {
      staffActiveStatusCache.set(userId, {
        active: false,
        expiresAt: Date.now() + ACTIVE_STAFF_CACHE_TTL_MS,
      });
      return null;
    }

    staffActiveStatusCache.set(userId, {
      active: true,
      expiresAt: Date.now() + ACTIVE_STAFF_CACHE_TTL_MS,
    });

    const tenantObj: any = Array.isArray(inst.academy_tenant)
      ? inst.academy_tenant[0]
      : inst.academy_tenant;

    const dbTenantId = inst.tenant_id ? String(inst.tenant_id).trim() : "";
    const role = inst.role ? String(inst.role).trim() : "TEACHER";
    const isSuperAdmin = computeIsGlobalSuperAdmin(
      role,
      inst.position,
      tenantObj?.tenant_type
    );

    return {
      userId,
      tenantId:
        dbTenantId && dbTenantId !== "null" && dbTenantId !== "undefined"
          ? dbTenantId
          : "",
      role,
      isSuperAdmin,
    };
  } catch {
    return null;
  }
}
