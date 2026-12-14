// src/lib/hq/serverAuth.ts
import { createHash } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { extractClientIp } from "./auditLogServer";
import {
  normalizeCompanySettings,
  readCompanySettingsServer,
} from "./companySettingsServer";
import {
  FALLBACK_HQ_TENANT_ID,
  FALLBACK_TENANT_NAMES,
  getRankLevel,
  inferRankFromPosition,
} from "./constants";
import { isIpMatchedByRule } from "./defaultSecuritySettings";
import { resolveMemberPermissions } from "./hqPermissionEngine";
import { resolveMemberDisplayPosition } from "./orgTreeHelper";
import {
  bindHqRequestTenantContext,
  HQ_WORKSPACE_OVERRIDE_COOKIE,
  HQ_WORKSPACE_OVERRIDE_HEADER,
  initHqRequestTenantScope,
  isPrimaryHqTenant,
  isUuidLike,
  type NormalizedTenantInfo,
  normalizeTenantRow,
  PRIMARY_COMPANY_GROUP_ID,
  PRIMARY_HQ_TENANT_ID,
  type RawTenantRow,
} from "./tenantScopeServer";
import type { HqRankCode, HqSecuritySettings } from "./types";
import {
  ensureCleanSupabaseServerEnv,
  getCleanSupabaseServiceRoleKey,
  getCleanSupabaseUrl,
} from "../supabaseEnvSanitizer";

ensureCleanSupabaseServerEnv();

export function getSupabaseAdmin(): SupabaseClient {
  return createClient(
    getCleanSupabaseUrl(),
    getCleanSupabaseServiceRoleKey(),
    {
      auth: { persistSession: false, autoRefreshToken: false },
    }
  );
}

export function apiFail(error: string, status = 400) {
  return NextResponse.json({ success: false, error }, { status });
}

export function isMissingHqTableError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err.details || "");
  if (code === "42P01" || code === "PGRST205") return true;
  return (
    /hq_(member_profile|approval_doc|approval_step|expense|attendance|contract|payroll|publication|company_settings)/i.test(
      msg
    ) && /(does not exist|schema cache|Could not find the table)/i.test(msg)
  );
}

export function isMissingHqColumnError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err.details || "");
  if (code === "42703" || code === "PGRST204") return true;
  return /column .* does not exist|Could not find the '.+' column/i.test(msg);
}

export function extractBearerOrCookieToken(
  req: NextRequest
): string | undefined {
  let token = req.headers
    .get("authorization")
    ?.replace(/^Bearer\s+/i, "")
    .trim();
  if (!token) token = req.cookies.get("sb-access-token")?.value;
  if (!token) {
    const authCookie = req.cookies
      .getAll()
      .find((c) => c.name.startsWith("sb-") && c.name.endsWith("-auth-token"));
    if (authCookie) {
      try {
        const parsed = JSON.parse(authCookie.value);
        if (Array.isArray(parsed) && parsed[0]) token = parsed[0];
      } catch {
        // ignore malformed cookie
      }
    }
  }
  return token || undefined;
}

export function extractWorkspaceOverrideId(
  req: NextRequest
): string | undefined {
  const fromHeader = req.headers.get(HQ_WORKSPACE_OVERRIDE_HEADER)?.trim();
  if (fromHeader && isUuidLike(fromHeader)) return fromHeader;
  const fromCookie = req.cookies.get(HQ_WORKSPACE_OVERRIDE_COOKIE)?.value?.trim();
  if (fromCookie && isUuidLike(fromCookie)) return fromCookie;
  return undefined;
}

