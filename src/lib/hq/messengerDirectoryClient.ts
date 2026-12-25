// src/lib/hq/messengerDirectoryClient.ts
import type { AcademyOrgChartMap } from "@/lib/academyOrgChart";
import { getHqWorkspaceOverride } from "@/lib/hq/clientApi";
import { FALLBACK_TENANT_NAMES } from "@/lib/hq/constants";
import {
  isHqTenantName,
  isInactiveForMessengerOrg,
  isItStrategyMember,
  shouldHideAcademyItStrategyInOrg,
} from "@/lib/hq/messengerOrgFilter";
import type { HqMember } from "@/lib/hq/types";
import { supabase } from "@/lib/supabase";

export interface DirectoryInstructorRow {
  instructor_id: string;
  name: string;
  position?: string;
  chat_position?: string;
  profile_image_url?: string | null;
  department?: string;
  tenant_id?: string | null;
  company_group_id?: string | null;
  role?: string;
  status?: string;
  work_status?: string;
  is_hq_tenant?: boolean;
  is_explicit_ghost?: boolean;
  is_ghost?: boolean;
  is_dev_super_admin?: boolean;
  is_it_strategy?: boolean;
  academy_tenant?: { name: string; tenant_type?: string };
}

export interface MessengerDirectoryResult {
  instructors: DirectoryInstructorRow[];
  callerIsItStrategy: boolean;
  branchOrgCharts?: AcademyOrgChartMap;
  companyGroupId?: string;
  hqCompanyName?: string | null;
}

/**
 * 본부 메신저(PC 드로어 · PC 전체화면 · 모바일)에서 공통으로 사용하는 조직도 조회 클라이언트.
 * - 서버 /api/chat/org-directory를 우선 호출하여 법인 그룹(company_group_id) 격리 및
 *   유령·휴직·퇴직 필터를 일괄 적용합니다.
 */
export async function fetchHqMessengerDirectory(params: {
  myInstId: string;
  myMember?: HqMember | null;
}): Promise<MessengerDirectoryResult> {
  const { myInstId, myMember } = params;

  try {
    const {
      data: { session },
    } = await supabase.auth.getSession();

    const headers: Record<string, string> = {};
    if (session?.access_token) {
      headers.Authorization = `Bearer ${session.access_token}`;
    }
    const { tenantId: overrideTid } = getHqWorkspaceOverride();
    if (overrideTid) {
      headers["x-hq-workspace-tenant"] = overrideTid;
    }

    const res = await fetch("/api/chat/org-directory", {
      cache: "no-store",
      headers: Object.keys(headers).length > 0 ? headers : undefined,
    });

    if (res.ok) {
      const json = (await res.json()) as {
        success?: boolean;
        data?: {
          instructors?: DirectoryInstructorRow[];
          callerIsItStrategy?: boolean;
          branchOrgCharts?: AcademyOrgChartMap;
          companyGroupId?: string;
          hqCompanyName?: string | null;
        };
      };
      if (json?.success && json.data) {
        const callerIsIt =
          typeof json.data.callerIsItStrategy === "boolean"
            ? json.data.callerIsItStrategy
            : isItStrategyMember({
                hqDept: myMember?.department,
                orgAssignments: myMember?.profile_extra?.org_assignments,
              });
        return {
          instructors: json.data.instructors || [],
          callerIsItStrategy: callerIsIt,
          branchOrgCharts: json.data.branchOrgCharts,
          companyGroupId: json.data.companyGroupId,
          hqCompanyName: json.data.hqCompanyName,
        };
      }
    }
  } catch {
    // 폴백으로 진행
  }

  const safeTenantMap: Record<string, string> = {
    ...FALLBACK_TENANT_NAMES,
  };
  const tenantGroupMap: Record<string, string> = {};
  try {
    const { data: tenantData } = await supabase
      .from("academy_tenant")
      .select("tenant_id, name, tenant_type, company_group_id");
    if (tenantData) {
      (
        tenantData as Array<{
          tenant_id: string;
          name: string;
          tenant_type?: string;
          company_group_id?: string;
        }>
      ).forEach((t) => {
        const tid = String(t.tenant_id);
        safeTenantMap[tid] = t.name;
        tenantGroupMap[tid] =
          t.company_group_id ||
          (t.tenant_type === "HQ" || t.tenant_type === "DIRECT"
            ? "d59395b0-8c9c-4dd3-9e25-ff569da98abc"
            : tid);
      });
    }
  } catch {
    // ignore
  }

  const { data: instData } = await supabase
    .from("instructor")
    .select("*")
    .eq("status", "재직")
    .order("name");

  const rawRows = (instData || []) as DirectoryInstructorRow[];
  const meRow = rawRows.find(
    (r) => String(r.instructor_id) === String(myInstId)
  );
  const myTid = meRow?.tenant_id ? String(meRow.tenant_id) : "";
  const myGroupId =
    (myTid && tenantGroupMap[myTid]) || "d59395b0-8c9c-4dd3-9e25-ff569da98abc";

  const callerIsItStrategy = isItStrategyMember({
    instDept: meRow?.department,
    hqDept: myMember?.department,
    orgAssignments: myMember?.profile_extra?.org_assignments,
  });

  const filtered: DirectoryInstructorRow[] = [];
  rawRows.forEach((inst) => {
    const tid = inst.tenant_id ? String(inst.tenant_id) : "";
    const instGroupId = (tid && tenantGroupMap[tid]) || tid;
    if (instGroupId && instGroupId !== myGroupId) return;

    const tName = (tid && safeTenantMap[tid]) || "소속 미지정";
    const isHqT = isHqTenantName(tName);
    const targetIsIt = isItStrategyMember({ instDept: inst.department });

    if (
      isInactiveForMessengerOrg({
        instStatus: inst.status,
        workStatus: inst.work_status,
        isGhost: inst.is_ghost,
        isExplicitGhost: inst.is_explicit_ghost,
      })
    ) {
      return;
    }

    if (
      shouldHideAcademyItStrategyInOrg({
        isHqTenant: isHqT,
        isTargetItStrategy: targetIsIt,
        viewerIsItStrategy: callerIsItStrategy,
      })
    ) {
      return;
    }

    filtered.push({
      ...inst,
      academy_tenant: { name: tName },
      is_hq_tenant: isHqT,
      is_it_strategy: targetIsIt,
    });
  });

  return {
    instructors: filtered,
    callerIsItStrategy,
    companyGroupId: myGroupId,
  };
}
