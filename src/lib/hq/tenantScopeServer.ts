// src/lib/hq/tenantScopeServer.ts
import { AsyncLocalStorage } from "async_hooks";
import type { SupabaseClient } from "@supabase/supabase-js";
import { FALLBACK_HQ_TENANT_ID } from "./constants";
import { isHqTenantName } from "./messengerOrgFilter";
import type { HqEnabledModules } from "./types";

/**
 * 로지카 자체 본사(천종현수학연구소) 테넌트 ID 및 기본 법인 그룹 ID.
 * - 로지카 본사 + 직영 본원 + 직영 분원은 동일한 company_group_id를 공유합니다.
 * - 가맹 학원(FRANCHISE) 및 외부 분양 기업(EXTERNAL_HQ)은 각자 고유한 company_group_id를 갖습니다.
 */
export const PRIMARY_HQ_TENANT_ID = FALLBACK_HQ_TENANT_ID;
export const PRIMARY_COMPANY_GROUP_ID = FALLBACK_HQ_TENANT_ID;
export const HQ_WORKSPACE_OVERRIDE_HEADER = "x-hq-workspace-tenant";
export const HQ_WORKSPACE_OVERRIDE_COOKIE = "hq_workspace_override";

/**
 * 플랫폼 공통(기기 토큰 / VAPID / 일회성 SMS 인증코드) KV 키 목록.
 * - 이 키들은 개별 사용자 UUID 또는 휴대폰 번호 해시로 구분되는 플랫폼 인프라 키이므로 전역 공유합니다.
 * - 그 외 모든 업무·인사·회계·공지·회의록·결재·채팅 메타 키는 테넌트(또는 법인 그룹)별로 엄격히 분리됩니다.
 */
export const GLOBAL_PLATFORM_KV_KEYS = new Set<string>([
  "HQ_WEB_PUSH_VAPID_KEYS",
  "HQ_WEB_PUSH_SUBSCRIPTIONS",
  "HQ_PUSH_DEVICES",
  "HQ_PUSH_PREFERENCES",
  "HQ_CHAT_ACTIVE_VIEWERS",
  "hq_signup_phone_codes_v1",
  "hq_pw_reset_sms_codes_v1",
]);

export interface HqRequestTenantContext {
  workspaceTenantId: string;
  companyGroupId: string;
  isExternalHq: boolean;
}

interface HqTenantContextBox {
  current?: HqRequestTenantContext;
}

const hqTenantAsyncStorage = new AsyncLocalStorage<HqTenantContextBox>();

/**
 * Route Handler 진입 직후(첫 await 이전 동기 프레임)에 요청 전용 가변 박스를 생성합니다.
 * 이를 통해 requireHqCaller 내부에서 비동기(await) 조회 후 바인딩한 테넌트 컨텍스트가
 * 상위 Route Handler 의 이후 await 구간 전체로 유실 없이 100% 전파됩니다.
 */
export function initHqRequestTenantScope(): void {
  if (!hqTenantAsyncStorage.getStore()) {
    hqTenantAsyncStorage.enterWith({ current: undefined });
  }
}

export function bindHqRequestTenantContext(ctx: HqRequestTenantContext): void {
  const box = hqTenantAsyncStorage.getStore();
  if (box) {
    box.current = ctx;
  } else {
    hqTenantAsyncStorage.enterWith({ current: ctx });
  }
}

export function getActiveHqTenantContext(): HqRequestTenantContext | undefined {
  return hqTenantAsyncStorage.getStore()?.current;
}

export function getActiveHqWorkspaceTenantId(): string | undefined {
  return hqTenantAsyncStorage.getStore()?.current?.workspaceTenantId;
}

export interface RawTenantRow {
  tenant_id: string;
  name?: string | null;
  tenant_type?: string | null;
  company_group_id?: string | null;
  company_code?: string | null;
  custom_domain?: string | null;
  workspace_subtitle?: string | null;
  enabled_modules?: HqEnabledModules | null;
  phone?: string | null;
  address?: string | null;
  business_number?: string | null;
  ceo_name?: string | null;
  logo_url?: string | null;
  status?: string | null;
}