export interface HqCallerInfo {
  userId: string;
  name: string;
  email: string;
  department: string;
  rankCode: HqRankCode;
  rankLevel: number;
  jobTitle: string;
  tenantId: string | null;
  /** 현재 접속 중인 본부(HQ / EXTERNAL_HQ) 워크스페이스 테넌트 ID */
  workspaceTenantId: string;
  /** 현재 접속 중인 본부 워크스페이스 명칭 */
  workspaceTenantName: string;
  /** 워크스페이스 구분 ('HQ': 로지카 본사, 'EXTERNAL_HQ': 외부 분양 기업) */
  workspaceTenantType: "HQ" | "EXTERNAL_HQ";
  /** 외부 분양 기업 여부 */
  isExternalHq: boolean;
  /** 플랫폼 수퍼어드민(Lv.6)이 타 기업 워크스페이스로 전환 접속 중인지 여부 */
  isWorkspaceSwitched: boolean;
  /** 사내 메신저 · 조직도 공유 경계 법인 그룹 ID */
  companyGroupId: string;
  /** 동일 법인 그룹에 속한 전체 지점(본사 + 직영 본원 + 직영 분원) 테넌트 ID 집합 */
  groupTenantIds: Set<string>;
  /** 현재 워크스페이스 그룹 내 HQ 성격 테넌트 ID 집합 (외부 기업은 자기 테넌트만 포함) */
  hqTenantIds: Set<string>;
  tenantNames: Record<string, string>;
  isGhost: boolean;
  /** 플랫폼 개발자 수퍼어드민(Lv.6) — 외부 분양 기업 계정은 절대 true 불가 */
  isDevSuperAdmin: boolean;
  isSystemOwner: boolean;
  isHqAdmin: boolean;
  isHrManager: boolean;
  isDelegatedHrAdmin: boolean;
  schemaMissing: boolean;
  extSchemaMissing: boolean;
}

interface ResolvedHqCallerBase {
  caller: HqCallerInfo;
  securitySettings?: HqSecuritySettings;
}

interface CachedHqCallerEntry extends ResolvedHqCallerBase {
  expiresAtMs: number;
}

type BaseResolutionResult =
  | { ok: true; base: ResolvedHqCallerBase }
  | { ok: false; status: number; error: string };

const HQ_CALLER_CACHE_TTL_MS = 20_000;
const HQ_CALLER_CACHE_MAX_SIZE = 300;
const RPC_COOLDOWN_MS = 60_000;

const hqCallerCache = new Map<string, CachedHqCallerEntry>();
const inFlightCallerResolutions = new Map<
  string,
  Promise<BaseResolutionResult>
>();
let callerContextRpc2ArgUnsupportedUntil = 0;
let callerContextRpc1ArgUnsupportedUntil = 0;

/**
 * 권한·직급·회사 보안 설정 변경 즉시 단기 인증 캐시를 무효화합니다.
 */
export function invalidateHqCallerCache(targetUserId?: string): void {
  if (!targetUserId) {
    hqCallerCache.clear();
    return;
  }
  const cleanId = String(targetUserId).trim();
  for (const [key, entry] of hqCallerCache.entries()) {
    if (entry.caller.userId === cleanId) {
      hqCallerCache.delete(key);
    }
  }
}

function hashTokenKey(token: string, overrideTenantId?: string): string {
  const hash = createHash("sha256").update(token).digest("hex");
  return overrideTenantId ? `${hash}:${overrideTenantId.toLowerCase()}` : hash;
}

function cloneCallerInfo(src: HqCallerInfo): HqCallerInfo {
  return {
    ...src,
    hqTenantIds: new Set(src.hqTenantIds),
    groupTenantIds: new Set(src.groupTenantIds),
    tenantNames: { ...src.tenantNames },
  };
}

