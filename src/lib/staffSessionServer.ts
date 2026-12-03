// src/lib/staffSessionServer.ts
import crypto from "crypto";
import { createClient } from "@supabase/supabase-js";
import { SignJWT, jwtVerify } from "jose";

export const STAFF_SESSION_COOKIE = "logica_staff_session";
export const SB_ACCESS_COOKIE = "sb-access-token";
export const LEGACY_TENANT_COOKIE = "logica_tenant_id";
export const SESSION_SYNC_MARKER_COOKIE = "logica_session_synced";
export const STAFF_SESSION_MAX_AGE = 60 * 60 * 24 * 7; // 7일

export interface VerifiedStaffSession {
  userId: string;
  tenantId: string;
  role: string;
  isSuperAdmin: boolean;
}

function getStaffSigningKey(): Uint8Array {
  const rawSecret =
    process.env.SESSION_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    "logica-local-dev-staff-secret";
  const derived = crypto
    .createHmac("sha256", rawSecret)
    .update("logica-staff-http-only-session-v1")
    .digest();
  return new Uint8Array(derived);
}

function getSupabaseAdmin() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || "",
    process.env.SUPABASE_SERVICE_ROLE_KEY || "",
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
      .select("instructor_id, tenant_id, role, position, status, academy_tenant(tenant_type)")
      .eq("instructor_id", userId)
      .maybeSingle();

    if (!inst) return null;
    if (String(inst.status || "").trim() === "퇴직") return null;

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
