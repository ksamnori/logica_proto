// src/lib/bridge/boardBridgeServer.ts
import { createHmac, randomUUID, timingSafeEqual } from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { NextRequest } from "next/server";
import { extractClientIp } from "@/lib/hq/auditLogServer";
import {
  extractBearerOrCookieToken,
  getSupabaseAdmin,
} from "@/lib/hq/serverAuth";
import { isUuidLike, PRIMARY_COMPANY_GROUP_ID } from "@/lib/hq/tenantScopeServer";
import { readDotEnvFallbackValue } from "@/lib/supabaseEnvSanitizer";

export type BridgeTokenType = "sso_handoff" | "bridge_session";

export interface BridgeTokenPayload {
  typ: BridgeTokenType;
  iss: "logica-admin";
  aud: "logica-board";
  jti: string;
  iat: number;
  exp: number;
  sub: string; // logica-admin instructor_id (UUID)
  email: string;
  name: string;
  role: string;
  position: string;
  isBranchAdmin: boolean;
  tenantId: string;
  tenantName: string;
  tenantType: string;
  companyGroupId: string;
  businessNumberDigits: string | null;
  boardAcademyId: string | null;
}

export interface MappedBoardTenant {
  tenantId: string;
  name: string;
  tenantType: string;
  companyGroupId: string;
  businessNumber: string | null;
  businessNumberDigits: string | null;
  boardAcademyId: string | null;
}

export interface AuthenticatedBridgeCaller {
  mode: "session_token" | "server_secret";
  instructorId: string | null;
  instructorName: string;
  role: string;
  isBranchAdmin: boolean;
  tenant: MappedBoardTenant;
  clientIp: string;
}

const SSO_HANDOFF_TTL_SECONDS = 120; // 2분 일회용 핸드오프 티켓
const BRIDGE_SESSION_TTL_SECONDS = 8 * 60 * 60; // 수업 일과용 8시간 브리지 세션 토큰