function evaluateIpRestriction(
  req: NextRequest,
  caller: HqCallerInfo,
  sec?: HqSecuritySettings
): NextResponse | null {
  if (
    !sec?.ip_restriction_enabled ||
    !Array.isArray(sec.allowed_ips) ||
    sec.allowed_ips.length === 0
  ) {
    return null;
  }

  const clientIp = extractClientIp(req);
  const isLocalhost =
    clientIp === "127.0.0.1" ||
    clientIp === "::1" ||
    clientIp === "localhost";
  const pathname = req.nextUrl?.pathname || "";
  const isAdminRecoveryPath =
    caller.isHqAdmin &&
    (pathname.startsWith("/api/hq/settings") ||
      pathname.startsWith("/api/hq/audit-logs"));
  const skipForSuperAdmin =
    caller.isDevSuperAdmin || (caller.isHqAdmin && !sec.ip_restrict_super_admin);

  if (isLocalhost || isAdminRecoveryPath || skipForSuperAdmin) {
    return null;
  }

  const matched = sec.allowed_ips.some((entry) =>
    isIpMatchedByRule(clientIp, entry.ip_or_cidr)
  );
  if (matched) return null;

  const scope = sec.ip_restriction_scope || "모든 기능 제한";
  const method = req.method.toUpperCase();
  if (scope === "모든 기능 제한") {
    return apiFail(
      `허용되지 않은 IP(${clientIp})에서의 HQ 접근이 제한되어 있습니다.`,
      403
    );
  }
  if (scope === "쓰기·다운로드만 제한" && method !== "GET") {
    return apiFail(
      `허용되지 않은 외부 IP(${clientIp})에서는 조회만 가능하며 변경 작업이 제한됩니다.`,
      403
    );
  }
  if (
    scope === "급여·인사 민감정보만 제한" &&
    (pathname.startsWith("/api/hq/payroll") ||
      pathname.startsWith("/api/hq/contracts"))
  ) {
    return apiFail(
      `허용된 사내 IP 외(${clientIp})에서는 급여·전자계약 민감정보에 접근할 수 없습니다.`,
      403
    );
  }
  return null;
}