export interface NormalizedTenantInfo {
  tenantId: string;
  name: string;
  tenantType: "HQ" | "EXTERNAL_HQ" | "DIRECT" | "FRANCHISE";
  companyGroupId: string;
  companyCode: string | null;
  customDomain: string | null;
  workspaceSubtitle: string | null;
  enabledModules: HqEnabledModules | null;
  isPrimaryHq: boolean;
  isExternalHq: boolean;
  isAnyHqWorkspace: boolean;
  isDirectBranch: boolean;
  isFranchiseBranch: boolean;
}

export function isUuidLike(val?: string | null): boolean {
  if (!val) return false;
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
    String(val).trim()
  );
}

/**
 * 주어진 테넌트가 로지카 기본 본사(천종현수학연구소)인지 판별합니다.
 * tenantId가 생략되면 하위 호환을 위해 기본 본사로 간주합니다.
 */
export function isPrimaryHqTenant(tenantId?: string | null): boolean {
  const clean = String(tenantId || "").trim();
  if (!clean) return true;
  return clean.toLowerCase() === PRIMARY_HQ_TENANT_ID.toLowerCase();
}

/**
 * hq_company_settings 테이블의 setting_key를 테넌트별로 안전하게 분리합니다.
 * - 기본 본사: 기존 프로덕션 키('MAIN', 'HQ_NOTICES' 등) 100% 그대로 유지
 * - 외부 분양 기업 / 독립 그룹: 't:{tenantId}:{baseKey}' 네임스페이스로 완전 격리
 */
export function scopedHqSettingKey(
  baseKey: string,
  tenantId?: string | null
): string {
  const cleanKey = String(baseKey || "").trim();
  if (!cleanKey) return "MAIN";
  if (GLOBAL_PLATFORM_KV_KEYS.has(cleanKey)) return cleanKey;
  if (cleanKey.startsWith("t:")) return cleanKey;

  const effectiveTid =
    tenantId !== undefined ? tenantId : getActiveHqWorkspaceTenantId();
  if (isPrimaryHqTenant(effectiveTid)) return cleanKey;

  return `t:${String(effectiveTid).trim().toLowerCase()}:${cleanKey}`;
}

export function scopedHqStoragePath(
  basePath: string | undefined,
  tenantId?: string | null
): string | undefined {
  if (!basePath) return undefined;
  const effectiveTid =
    tenantId !== undefined ? tenantId : getActiveHqWorkspaceTenantId();
  if (isPrimaryHqTenant(effectiveTid)) return basePath;
  const clean = basePath.replace(/^\/+/, "");
  return `hq_tenants/${String(effectiveTid).trim().toLowerCase()}/${clean}`;
}

export function resolveEffectiveKvScope(
  baseKey: string,
  legacyStoragePath?: string,
  explicitTenantId?: string | null
): {
  effectiveKey: string;
  effectiveStoragePath: string | undefined;
  allowLegacyStorageSeed: boolean;
} {
  const cleanKey = String(baseKey || "").trim();
  if (GLOBAL_PLATFORM_KV_KEYS.has(cleanKey)) {
    return {
      effectiveKey: cleanKey,
      effectiveStoragePath: legacyStoragePath,
      allowLegacyStorageSeed: true,
    };
  }
  if (cleanKey.startsWith("t:")) {
    return {
      effectiveKey: cleanKey,
      effectiveStoragePath: undefined,
      allowLegacyStorageSeed: false,
    };
  }

  const effectiveTid =
    explicitTenantId !== undefined
      ? explicitTenantId
      : getActiveHqWorkspaceTenantId();

  if (isPrimaryHqTenant(effectiveTid)) {
    return {
      effectiveKey: cleanKey,
      effectiveStoragePath: legacyStoragePath,
      allowLegacyStorageSeed: true,
    };
  }

  return {
    effectiveKey: scopedHqSettingKey(cleanKey, effectiveTid),
    effectiveStoragePath: scopedHqStoragePath(legacyStoragePath, effectiveTid),
    allowLegacyStorageSeed: false,
  };
}

