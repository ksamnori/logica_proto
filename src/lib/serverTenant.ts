// src/lib/serverTenant.ts
import { cookies } from "next/headers";
import {
  LEGACY_TENANT_COOKIE,
  SB_ACCESS_COOKIE,
  SESSION_SYNC_MARKER_COOKIE,
  STAFF_SESSION_COOKIE,
  STAFF_SESSION_MAX_AGE,
  type VerifiedStaffSession,
  resolveStaffFromAccessToken,
  signStaffSessionToken,
  verifyStaffSessionToken,
} from "@/lib/staffSessionServer";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isValidTenantValue(val: string | undefined | null): val is string {
  if (!val) return false;
  const trimmed = val.trim();
  return (
    trimmed.length > 0 &&
    trimmed !== "undefined" &&
    trimmed !== "null" &&
    trimmed !== "hq"
  );
}

export interface ResolvedServerStaffCaller {
  userId: string;
  dbTenantId: string;
  effectiveTenantId?: string;
  role: string;
  isSuperAdmin: boolean;
}

/**
 * 서버 액션 공통 교직원 신원·소속 지점 검증기 (위변조 차단)
 * 1순위: 서버 서명된 httpOnly 쿠키(`logica_staff_session`) 검증 (DB 조회 0회)
 * 2순위: 구 세션/미동기화 상태 호환 — `sb-access-token`으로 DB `instructor` 조회 후 httpOnly 서명 쿠키 자동 발급
 * 보안 원칙: 클라이언트가 보낸 평문 `logica_tenant_id` 쿠키나 `clientTenantId` 인자는
 *           최고관리자(`isSuperAdmin === true`)임이 서버에서 증명된 경우에만 허용합니다.
 */
export async function resolveVerifiedStaffCaller(
  clientTenantId?: string
): Promise<ResolvedServerStaffCaller | null> {
  const cookieStore = await cookies();

  let verified: VerifiedStaffSession | null = await verifyStaffSessionToken(
    cookieStore.get(STAFF_SESSION_COOKIE)?.value
  );

  if (!verified) {
    let token = cookieStore.get(SB_ACCESS_COOKIE)?.value?.trim();
    if (!token) {
      const authCookie = cookieStore
        .getAll()
        .find((c) => c.name.startsWith("sb-") && c.name.endsWith("-auth-token"));
      if (authCookie) {
        try {
          const parsed = JSON.parse(authCookie.value);
          if (Array.isArray(parsed) && typeof parsed[0] === "string") {
            token = parsed[0];
          }
        } catch {
          // ignore malformed cookie
        }
      }
    }

    if (token) {
      verified = await resolveStaffFromAccessToken(token);
      if (verified) {
        try {
          const signedJwt = await signStaffSessionToken(verified);
          cookieStore.set(STAFF_SESSION_COOKIE, signedJwt, {
            httpOnly: true,
            sameSite: "lax",
            path: "/",
            maxAge: STAFF_SESSION_MAX_AGE,
          });
          cookieStore.set(SESSION_SYNC_MARKER_COOKIE, "1", {
            httpOnly: false,
            sameSite: "lax",
            path: "/",
            maxAge: STAFF_SESSION_MAX_AGE,
          });
          cookieStore.set(LEGACY_TENANT_COOKIE, "", {
            httpOnly: false,
            sameSite: "lax",
            path: "/",
            maxAge: 0,
          });
        } catch {
          // Server Component 렌더링 문맥에서 cookie set 불가 시 정상 무시
        }
      }
    }
  }

  if (!verified) return null;

  const trimmedClientTenant = (clientTenantId || "").trim();
  let effectiveTenantId: string | undefined;

  if (
    verified.isSuperAdmin &&
    trimmedClientTenant &&
    UUID_RE.test(trimmedClientTenant)
  ) {
    effectiveTenantId = trimmedClientTenant;
  } else if (isValidTenantValue(verified.tenantId)) {
    effectiveTenantId = verified.tenantId;
  }

  return {
    userId: verified.userId,
    dbTenantId: verified.tenantId,
    effectiveTenantId,
    role: verified.role,
    isSuperAdmin: verified.isSuperAdmin,
  };
}

/**
 * 서버 액션 공통 소속 지점(tenant_id) 해석기
 */
export async function resolveServerTenantId(
  clientTenantId?: string
): Promise<string | undefined> {
  const caller = await resolveVerifiedStaffCaller(clientTenantId);
  return caller?.effectiveTenantId;
}