async function resolveHqCallerBaseUncached(
  token: string,
  requestedOverrideTenantId?: string
): Promise<BaseResolutionResult> {
  const supabaseAdmin = getSupabaseAdmin();
  const {
    data: { user },
    error: userErr,
  } = await supabaseAdmin.auth.getUser(token);

  if (userErr || !user) {
    return {
      ok: false,
      status: 401,
      error: "유효하지 않거나 만료된 세션입니다. 다시 로그인해 주세요.",
    };
  }

  let inst: any = null;
  let tenantsList: RawTenantRow[] = [];
  let rpcHqAdmin = false;
  let prof: any = null;
  let schemaMissing = false;
  let extSchemaMissing = false;
  let rpcPermCfg: any = undefined;
  let rpcSecCfg: any = undefined;
  let rpcWorkspaceTid: string | null = null;
  let loadedViaRpc = false;

  const now = Date.now();
  // 1순위: 멀티테넌트 2인자 RPC (resolve_hq_caller_context(p_user_id, p_override_tenant_id))
  if (now >= callerContextRpc2ArgUnsupportedUntil) {
    const { data: rpcCtx, error: rpcErr } = await supabaseAdmin.rpc(
      "resolve_hq_caller_context",
      {
        p_user_id: user.id,
        p_override_tenant_id: requestedOverrideTenantId || null,
      }
    );

    if (!rpcErr && rpcCtx && typeof rpcCtx === "object") {
      loadedViaRpc = true;
      const ctx = rpcCtx as Record<string, any>;
      inst = ctx.instructor || null;
      tenantsList = Array.isArray(ctx.tenants) ? ctx.tenants : [];
      rpcHqAdmin = ctx.is_db_hq_admin === true;
      prof = ctx.profile || null;
      schemaMissing = Boolean(ctx.schema_missing);
      extSchemaMissing = Boolean(ctx.ext_schema_missing);
      rpcWorkspaceTid = ctx.workspace_tenant_id
        ? String(ctx.workspace_tenant_id)
        : null;
      rpcPermCfg = ctx.permission_settings;
      rpcSecCfg = ctx.security_settings;
    } else if (rpcErr) {
      callerContextRpc2ArgUnsupportedUntil = now + RPC_COOLDOWN_MS;
    }
  }

  // 2순위: 구버전 1인자 RPC 폴백
  if (!loadedViaRpc && now >= callerContextRpc1ArgUnsupportedUntil) {
    const { data: rpcCtx, error: rpcErr } = await supabaseAdmin.rpc(
      "resolve_hq_caller_context",
      { p_user_id: user.id }
    );
    if (!rpcErr && rpcCtx && typeof rpcCtx === "object") {
      loadedViaRpc = true;
      const ctx = rpcCtx as Record<string, any>;
      inst = ctx.instructor || null;
      tenantsList = Array.isArray(ctx.tenants) ? ctx.tenants : [];
      rpcHqAdmin = ctx.is_db_hq_admin === true;
      prof = ctx.profile || null;
      schemaMissing = Boolean(ctx.schema_missing);
      extSchemaMissing = Boolean(ctx.ext_schema_missing);
      rpcPermCfg = ctx.permission_settings;
      rpcSecCfg = ctx.security_settings;
    } else if (rpcErr) {
      callerContextRpc1ArgUnsupportedUntil = now + RPC_COOLDOWN_MS;
    }
  }

  // 3순위: 직접 쿼리 폴백 (SQL 패치 미적용 시에도 무중단 동작)
  if (!loadedViaRpc) {
    const supabaseAsUser = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL || "",
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "",
      {
        global: { headers: { Authorization: `Bearer ${token}` } },
        auth: { persistSession: false },
      }
    );

    const [instRes, tenantRes, adminRpcRes, profileRes, extProbeRes] =
      await Promise.all([
        supabaseAdmin
          .from("instructor")
          .select(
            "instructor_id, name, role, position, chat_position, department, tenant_id, status"
          )
          .eq("instructor_id", user.id)
          .maybeSingle(),
        supabaseAdmin.from("academy_tenant").select("*"),
        supabaseAsUser.rpc("is_hq_admin"),
        supabaseAdmin
          .from("hq_member_profile")
          .select("*")
          .eq("instructor_id", user.id)
          .maybeSingle(),
        supabaseAdmin.from("hq_attendance").select("attendance_id").limit(1),
      ]);

    if (!instRes.error && instRes.data) {
      inst = instRes.data;
    }
    tenantsList = (tenantRes.data || []) as RawTenantRow[];
    rpcHqAdmin = adminRpcRes.data === true;
    schemaMissing = isMissingHqTableError(profileRes.error);
    extSchemaMissing = isMissingHqTableError(extProbeRes.error);
    prof = !profileRes.error ? profileRes.data : null;
  }

  if (!inst) {
    return {
      ok: false,
      status: 403,
      error: "본부 구성원 계정을 찾을 수 없습니다.",
    };
  }

  if (
    String(inst.status || "") === "가입대기" ||
    prof?.work_status === "가입대기"
  ) {
    return {
      ok: false,
      status: 403,
      error:
        "가입 승인 대기 중인 계정입니다. 최고 관리자의 승인 후 이용할 수 있습니다.",
    };
  }

  const tenantNames: Record<string, string> = { ...FALLBACK_TENANT_NAMES };
  const tenantInfoMap = new Map<string, NormalizedTenantInfo>();

  tenantsList.forEach((t) => {
    const info = normalizeTenantRow(t);
    tenantNames[info.tenantId] = info.name;
    tenantInfoMap.set(info.tenantId, info);
  });

  if (!tenantInfoMap.has(PRIMARY_HQ_TENANT_ID)) {
    tenantInfoMap.set(
      PRIMARY_HQ_TENANT_ID,
      normalizeTenantRow({
        tenant_id: PRIMARY_HQ_TENANT_ID,
        name: tenantNames[PRIMARY_HQ_TENANT_ID] || "본사",
        tenant_type: "HQ",
        company_group_id: PRIMARY_COMPANY_GROUP_ID,
      })
    );
  }

  const homeTid = inst.tenant_id ? String(inst.tenant_id).trim() : "";
  const homeTenantInfo = homeTid ? tenantInfoMap.get(homeTid) : undefined;
  const callerHomeIsExternalHq = Boolean(homeTenantInfo?.isExternalHq);
  const isAnyHqMember = Boolean(homeTenantInfo?.isAnyHqWorkspace);

  const posStr = String(inst.position || "");
  const isSuperRole =
    !callerHomeIsExternalHq &&
    (String(inst.role || "").toUpperCase() === "SUPER_ADMIN" ||
      posStr.includes("최고관리자") ||
      posStr.includes("대장"));

  const devEmails = (process.env.HQ_DEV_SUPER_ADMIN_EMAILS || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const isEnvDevSuper = Boolean(
    user.email && devEmails.includes(user.email.toLowerCase())
  );

  const inferred = inferRankFromPosition(inst.chat_position, inst.position);
  let rankCode: HqRankCode;
  if (isEnvDevSuper) {
    rankCode = "SUPER_ADMIN";
  } else if (callerHomeIsExternalHq) {
    // 외부 분양 기업 계정은 최대 CEO(Lv.5)까지만 허용 (플랫폼 Lv.6 권한 원천 차단)
    const candidate = (prof?.rank_code as HqRankCode) || inferred.rankCode;
    rankCode = candidate === "SUPER_ADMIN" ? "CEO" : candidate;
  } else if (
    prof?.rank_code === "SUPER_ADMIN" ||
    inferred.rankCode === "SUPER_ADMIN" ||
    isSuperRole
  ) {
    // Lv.6 최고관리자(유령 계정 포함)는 자동 생성된 하위 프로필 직급으로 강등되지 않고 항상 SUPER_ADMIN 유지
    rankCode = "SUPER_ADMIN";
  } else {
    rankCode = (prof?.rank_code as HqRankCode) || inferred.rankCode;
  }

  const rankLevel = getRankLevel(rankCode);
  const isDevSuperAdmin =
    !callerHomeIsExternalHq &&
    (rankCode === "SUPER_ADMIN" || rankLevel >= 6 || isSuperRole);

  const effectiveRpcHqAdmin = !callerHomeIsExternalHq && rpcHqAdmin;

  if (!isAnyHqMember && !isSuperRole && !effectiveRpcHqAdmin && !isDevSuperAdmin) {
    return {
      ok: false,
      status: 403,
      error: "본부(HQ) 소속 임직원만 접근할 수 있습니다.",
    };
  }

  // 접속 워크스페이스 결정 (기본: 본인 소속 HQ 테넌트 / Lv.6 수퍼어드민: 워크스페이스 전환 허용)
  const defaultWorkspaceTid = homeTenantInfo?.isAnyHqWorkspace
    ? homeTenantInfo.tenantId
    : prof?.tenant_id && tenantInfoMap.get(String(prof.tenant_id))?.isAnyHqWorkspace
      ? String(prof.tenant_id)
      : PRIMARY_HQ_TENANT_ID;

  let workspaceTenantId = defaultWorkspaceTid;
  let isWorkspaceSwitched = false;

  if (
    isDevSuperAdmin &&
    requestedOverrideTenantId &&
    tenantInfoMap.get(requestedOverrideTenantId)?.isAnyHqWorkspace
  ) {
    workspaceTenantId = requestedOverrideTenantId;
    isWorkspaceSwitched =
      workspaceTenantId.toLowerCase() !== defaultWorkspaceTid.toLowerCase();
  }

  const activeWorkspaceInfo =
    tenantInfoMap.get(workspaceTenantId) ||
    normalizeTenantRow({
      tenant_id: workspaceTenantId,
      name: tenantNames[workspaceTenantId] || "본사",
      tenant_type: isPrimaryHqTenant(workspaceTenantId) ? "HQ" : "EXTERNAL_HQ",
    });

  const isExternalHq = activeWorkspaceInfo.isExternalHq;
  const workspaceTenantType: "HQ" | "EXTERNAL_HQ" = isExternalHq
    ? "EXTERNAL_HQ"
    : "HQ";
  const companyGroupId = activeWorkspaceInfo.companyGroupId;

  const groupTenantIds = new Set<string>();
  const hqTenantIds = new Set<string>();

  for (const info of tenantInfoMap.values()) {
    if (info.companyGroupId.toLowerCase() === companyGroupId.toLowerCase()) {
      groupTenantIds.add(info.tenantId);
      if (info.isAnyHqWorkspace) {
        hqTenantIds.add(info.tenantId);
      }
    }
  }
  hqTenantIds.add(workspaceTenantId);
  groupTenantIds.add(workspaceTenantId);
  if (isPrimaryHqTenant(workspaceTenantId)) {
    hqTenantIds.add(FALLBACK_HQ_TENANT_ID);
    groupTenantIds.add(FALLBACK_HQ_TENANT_ID);
  }

  // 워크스페이스별 권한·보안 설정 로드
  let permCfg: any = undefined;
  let secCfg: HqSecuritySettings | undefined = undefined;

  const rpcMatchesActiveWorkspace =
    loadedViaRpc &&
    (rpcWorkspaceTid
      ? rpcWorkspaceTid.toLowerCase() === workspaceTenantId.toLowerCase()
      : isPrimaryHqTenant(workspaceTenantId));

  if (rpcMatchesActiveWorkspace && (rpcPermCfg !== undefined || rpcSecCfg !== undefined)) {
    const normalized = normalizeCompanySettings(
      {
        extra_settings: {
          ...(rpcPermCfg !== null && rpcPermCfg !== undefined
            ? { permission_settings: rpcPermCfg }
            : {}),
          ...(rpcSecCfg !== null && rpcSecCfg !== undefined
            ? { security_settings: rpcSecCfg }
            : {}),
        },
      },
      { isExternalHq }
    );
    permCfg = normalized.extra_settings?.permission_settings;
    secCfg = normalized.extra_settings?.security_settings;
  } else {
    try {
      const { settings } = await readCompanySettingsServer(supabaseAdmin, {
        tenantId: workspaceTenantId,
        isExternalHq,
      });
      permCfg = settings.extra_settings?.permission_settings;
      secCfg = settings.extra_settings?.security_settings;
    } catch {
      // ignore fallback settings read error
    }
  }

  const rawExtra =
    prof?.profile_extra && typeof prof.profile_extra === "object"
      ? prof.profile_extra
      : {};
  const isGhost = isWorkspaceSwitched
    ? true
    : typeof rawExtra.is_ghost === "boolean"
      ? rawExtra.is_ghost
      : !isAnyHqMember;

  const department = (prof?.department || inst.department || "미지정").trim();
  const jobTitle = resolveMemberDisplayPosition({
    department,
    rank_code: rankCode,
    job_title: prof?.job_title || inferred.jobTitle,
    is_dept_head: Boolean(prof?.is_dept_head ?? inferred.isDeptHead),
    profile_extra: rawExtra,
  });

  const isTenantCeo =
    !isWorkspaceSwitched &&
    rankCode === "CEO" &&
    homeTid.toLowerCase() === workspaceTenantId.toLowerCase();

  const isSystemOwner =
    isDevSuperAdmin || effectiveRpcHqAdmin || isSuperRole || isTenantCeo;
  let isHqAdmin = isSystemOwner;

  let isDelegatedHrAdmin = !isHqAdmin && Boolean(prof?.is_hr_admin);
  let isHrManager =
    isHqAdmin ||
    Boolean(prof?.is_hr_admin) ||
    (department.includes("경영지원") && rankLevel >= 3);

  try {
    const callerName = String(inst.name || "").trim();
    if (permCfg && callerName) {
      const resolved = resolveMemberPermissions({
        member: {
          instructor_id: String(user.id),
          name: callerName,
          department,
          is_dept_head: Boolean(prof?.is_dept_head || inferred.isDeptHead),
          rank_code: rankCode,
          profile_extra:
            prof?.profile_extra && typeof prof.profile_extra === "object"
              ? prof.profile_extra
              : null,
        },
        rawSettings: permCfg,
        isDbHqAdmin: isSystemOwner,
      });

      if (resolved.isSuperAdmin) {
        isHqAdmin = true;
        isHrManager = true;
      } else {
        const ep = resolved.effectivePermissions;
        const hasAdminPerm = Boolean(
          ep["company.basic_manage"] ||
            ep["hr.employment_manage"] ||
            ep["payroll.run"] ||
            ep["payroll.year_end"] ||
            ep["permission.manage"] ||
            ep["audit.view"] ||
            ep["menu.settings"] ||
            ep["menu.insights"]
        );
        if (hasAdminPerm) {
          if (!isHrManager) isDelegatedHrAdmin = true;
          isHrManager = true;
        }
      }
    } else if (!permCfg) {
      isHqAdmin = isSystemOwner || rankCode === "CEO";
      if (isHqAdmin || rankLevel >= 4) isHrManager = true;
    }
  } catch {
    // 권한 해석 오류 시 기본 역할 유지
  }

  return {
    ok: true,
    base: {
      caller: {
        userId: user.id,
        name: inst.name || "본부 구성원",
        email: user.email || "-",
        department,
        rankCode,
        rankLevel,
        jobTitle,
        tenantId: inst.tenant_id ? String(inst.tenant_id) : null,
        workspaceTenantId,
        workspaceTenantName: activeWorkspaceInfo.name,
        workspaceTenantType,
        isExternalHq,
        isWorkspaceSwitched,
        companyGroupId,
        groupTenantIds,
        hqTenantIds,
        tenantNames,
        isGhost,
        isDevSuperAdmin,
        isSystemOwner,
        isHqAdmin,
        isHrManager,
        isDelegatedHrAdmin,
        schemaMissing,
        extSchemaMissing,
      },
      securitySettings: secCfg,
    },
  };
}

