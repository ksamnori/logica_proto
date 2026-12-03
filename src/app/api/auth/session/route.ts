// src/app/api/auth/session/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  LEGACY_TENANT_COOKIE,
  SB_ACCESS_COOKIE,
  SESSION_SYNC_MARKER_COOKIE,
  STAFF_SESSION_COOKIE,
  STAFF_SESSION_MAX_AGE,
  resolveStaffFromAccessToken,
  signStaffSessionToken,
} from "@/lib/staffSessionServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isSecureHttpsRequest(req: NextRequest): boolean {
  const proto = (req.headers.get("x-forwarded-proto") || "").toLowerCase();
  if (proto.includes("https")) return true;
  return req.nextUrl.protocol === "https:";
}

/**
 * 로그인·토큰 갱신·세션 복구 시 서버가 직접 instructor 소속을 검증하고
 * httpOnly 암호화 서명 세션 쿠키(logica_staff_session) 및 httpOnly sb-access-token을 발급합니다.
 */
export async function POST(req: NextRequest) {
  try {
    let body: any = {};
    try {
      body = await req.json();
    } catch {
      body = {};
    }

    const headerToken = (req.headers.get("authorization") || "")
      .replace(/^Bearer\s+/i, "")
      .trim();
    const accessToken = String(body?.accessToken || headerToken || "").trim();

    if (!accessToken) {
      return NextResponse.json(
        { success: false, error: "Missing access token" },
        { status: 400 }
      );
    }

    const verified = await resolveStaffFromAccessToken(accessToken);
    if (!verified) {
      return NextResponse.json(
        { success: false, error: "Invalid or unauthorized staff session" },
        { status: 401 }
      );
    }

    const requestedTenant = String(body?.preferredTenantId || "").trim();
    let effectiveTenantId = verified.tenantId;
    if (
      verified.isSuperAdmin &&
      requestedTenant &&
      UUID_RE.test(requestedTenant)
    ) {
      effectiveTenantId = requestedTenant;
    }

    const maxAgeSec =
      typeof body?.maxAgeSec === "number" &&
      body.maxAgeSec >= 300 &&
      body.maxAgeSec <= 60 * 60 * 24 * 366
        ? Math.floor(body.maxAgeSec)
        : STAFF_SESSION_MAX_AGE;

    const signedSessionJwt = await signStaffSessionToken(
      { ...verified, tenantId: effectiveTenantId },
      maxAgeSec
    );

    const secure = isSecureHttpsRequest(req);
    const res = NextResponse.json({
      success: true,
      tenantId: effectiveTenantId || null,
      role: verified.role,
      isSuperAdmin: verified.isSuperAdmin,
    });

    // 1. 위변조 불가능한 httpOnly 서명 지점·권한 세션 쿠키
    res.cookies.set(STAFF_SESSION_COOKIE, signedSessionJwt, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: maxAgeSec,
    });

    // 2. 서버 API 인증용 Supabase Access Token도 httpOnly로 보호 (XSS 토큰 탈취 차단)
    res.cookies.set(SB_ACCESS_COOKIE, accessToken, {
      httpOnly: true,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: maxAgeSec,
    });

    // 3. 클라이언트 세션 헬퍼가 중복 동기화 호출을 피하기 위한 비민감 마커 쿠키
    res.cookies.set(SESSION_SYNC_MARKER_COOKIE, "1", {
      httpOnly: false,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: maxAgeSec,
    });

    // 4. 기존의 평문 조작 가능했던 logica_tenant_id 쿠키 즉시 만료 제거
    res.cookies.set(LEGACY_TENANT_COOKIE, "", {
      httpOnly: false,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });

    return res;
  } catch {
    return NextResponse.json(
      { success: false, error: "Session sync failed" },
      { status: 500 }
    );
  }
}

/**
 * 로그아웃 시 httpOnly 쿠키까지 서버에서 완벽히 소거합니다.
 */
export async function DELETE(req: NextRequest) {
  const secure = isSecureHttpsRequest(req);
  const res = NextResponse.json({ success: true });

  for (const name of [
    STAFF_SESSION_COOKIE,
    SB_ACCESS_COOKIE,
    LEGACY_TENANT_COOKIE,
    SESSION_SYNC_MARKER_COOKIE,
  ]) {
    res.cookies.set(name, "", {
      httpOnly: name === STAFF_SESSION_COOKIE || name === SB_ACCESS_COOKIE,
      secure,
      sameSite: "lax",
      path: "/",
      maxAge: 0,
    });
  }

  return res;
}