function base64UrlEncode(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function base64UrlDecodeToString(input: string): string {
  const normalized = input.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  return Buffer.from(normalized + pad, "base64").toString("utf8");
}

export function normalizeBizNumberDigits(raw?: string | null): string | null {
  if (!raw) return null;
  const digits = String(raw).replace(/[^0-9]/g, "");
  return digits.length > 0 ? digits : null;
}

/**
 * 교실 전면 전자칠판 투사 시 학생 실명 마스킹 ('김민준' -> '김○준', '이현' -> '이○')
 */
export function maskStudentNameForBoard(rawName?: string | null): string {
  const name = String(rawName || "").trim();
  if (!name) return "학생";
  const chars = Array.from(name);
  if (chars.length === 1) return chars[0];
  if (chars.length === 2) return `${chars[0]}○`;
  return `${chars[0]}${"○".repeat(chars.length - 2)}${chars[chars.length - 1]}`;
}

export function getBridgeSharedSecret(): {
  ok: true;
  secret: string;
} | {
  ok: false;
  error: string;
} {
  let secret = String(process.env.LOGICA_BRIDGE_SHARED_SECRET || "").trim();
  if (!secret || secret.length < 24) {
    const fallback = readDotEnvFallbackValue("LOGICA_BRIDGE_SHARED_SECRET");
    if (fallback && fallback.length >= 24) {
      process.env.LOGICA_BRIDGE_SHARED_SECRET = fallback;
      secret = fallback;
    }
  }
  if (!secret || secret.length < 24) {
    return {
      ok: false,
      error:
        "서버 환경변수 LOGICA_BRIDGE_SHARED_SECRET(24자 이상 난수 키)가 설정되지 않았습니다. logica-admin 및 logica_board 양쪽 Vercel 환경변수에 동일한 키를 등록해 주세요.",
    };
  }
  return { ok: true, secret };
}

const DEFAULT_LOGICA_BOARD_URL = "https://logica-board.vercel.app";

function sanitizeBoardBaseUrlCandidate(raw: string | undefined | null): string | null {
  const trimmed = String(raw || "").trim().replace(/\/+$/, "");
  if (!trimmed) return null;
  // 실수로 JWT/API 키(eyJ..., sb_...)가 URL 환경변수에 들어간 경우 즉시 차단하여 외부 노출 원천 방지
  if (/^(?:eyJ|sb_(?:secret|publishable)_)/i.test(trimmed)) return null;
  if (!/^https?:\/\/[\x21-\x7E]+$/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (!host || /^(?:eyj|sb_)/i.test(host)) return null;
    // 과거 오타(local-board.vercel.app) 및 미연결 도메인(board.logicamath.com)은 실제 운영 보드 주소로 자동 교정
    if (host === "local-board.vercel.app" || host === "board.logicamath.com") {
      return DEFAULT_LOGICA_BOARD_URL;
    }
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

export function getBoardBaseUrl(): string {
  const candidates = [
    process.env.NEXT_PUBLIC_LOGICA_BOARD_URL,
    process.env.LOGICA_BOARD_URL,
    readDotEnvFallbackValue("NEXT_PUBLIC_LOGICA_BOARD_URL"),
    readDotEnvFallbackValue("LOGICA_BOARD_URL"),
  ];
  for (const cand of candidates) {
    const clean = sanitizeBoardBaseUrlCandidate(cand);
    if (clean) return clean;
  }
  return DEFAULT_LOGICA_BOARD_URL;
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

export function signBridgeToken(
  payload: BridgeTokenPayload,
  secret: string
): string {
  const headerSegment = base64UrlEncode(
    JSON.stringify({ alg: "HS256", typ: "JWT" })
  );
  const payloadSegment = base64UrlEncode(JSON.stringify(payload));
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const sig = createHmac("sha256", secret).update(signingInput).digest();
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

export function verifyBridgeToken(
  token: string,
  secret: string,
  expectedType?: BridgeTokenType
): { ok: true; payload: BridgeTokenPayload } | { ok: false; error: string; status: number } {
  const trimmed = String(token || "").trim();
  const parts = trimmed.split(".");
  if (parts.length !== 3) {
    return { ok: false, error: "유효하지 않은 브리지 토큰 형식입니다.", status: 401 };
  }

  const [headerSeg, payloadSeg, sigSeg] = parts;
  const signingInput = `${headerSeg}.${payloadSeg}`;
  const expectedSig = base64UrlEncode(
    createHmac("sha256", secret).update(signingInput).digest()
  );

  if (!constantTimeStringEqual(sigSeg, expectedSig)) {
    return { ok: false, error: "브리지 토큰 서명 검증에 실패했습니다.", status: 401 };
  }

  let payload: BridgeTokenPayload;
  try {
    payload = JSON.parse(base64UrlDecodeToString(payloadSeg)) as BridgeTokenPayload;
  } catch {
    return { ok: false, error: "브리지 토큰 페이로드 파싱에 실패했습니다.", status: 401 };
  }

  if (payload.iss !== "logica-admin" || payload.aud !== "logica-board") {
    return { ok: false, error: "브리지 토큰 발급자/대상(iss/aud)이 일치하지 않습니다.", status: 401 };
  }

  if (expectedType && payload.typ !== expectedType) {
    return {
      ok: false,
      error: `허용되지 않은 토큰 유형입니다 (${payload.typ}).`,
      status: 401,
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) {
    return { ok: false, error: "만료된 브리지 토큰입니다. 다시 실행해 주세요.", status: 401 };
  }

  return { ok: true, payload };
}

/**
 * 서버 간(Server-to-Server) 호출 검증:
 * 1) x-logica-bridge-secret 헤더 직접 일치 (HTTPS 내부 서버 간 통신)
 * 2) 또는 x-logica-bridge-timestamp + x-logica-bridge-signature (HMAC-SHA256(`${ts}.${rawBody}`))
 */
export function verifyBoardServerAuth(
  req: NextRequest,
  secret: string,
  rawBodyForHmac = ""
): { ok: true } | { ok: false; error: string } {
  const directHeader = req.headers.get("x-logica-bridge-secret")?.trim();
  if (directHeader && constantTimeStringEqual(directHeader, secret)) {
    return { ok: true };
  }

  const tsHeader = req.headers.get("x-logica-bridge-timestamp")?.trim();
  const sigHeader = req.headers.get("x-logica-bridge-signature")?.trim();
  if (tsHeader && sigHeader) {
    const tsSec = Number(tsHeader);
    const nowSec = Math.floor(Date.now() / 1000);
    if (!Number.isFinite(tsSec) || Math.abs(nowSec - tsSec) > 300) {
      return { ok: false, error: "브리지 요청 타임스탬프가 유효 범위(±5분)를 벗어났습니다." };
    }
    const expectedHex = createHmac("sha256", secret)
      .update(`${tsHeader}.${rawBodyForHmac}`)
      .digest("hex");
    if (constantTimeStringEqual(sigHeader.toLowerCase(), expectedHex.toLowerCase())) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    error: "logica_board 서버 인증 헤더(x-logica-bridge-secret 또는 HMAC 서명)가 유효하지 않습니다.",
  };
}

function mapRawTenantToBoardTenant(row: any): MappedBoardTenant {
  const tid = String(row.tenant_id);
  const tType = String(row.tenant_type || "DIRECT").toUpperCase();
  return {
    tenantId: tid,
    name: String(row.name || "로지카 학원"),
    tenantType: tType,
    companyGroupId: String(row.company_group_id || tid),
    businessNumber: row.business_number ? String(row.business_number) : null,
    businessNumberDigits:
      row.business_number_digits
        ? String(row.business_number_digits)
        : normalizeBizNumberDigits(row.business_number),
    boardAcademyId: row.board_academy_id ? String(row.board_academy_id) : null,
  };
}

/**
 * tenant_id -> board_academy_id -> 사업자등록번호(10자리 숫자) 우선순위로
 * logica-admin 의 학원 지점(academy_tenant)을 조회합니다.
 */
export async function resolveBoardMappedTenant(
  supabaseAdmin: SupabaseClient,
  criteria: {
    tenantId?: string | null;
    boardAcademyId?: string | null;
    businessNumber?: string | null;
  }
): Promise<MappedBoardTenant | null> {
  const selectFull =
    "tenant_id, name, tenant_type, company_group_id, business_number, business_number_digits, board_academy_id, status";
  const selectLegacy =
    "tenant_id, name, tenant_type, company_group_id, business_number, status";

  // 1) 명시적 tenant_id 조회
  const cleanTid = String(criteria.tenantId || "").trim();
  if (cleanTid && isUuidLike(cleanTid)) {
    let { data, error } = await supabaseAdmin
      .from("academy_tenant")
      .select(selectFull)
      .eq("tenant_id", cleanTid)
      .maybeSingle();

    if (error && String(error.code) === "42703") {
      const fb = await supabaseAdmin
        .from("academy_tenant")
        .select(selectLegacy)
        .eq("tenant_id", cleanTid)
        .maybeSingle();
      data = fb.data as any;
    }

    if (data && String((data as any).tenant_type || "").toUpperCase() !== "EXTERNAL_HQ") {
      return mapRawTenantToBoardTenant(data);
    }
  }

  // 2) 명시적 board_academy_id 조회
  const cleanBoardId = String(criteria.boardAcademyId || "").trim();
  if (cleanBoardId) {
    const { data, error } = await supabaseAdmin
      .from("academy_tenant")
      .select(selectFull)
      .eq("board_academy_id", cleanBoardId)
      .maybeSingle();

    if (!error && data && String((data as any).tenant_type || "").toUpperCase() !== "EXTERNAL_HQ") {
      return mapRawTenantToBoardTenant(data);
    }
  }

  // 3) 사업자등록번호 숫자 10자리 매칭
  const bizDigits = normalizeBizNumberDigits(criteria.businessNumber);
  if (bizDigits) {
    const { data, error } = await supabaseAdmin
      .from("academy_tenant")
      .select(selectFull)
      .eq("business_number_digits", bizDigits)
      .neq("tenant_type", "EXTERNAL_HQ")
      .limit(2);

    if (!error && Array.isArray(data) && data.length > 0) {
      // 동일 사업자번호에 HQ와 DIRECT 본원이 함께 있을 경우 학원 지점(DIRECT/FRANCHISE)을 우선 선택
      const preferred =
        data.find((r: any) => String(r.tenant_type || "").toUpperCase() !== "HQ") || data[0];
      return mapRawTenantToBoardTenant(preferred);
    }

    // 마이그레이션 14번 실행 전 폴백: 전체 지점 중 숫자 정규화 일치 검색
    const { data: allRows } = await supabaseAdmin
      .from("academy_tenant")
      .select(selectLegacy);
    const matched = (allRows || []).filter(
      (r: any) =>
        String(r.tenant_type || "").toUpperCase() !== "EXTERNAL_HQ" &&
        normalizeBizNumberDigits(r.business_number) === bizDigits
    );
    if (matched.length > 0) {
      const preferred =
        matched.find((r: any) => String(r.tenant_type || "").toUpperCase() !== "HQ") ||
        matched[0];
      return mapRawTenantToBoardTenant(preferred);
    }
  }

  return null;
}

/**
 * logica-admin 에 로그인한 현직 강사/원장/본사 구성을 검증하고 SSO 발급 주체 정보를 반환합니다.
 */
export async function requireAcademyStaffForSso(
  req: NextRequest,
  requestedTenantId?: string | null
): Promise<
  | {
      ok: true;
      supabaseAdmin: SupabaseClient;
      staff: {
        instructorId: string;
        email: string;
        name: string;
        role: string;
        position: string;
        isBranchAdmin: boolean;
        tenant: MappedBoardTenant;
      };
      clientIp: string;
    }
  | { ok: false; error: string; status: number }
> {
  const accessToken = extractBearerOrCookieToken(req);
  if (!accessToken) {
    return { ok: false, error: "로그인이 필요합니다.", status: 401 };
  }

  const supabaseAdmin = getSupabaseAdmin();
  const {
    data: { user },
    error: authErr,
  } = await supabaseAdmin.auth.getUser(accessToken);

  if (authErr || !user) {
    return { ok: false, error: "유효하지 않거나 만료된 로그인 세션입니다.", status: 401 };
  }

  const { data: inst, error: instErr } = await supabaseAdmin
    .from("instructor")
    .select("instructor_id, name, email, role, position, status, tenant_id")
    .eq("instructor_id", user.id)
    .maybeSingle();

  if (instErr || !inst) {
    return { ok: false, error: "등록된 강사/교직원 계정을 찾을 수 없습니다.", status: 403 };
  }

  const status = String(inst.status || "재직").trim();
  if (["퇴직", "퇴사", "가입대기"].includes(status)) {
    return { ok: false, error: `현재 계정 상태(${status})로는 전자칠판을 실행할 수 없습니다.`, status: 403 };
  }

  const role = String(inst.role || "TEACHER").toUpperCase();
  const pos = String(inst.position || "");
  if (role === "GUEST" || pos.includes("테스트") || pos.includes("체험")) {
    return { ok: false, error: "체험용(읽기 전용) 계정에서는 전자칠판 SSO 연동이 제한됩니다.", status: 403 };
  }

  const isSuperAdmin =
    role === "SUPER_ADMIN" || pos.includes("최고관리자") || pos.includes("대장");
  const isBranchAdmin =
    isSuperAdmin ||
    ["ADMIN", "MANAGER", "PRINCIPAL", "VICE_ADMIN"].includes(role) ||
    pos.includes("원장") ||
    pos.includes("실장");

  // 최고관리자 또는 본사(HQ) 소속이 특정 직영 지점(requestedTenantId)으로 전자칠판을 여는 경우 허용
  let targetTid = String(inst.tenant_id || "").trim();
  if (requestedTenantId && isUuidLike(requestedTenantId)) {
    if (isSuperAdmin || targetTid === PRIMARY_COMPANY_GROUP_ID) {
      targetTid = requestedTenantId.trim();
    }
  }

  const mappedTenant = await resolveBoardMappedTenant(supabaseAdmin, {
    tenantId: targetTid,
  });

  if (!mappedTenant) {
    return {
      ok: false,
      error: "전자칠판과 연결 가능한 학원 지점 정보를 찾을 수 없습니다 (외부 일반 기업 워크스페이스 제외).",
      status: 403,
    };
  }

  return {
    ok: true,
    supabaseAdmin,
    staff: {
      instructorId: String(inst.instructor_id),
      email: String(inst.email || user.email || ""),
      name: String(inst.name || "선생님"),
      role,
      position: pos,
      isBranchAdmin,
      tenant: mappedTenant,
    },
    clientIp: extractClientIp(req),
  };
}

export async function recordBridgeAuditLog(
  supabaseAdmin: SupabaseClient,
  entry: {
    eventType: string;
    tenantId?: string | null;
    instructorId?: string | null;
    boardAcademyId?: string | null;
    clientIp?: string | null;
    summary?: Record<string, unknown>;
  }
): Promise<void> {
  try {
    await supabaseAdmin.from("bridge_sync_audit_log").insert({
      event_type: entry.eventType,
      tenant_id: entry.tenantId && isUuidLike(entry.tenantId) ? entry.tenantId : null,
      instructor_id:
        entry.instructorId && isUuidLike(entry.instructorId) ? entry.instructorId : null,
      board_academy_id: entry.boardAcademyId || null,
      client_ip: entry.clientIp || null,
      payload_summary: entry.summary || {},
    });
  } catch {
    // 마이그레이션 14번 실행 전이라도 메인 기능 흐름을 막지 않음
  }
}

/**
 * 교사용 일회성 SSO 핸드오프 토큰(2분 유효) 발급 및 DB 논스 기록
 */
export async function issueBoardSsoHandoff(params: {
  supabaseAdmin: SupabaseClient;
  staff: {
    instructorId: string;
    email: string;
    name: string;
    role: string;
    position: string;
    isBranchAdmin: boolean;
    tenant: MappedBoardTenant;
  };
  secret: string;
  clientIp: string;
  returnPath?: string | null;
}): Promise<{
  token: string;
  callbackUrl: string;
  returnPath: string;
  launchUrl: string;
  boardBaseUrl: string;
  expiresAt: string;
  noncePersisted: boolean;
}> {
  const { supabaseAdmin, staff, secret, clientIp, returnPath } = params;
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + SSO_HANDOFF_TTL_SECONDS;
  const jti = randomUUID();
  const expiresAt = new Date(expSec * 1000).toISOString();

  let noncePersisted = false;
  const { error: nonceErr } = await supabaseAdmin.from("bridge_sso_nonce").insert({
    jti,
    instructor_id: staff.instructorId,
    tenant_id: staff.tenant.tenantId,
    target_app: "logica_board",
    issued_ip: clientIp,
    expires_at: expiresAt,
  });

  if (!nonceErr) {
    noncePersisted = true;
  }

  const payload: BridgeTokenPayload = {
    typ: "sso_handoff",
    iss: "logica-admin",
    aud: "logica-board",
    jti,
    iat: nowSec,
    exp: expSec,
    sub: staff.instructorId,
    email: staff.email,
    name: staff.name,
    role: staff.role,
    position: staff.position,
    isBranchAdmin: staff.isBranchAdmin,
    tenantId: staff.tenant.tenantId,
    tenantName: staff.tenant.name,
    tenantType: staff.tenant.tenantType,
    companyGroupId: staff.tenant.companyGroupId,
    businessNumberDigits: staff.tenant.businessNumberDigits,
    boardAcademyId: staff.tenant.boardAcademyId,
  };

  const token = signBridgeToken(payload, secret);
  const boardBaseUrl = getBoardBaseUrl();
  const cleanReturnPath =
    returnPath && returnPath.startsWith("/") && !returnPath.startsWith("//")
      ? returnPath
      : "/my";

  const callbackUrl = `${boardBaseUrl}/api/sso/callback`;
  const url = new URL(callbackUrl);
  url.searchParams.set("token", token);
  if (cleanReturnPath !== "/") {
    url.searchParams.set("next", cleanReturnPath);
  }

  await recordBridgeAuditLog(supabaseAdmin, {
    eventType: "SSO_HANDOFF_ISSUED",
    tenantId: staff.tenant.tenantId,
    instructorId: staff.instructorId,
    boardAcademyId: staff.tenant.boardAcademyId,
    clientIp,
    summary: {
      jti,
      noncePersisted,
      returnPath: cleanReturnPath,
      boardBaseUrl,
    },
  });

  return {
    token,
    callbackUrl,
    returnPath: cleanReturnPath,
    launchUrl: url.toString(),
    boardBaseUrl,
    expiresAt,
    noncePersisted,
  };
}

/**
 * logica_board 측에서 SSO 검증 후 발급받은 8시간 bridge_session 토큰으로
 * 학원 반·학생·문항·클리닉 API를 호출할 때 인증을 검증합니다.
 */
export async function requireBridgeCaller(
  req: NextRequest,
  tenantHint?: {
    tenantId?: string | null;
    boardAcademyId?: string | null;
    businessNumber?: string | null;
    instructorId?: string | null;
  },
  rawBodyForHmac = ""
): Promise<
  | {
      ok: true;
      supabaseAdmin: SupabaseClient;
      caller: AuthenticatedBridgeCaller;
    }
  | { ok: false; error: string; status: number }
> {
  const secretRes = getBridgeSharedSecret();
  if (!secretRes.ok) {
    return { ok: false, error: secretRes.error, status: 503 };
  }

  const supabaseAdmin = getSupabaseAdmin();
  const clientIp = extractClientIp(req);

  // 1) Bearer bridge_session 토큰 우선 확인
  const authHeader = req.headers.get("authorization") || "";
  if (/^Bearer\s+/i.test(authHeader)) {
    const rawToken = authHeader.replace(/^Bearer\s+/i, "").trim();
    const verified = verifyBridgeToken(rawToken, secretRes.secret, "bridge_session");
    if (!verified.ok) {
      return verified;
    }

    const p = verified.payload;
    const mappedTenant = await resolveBoardMappedTenant(supabaseAdmin, {
      tenantId: p.tenantId,
      boardAcademyId: p.boardAcademyId,
      businessNumber: p.businessNumberDigits,
    });

    if (!mappedTenant) {
      return { ok: false, error: "매핑된 학원 지점을 찾을 수 없습니다.", status: 404 };
    }

    return {
      ok: true,
      supabaseAdmin,
      caller: {
        mode: "session_token",
        instructorId: p.sub,
        instructorName: p.name,
        role: p.role,
        isBranchAdmin: p.isBranchAdmin,
        tenant: mappedTenant,
        clientIp,
      },
    };
  }

  // 2) 서버 간(Server-to-Server) HMAC / Shared Secret 헤더 검증
  const s2s = verifyBoardServerAuth(req, secretRes.secret, rawBodyForHmac);
  if (!s2s.ok) {
    return { ok: false, error: s2s.error, status: 401 };
  }

  const mappedTenant = await resolveBoardMappedTenant(supabaseAdmin, {
    tenantId: tenantHint?.tenantId,
    boardAcademyId: tenantHint?.boardAcademyId,
    businessNumber: tenantHint?.businessNumber,
  });

  if (!mappedTenant) {
    return {
      ok: false,
      error:
        "일치하는 학원 지점을 찾을 수 없습니다 (tenantId, boardAcademyId 또는 사업자등록번호 확인 필요).",
      status: 404,
    };
  }

  return {
    ok: true,
    supabaseAdmin,
    caller: {
      mode: "server_secret",
      instructorId:
        tenantHint?.instructorId && isUuidLike(tenantHint.instructorId)
          ? tenantHint.instructorId
          : null,
      instructorName: "logica_board 서버",
      role: "BOARD_SERVER",
      isBranchAdmin: true,
      tenant: mappedTenant,
      clientIp,
    },
  };
}

/**
 * SSO 검증 통과 시 발급하는 8시간 유효 브리지 세션 토큰 생성기
 */
export function issueBridgeSessionToken(
  handoff: BridgeTokenPayload,
  tenant: MappedBoardTenant,
  secret: string
): { bridgeSessionToken: string; expiresAt: string } {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + BRIDGE_SESSION_TTL_SECONDS;
  const sessionPayload: BridgeTokenPayload = {
    ...handoff,
    typ: "bridge_session",
    jti: randomUUID(),
    iat: nowSec,
    exp: expSec,
    tenantId: tenant.tenantId,
    tenantName: tenant.name,
    tenantType: tenant.tenantType,
    companyGroupId: tenant.companyGroupId,
    businessNumberDigits: tenant.businessNumberDigits,
    boardAcademyId: tenant.boardAcademyId,
  };
  return {
    bridgeSessionToken: signBridgeToken(sessionPayload, secret),
    expiresAt: new Date(expSec * 1000).toISOString(),
  };
}