/**
 * DB 마이그레이션(hq_multitenant_and_group_isolation.sql) 실행 전·후 모두에서
 * 일관되게 테넌트 유형 및 소속 법인 그룹(company_group_id)을 계산합니다.
 */
export function normalizeTenantRow(row: RawTenantRow): NormalizedTenantInfo {
  const tid = String(row.tenant_id || "").trim();
  const name = String(row.name || "").trim() || "소속 미지정";
  const rawType = String(row.tenant_type || "")
    .trim()
    .toUpperCase();

  const isPrimary = tid.toLowerCase() === PRIMARY_HQ_TENANT_ID.toLowerCase();

  let tenantType: NormalizedTenantInfo["tenantType"];
  if (rawType === "EXTERNAL_HQ") {
    tenantType = "EXTERNAL_HQ";
  } else if (isPrimary || isHqTenantName(name)) {
    tenantType = "HQ";
  } else if (rawType === "HQ") {
    const rawGroup = String(row.company_group_id || "").trim();
    tenantType =
      !rawGroup ||
      rawGroup.toLowerCase() === PRIMARY_COMPANY_GROUP_ID.toLowerCase()
        ? "HQ"
        : "EXTERNAL_HQ";
  } else if (
    rawType === "DIRECT" ||
    tid === "1ff4299c-d72b-4d99-97b0-45fee08e3b73" ||
    /(본원|직영)/.test(name)
  ) {
    tenantType = "DIRECT";
  } else {
    tenantType = "FRANCHISE";
  }

  let companyGroupId = String(row.company_group_id || "").trim();
  if (!isUuidLike(companyGroupId)) {
    if (tenantType === "HQ" || tenantType === "DIRECT") {
      companyGroupId = PRIMARY_COMPANY_GROUP_ID;
    } else {
      companyGroupId = tid;
    }
  }

  return {
    tenantId: tid,
    name,
    tenantType,
    companyGroupId,
    companyCode: row.company_code ? String(row.company_code).trim() : null,
    customDomain: row.custom_domain
      ? String(row.custom_domain).trim().toLowerCase()
      : null,
    workspaceSubtitle: row.workspace_subtitle
      ? String(row.workspace_subtitle).trim()
      : null,
    enabledModules:
      row.enabled_modules && typeof row.enabled_modules === "object"
        ? row.enabled_modules
        : null,
    isPrimaryHq: isPrimary,
    isExternalHq: tenantType === "EXTERNAL_HQ",
    isAnyHqWorkspace: tenantType === "HQ" || tenantType === "EXTERNAL_HQ",
    isDirectBranch: tenantType === "DIRECT",
    isFranchiseBranch: tenantType === "FRANCHISE",
  };
}

let tenantColMissingUntilMs = 0;

export function markHqTenantColumnMissing(): void {
  tenantColMissingUntilMs = Date.now() + 60_000;
}

export function canFilterByHqTenantColumn(): boolean {
  return Date.now() >= tenantColMissingUntilMs;
}

export function isMissingTenantIdColumnError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err.details || "");
  if (code !== "42703" && code !== "PGRST204") return false;
  return /tenant_id/i.test(msg);
}

/**
 * SQL 마이그레이션(tenant_id 컬럼 추가) 실행 전에도 타 테넌트 데이터 유출을 100% 차단하기 위해,
 * 해당 워크스페이스 소속 구성원 ID 집합을 조회합니다.
 */