/**
 * 본부(HQ / EXTERNAL_HQ) 전용 API 인증·권한·멀티테넌트 컨텍스트 가드
 */
export async function requireHqCaller(
  req: NextRequest
): Promise<HqCallerInfo | NextResponse> {
  // 첫 await 이전에 현재 HTTP 요청 전용 AsyncLocalStorage 가변 박스를 선점
  initHqRequestTenantScope();

  const token = extractBearerOrCookieToken(req);
  if (!token) return apiFail("본부 로그인이 필요합니다.", 401);

  const requestedOverrideTenantId = extractWorkspaceOverrideId(req);
  const cacheKey = hashTokenKey(token, requestedOverrideTenantId);
  const now = Date.now();
  const cached = hqCallerCache.get(cacheKey);

  if (cached && now < cached.expiresAtMs) {
    const ipBlock = evaluateIpRestriction(
      req,
      cached.caller,
      cached.securitySettings
    );
    if (ipBlock) return ipBlock;
    bindHqRequestTenantContext({
      workspaceTenantId: cached.caller.workspaceTenantId,
      companyGroupId: cached.caller.companyGroupId,
      isExternalHq: cached.caller.isExternalHq,
    });
    return cloneCallerInfo(cached.caller);
  }

  if (cached) {
    hqCallerCache.delete(cacheKey);
  }

  let pending = inFlightCallerResolutions.get(cacheKey);
  if (!pending) {
    pending = resolveHqCallerBaseUncached(
      token,
      requestedOverrideTenantId
    ).finally(() => {
      inFlightCallerResolutions.delete(cacheKey);
    });
    inFlightCallerResolutions.set(cacheKey, pending);
  }

  const outcome = await pending;
  if (!outcome.ok) {
    return apiFail(outcome.error, outcome.status);
  }

  if (hqCallerCache.size >= HQ_CALLER_CACHE_MAX_SIZE) {
    const pruneNow = Date.now();
    for (const [k, v] of hqCallerCache.entries()) {
      if (pruneNow >= v.expiresAtMs) hqCallerCache.delete(k);
    }
    if (hqCallerCache.size >= HQ_CALLER_CACHE_MAX_SIZE) {
      const oldestKey = hqCallerCache.keys().next().value;
      if (oldestKey) hqCallerCache.delete(oldestKey);
    }
  }

  hqCallerCache.set(cacheKey, {
    caller: outcome.base.caller,
    securitySettings: outcome.base.securitySettings,
    expiresAtMs: Date.now() + HQ_CALLER_CACHE_TTL_MS,
  });

  const ipBlock = evaluateIpRestriction(
    req,
    outcome.base.caller,
    outcome.base.securitySettings
  );
  if (ipBlock) return ipBlock;

  bindHqRequestTenantContext({
    workspaceTenantId: outcome.base.caller.workspaceTenantId,
    companyGroupId: outcome.base.caller.companyGroupId,
    isExternalHq: outcome.base.caller.isExternalHq,
  });

  return cloneCallerInfo(outcome.base.caller);
}
