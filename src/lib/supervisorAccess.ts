// src/lib/supervisorAccess.ts
import type { SupabaseClient } from "@supabase/supabase-js";

const ALWAYS_ALLOWED_ROLES = new Set([
  "SUPER_ADMIN",
  "ADMIN",
  "PRINCIPAL",
  "VICE_ADMIN",
]);

const CONFIGURABLE_ROLES = new Set([
  "MANAGER",
  "TEACHER",
  "PART_TEACHER",
  "TA",
  "GUEST",
]);

/**
 * 최고관리자·원장·부원장은 기본 프리패스,
 * 실장(MANAGER)·전임강사(TEACHER)·파트강사(PART_TEACHER)·조교(TA)·게스트(GUEST)는
 * 지점 권한 관리(tenant_role_permissions)의 '/supervisor' 설정을 따릅니다.
 */
export function isSupervisorAlwaysAllowed(
  role?: string | null,
  position?: string | null
): boolean {
  const upperRole = String(role || "").trim().toUpperCase();
  const pos = String(position || "").trim();

  if (ALWAYS_ALLOWED_ROLES.has(upperRole)) {
    return true;
  }

  if (CONFIGURABLE_ROLES.has(upperRole)) {
    return false;
  }

  return (
    pos.includes("최고관리자") ||
    pos.includes("대장") ||
    pos.includes("원장")
  );
}

/**
 * /supervisor (클리닉 관제탑) 접근 권한 판정
 */
export async function checkSupervisorAccess(
  supabase: SupabaseClient,
  params: {
    role?: string | null;
    position?: string | null;
    tenantId?: string | null;
  }
): Promise<boolean> {
  const upperRole = String(params.role || "").trim().toUpperCase();
  const pos = String(params.position || "").trim();

  if (isSupervisorAlwaysAllowed(upperRole, pos)) {
    return true;
  }

  const tenantId = String(params.tenantId || "").trim();
  if (!tenantId || !upperRole) {
    return false;
  }

  try {
    const { data, error } = await supabase
      .from("tenant_role_permissions")
      .select("allowed_menus")
      .eq("tenant_id", tenantId)
      .eq("role_name", upperRole)
      .maybeSingle();

    if (error) {
      return upperRole === "MANAGER" || pos.includes("실장");
    }

    if (data && Array.isArray(data.allowed_menus)) {
      return data.allowed_menus.includes("/supervisor");
    }

    // 해당 지점에 직급 권한 행이 아직 저장된 적 없을 때만 기존 실장 기본 허용
    return upperRole === "MANAGER" || pos.includes("실장");
  } catch {
    return upperRole === "MANAGER" || pos.includes("실장");
  }
}