export async function loadWorkspaceMemberIds(
  supabaseAdmin: SupabaseClient,
  workspaceTenantId: string
): Promise<Set<string>> {
  const cleanTid = String(workspaceTenantId || PRIMARY_HQ_TENANT_ID).trim();
  const { data } = await supabaseAdmin
    .from("instructor")
    .select("instructor_id")
    .eq("tenant_id", cleanTid);
  const set = new Set<string>();
  (data || []).forEach((r: any) => {
    if (r?.instructor_id) set.add(String(r.instructor_id));
  });
  return set;
}

/**
 * hq_* 관계형 테이블 멀티테넌트 안전 조회 헬퍼.
 * - DB에 tenant_id 컬럼이 있으면 SQL 레벨에서 즉시 .eq("tenant_id", workspaceTenantId) 인덱스 필터링
 * - DB 마이그레이션 실행 전이면 자동으로 해당 워크스페이스 구성원 집합 기준 인메모리 격리 폴백
 */
/**
 * 기본 본사(Primary HQ)에서는 마이그레이션 이전 생성되어 tenant_id가 NULL인 기존 레코드도
 * 누락 없이 조회되도록 OR 조건을 적용하고, 외부 분양 테넌트는 정확히 일치하는 행만 격리 조회합니다.
 */
export function applyHqTenantFilter<Q = any>(query: Q, workspaceTenantId: string): Q {
  const cleanTid = String(workspaceTenantId || PRIMARY_HQ_TENANT_ID).trim();
  if (isPrimaryHqTenant(cleanTid)) {
    return (query as any).or(`tenant_id.eq.${cleanTid},tenant_id.is.null`);
  }
  return (query as any).eq("tenant_id", cleanTid);
}

export async function selectHqRowsByTenant<T = any>(
  supabaseAdmin: SupabaseClient,
  workspaceTenantId: string,
  buildQuery: (applyTenantEq: boolean) => PromiseLike<{ data: T[] | null; error: any }>,
  fallbackOwnerCols: string[] = []
): Promise<{ data: T[] | null; error: any }> {
  const cleanTid = String(workspaceTenantId || PRIMARY_HQ_TENANT_ID).trim();

  if (canFilterByHqTenantColumn()) {
    const res = await buildQuery(true);
    if (!res.error) {
      return { data: res.data || [], error: null };
    }
    if (isMissingTenantIdColumnError(res.error)) {
      markHqTenantColumnMissing();
    } else {
      return res;
    }
  }

  const fallbackRes = await buildQuery(false);
  if (fallbackRes.error || !fallbackRes.data) {
    return fallbackRes;
  }

  if (fallbackOwnerCols.length === 0) {
    return isPrimaryHqTenant(cleanTid)
      ? fallbackRes
      : { data: [], error: null };
  }

  const memberIds = await loadWorkspaceMemberIds(supabaseAdmin, cleanTid);
  const filtered = (fallbackRes.data as any[]).filter((row) =>
    fallbackOwnerCols.some((col) => {
      const val = row?.[col];
      return val && memberIds.has(String(val));
    })
  ) as T[];

  return { data: filtered, error: null };
}

/**
 * 단건 수정/삭제 전 해당 행이 현재 워크스페이스 소속인지 검증합니다.
 */
export async function belongsToHqWorkspace(
  supabaseAdmin: SupabaseClient,
  row: Record<string, any> | null | undefined,
  workspaceTenantId: string,
  fallbackOwnerCols: string[] = []
): Promise<boolean> {
  if (!row) return false;
  const cleanTid = String(workspaceTenantId || PRIMARY_HQ_TENANT_ID).trim();
  if (row.tenant_id) {
    return String(row.tenant_id).toLowerCase() === cleanTid.toLowerCase();
  }
  if (isPrimaryHqTenant(cleanTid) && !row.tenant_id) {
    return true;
  }
  if (fallbackOwnerCols.length > 0) {
    const memberIds = await loadWorkspaceMemberIds(supabaseAdmin, cleanTid);
    const matched = fallbackOwnerCols.some((col) => {
      const val = row[col];
      return val && memberIds.has(String(val));
    });
    if (matched) return true;
  }
  return isPrimaryHqTenant(cleanTid);
}

