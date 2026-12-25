// src/app/api/chat/org-directory/route.ts
import { NextRequest, NextResponse } from "next/server";
import { restrictOrgMembers } from "@/lib/academyOrgChart";
import { readAcademyOrgChartMap } from "@/lib/academyOrgChartServer";
import { readCompanySettingsServer } from "@/lib/hq/companySettingsServer";
import {
  FALLBACK_TENANT_NAMES,
  getRankLevel,
  getRankMeta,
  HQ_RANKS,
  inferRankFromPosition,
} from "@/lib/hq/constants";
import {
  buildExternalOrgChartNodes,
  DEFAULT_ORG_CHART_NODES,
} from "@/lib/hq/defaultCompanySettings";
import {
  isInactiveForMessengerOrg,
  isItStrategyMember,
  type OrgAssignmentLike,
  shouldHideAcademyItStrategyInOrg,
} from "@/lib/hq/messengerOrgFilter";
import { resolveMemberDisplayPosition } from "@/lib/hq/orgTreeHelper";
import {
  apiFail,
  extractBearerOrCookieToken,
  extractWorkspaceOverrideId,
  getSupabaseAdmin,
  isMissingHqTableError,
} from "@/lib/hq/serverAuth";
import {
  type NormalizedTenantInfo,
  normalizeTenantRow,
  PRIMARY_COMPANY_GROUP_ID,
  PRIMARY_HQ_TENANT_ID,
  type RawTenantRow,
} from "@/lib/hq/tenantScopeServer";
import type { HqMember, HqRankCode, HqWorkStatus } from "@/lib/hq/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface InstructorRow {
  instructor_id: string;
  name?: string | null;
  email?: string | null;
  position?: string | null;
  chat_position?: string | null;
  profile_image_url?: string | null;
  department?: string | null;
  tenant_id?: string | null;
  role?: string | null;
  status?: string | null;
}

interface ProfileRow {
  instructor_id: string;
  tenant_id?: string | null;
  department?: string | null;
  rank_code?: string | null;
  job_title?: string | null;
  is_dept_head?: boolean | null;
  work_status?: string | null;
  profile_extra?: Record<string, unknown> | null;
}

function extractRawExtra(prof?: ProfileRow | null): Record<string, unknown> {
  if (
    prof?.profile_extra &&
    typeof prof.profile_extra === "object" &&
    !Array.isArray(prof.profile_extra)
  ) {
    return prof.profile_extra;
  }
  return {};
}

function extractOrgAssignments(
  rawExtra: Record<string, unknown>
): OrgAssignmentLike[] {
  if (!Array.isArray(rawExtra.org_assignments)) return [];
  return rawExtra.org_assignments as OrgAssignmentLike[];
}

function checkIsDevSuperAdmin(params: {
  inst: InstructorRow;
  prof?: ProfileRow | null;
  isHqTenant: boolean;
  isExternalHq: boolean;
  devEmails: string[];
  extraEmail?: string | null;
}): boolean {
  const { inst, prof, isHqTenant, isExternalHq, devEmails, extraEmail } =
    params;

  // 외부 분양 기업 소속 계정은 플랫폼 수퍼어드민(Lv.6)이 될 수 없음
  if (isExternalHq) return false;

  if (prof?.rank_code === "SUPER_ADMIN") return true;

  const emails = [inst?.email, extraEmail]
    .filter(Boolean)
    .map((e) => String(e).trim().toLowerCase());
  if (emails.some((em) => devEmails.includes(em))) return true;

  const posCombined = `${inst?.position || ""} ${inst?.chat_position || ""} ${
    prof?.job_title || ""
  }`;
  if (/최고관리자|수퍼어드민|개발자|대장/.test(posCombined)) {
    return true;
  }

  const roleUpper = String(inst?.role || "").toUpperCase();
  const posStr = String(inst?.position || "");
  if (!isHqTenant && roleUpper === "SUPER_ADMIN" && !posStr.includes("원장")) {
    return true;
  }

  return false;
}

export async function GET(req: NextRequest) {
  try {
    const rawToken = extractBearerOrCookieToken(req);
    const token =
      rawToken && rawToken !== "undefined" && rawToken !== "null"
        ? rawToken
        : undefined;
    if (!token) return apiFail("로그인이 필요합니다.", 401);

    const supabaseAdmin = getSupabaseAdmin();
    const {
      data: { user },
      error: authErr,
    } = await supabaseAdmin.auth.getUser(token);

    if (authErr || !user) {
      return apiFail("유효하지 않은 세션입니다.", 401);
    }

    const [tenantRes, instRes, profRes] = await Promise.all([
      supabaseAdmin.from("academy_tenant").select("*"),
      supabaseAdmin
        .from("instructor")
        .select(
          "instructor_id, name, email, position, chat_position, profile_image_url, department, tenant_id, role, status"
        )
        .eq("status", "재직")
        .order("name"),
      supabaseAdmin.from("hq_member_profile").select("*"),
    ]);

    if (instRes.error) {
      return apiFail(instRes.error.message, 500);
    }

    const instRows = (instRes.data || []) as InstructorRow[];
    let callerInst = instRows.find(
      (r) => String(r.instructor_id) === String(user.id)
    );

    if (!callerInst) {
      const { data: fallbackMe } = await supabaseAdmin
        .from("instructor")
        .select(
          "instructor_id, name, email, position, chat_position, profile_image_url, department, tenant_id, role, status"
        )
        .eq("instructor_id", user.id)
        .maybeSingle();
      if (!fallbackMe) {
        return apiFail("강사/구성원 계정을 찾을 수 없습니다.", 403);
      }
      callerInst = fallbackMe as InstructorRow;
    }

    const tenantInfoMap = new Map<string, NormalizedTenantInfo>();
    ((tenantRes.data || []) as RawTenantRow[]).forEach((t) => {
      const info = normalizeTenantRow(t);
      tenantInfoMap.set(info.tenantId, info);
    });

    if (tenantInfoMap.size === 0) {
      Object.entries(FALLBACK_TENANT_NAMES).forEach(([tid, tName]) => {
        const info = normalizeTenantRow({ tenant_id: tid, name: tName });
        tenantInfoMap.set(info.tenantId, info);
      });
    }

    const profMap = new Map<string, ProfileRow>();
    if (!profRes.error && profRes.data) {
      (profRes.data as ProfileRow[]).forEach((p) => {
        profMap.set(String(p.instructor_id), p);
      });
    } else if (profRes.error && !isMissingHqTableError(profRes.error)) {
      console.warn("hq_member_profile lookup warning:", profRes.error.message);
    }

    const devEmails = (process.env.HQ_DEV_SUPER_ADMIN_EMAILS || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);

    const callerTid = callerInst.tenant_id ? String(callerInst.tenant_id) : "";
    const callerTenantInfo = callerTid ? tenantInfoMap.get(callerTid) : undefined;
    const callerProf = profMap.get(String(user.id));

    const callerIsPlatformSuper = checkIsDevSuperAdmin({
      inst: callerInst,
      prof: callerProf,
      isHqTenant: Boolean(callerTenantInfo?.isAnyHqWorkspace),
      isExternalHq: Boolean(callerTenantInfo?.isExternalHq),
      devEmails,
      extraEmail: user.email,
    });

    // 접속자의 법인 그룹(company_group_id) 결정
    // - 로지카 본사 + 직영 본원 + 직영 분원 -> 동일 company_group_id (한 조직도·채팅방 초대 허용)
    // - 가맹점(FRANCHISE) 및 외부 분양 기업(EXTERNAL_HQ) -> 각자 독립 company_group_id (타사 노출 원천 차단)
    let activeGroupId =
      callerTenantInfo?.companyGroupId || PRIMARY_COMPANY_GROUP_ID;

    const requestedOverrideTid = extractWorkspaceOverrideId(req);
    if (
      callerIsPlatformSuper &&
      requestedOverrideTid &&
      tenantInfoMap.has(requestedOverrideTid)
    ) {
      activeGroupId =
        tenantInfoMap.get(requestedOverrideTid)!.companyGroupId;
    }

    const groupTenants = Array.from(tenantInfoMap.values()).filter(
      (t) => t.companyGroupId.toLowerCase() === activeGroupId.toLowerCase()
    );
    const allowedTenantIds = new Set(groupTenants.map((t) => t.tenantId));
    const groupHqTenant =
      groupTenants.find((t) => t.isAnyHqWorkspace) || null;
    const groupHqTenantId = groupHqTenant?.tenantId || PRIMARY_HQ_TENANT_ID;

    const tenants = groupTenants.map((t) => ({
      tenant_id: t.tenantId,
      name: t.name,
      tenant_type: t.tenantType,
      company_group_id: t.companyGroupId,
      is_hq: t.isAnyHqWorkspace,
      is_direct_branch: t.isDirectBranch,
    }));

    const [companySettingsRes, savedBranchCharts] = await Promise.all([
      groupHqTenant
        ? readCompanySettingsServer(supabaseAdmin, {
            tenantId: groupHqTenant.tenantId,
            isExternalHq: groupHqTenant.isExternalHq,
          }).catch(() => null)
        : null,
      // /super-admin 에서 만든 본원·분원 조직도 (조회 실패 시 기존 부서명 목록으로 표시)
      readAcademyOrgChartMap(
        supabaseAdmin,
        groupTenants.filter((t) => !t.isAnyHqWorkspace).map((t) => t.tenantId)
      ).catch((e: unknown) => {
        console.warn("Branch org-chart lookup warning:", e);
        return {};
      }),
    ]);

    const callerExtra = extractRawExtra(callerProf);
    const callerIsItStrategy = isItStrategyMember({
      instDept: callerInst?.department,
      hqDept: callerProf?.department,
      orgAssignments: extractOrgAssignments(callerExtra),
    });

    const instructors: Array<Record<string, unknown>> = [];
    const hqMembers: Array<Record<string, unknown>> = [];

    for (const inst of instRows) {
      const id = String(inst.instructor_id);
      const tid = inst.tenant_id ? String(inst.tenant_id) : "";

      // 타 법인 그룹(가맹점 / 외부 분양 회사) 소속 구성원은 조직도에서 100% 제외
      if (!tid || !allowedTenantIds.has(tid)) {
        continue;
      }

      const tInfo = tenantInfoMap.get(tid)!;
      const tName =
        tInfo.isAnyHqWorkspace && companySettingsRes?.settings?.company_name
          ? companySettingsRes.settings.company_name
          : tInfo.name;
      const isHqTenant = tInfo.isAnyHqWorkspace;
      const prof = profMap.get(id);
      const rawExtra = extractRawExtra(prof);
      const orgAssignments = extractOrgAssignments(rawExtra);

      const isTargetItStrategy = isItStrategyMember({
        instDept: inst.department,
        hqDept: isHqTenant ? prof?.department : null,
        orgAssignments: isHqTenant ? orgAssignments : null,
      });

      const isExplicitGhost = isHqTenant
        ? Boolean(prof && rawExtra.is_ghost === true)
        : !isTargetItStrategy && Boolean(prof && rawExtra.is_ghost === true);

      if (
        isInactiveForMessengerOrg({
          instStatus: inst.status,
          workStatus:
            callerIsPlatformSuper && prof?.work_status === "휴직"
              ? "재직"
              : prof?.work_status,
          isExplicitGhost: callerIsPlatformSuper ? false : isExplicitGhost,
        })
      ) {
        continue;
      }

      if (
        shouldHideAcademyItStrategyInOrg({
          isHqTenant,
          isTargetItStrategy,
          viewerIsItStrategy: callerIsPlatformSuper || callerIsItStrategy,
        })
      ) {
        continue;
      }

      const isDevSuperAdmin = checkIsDevSuperAdmin({
        inst,
        prof,
        isHqTenant,
        isExternalHq: tInfo.isExternalHq,
        devEmails,
        extraEmail: id === user.id ? user.email : null,
      });

      const workStatus: HqWorkStatus =
        (prof?.work_status as HqWorkStatus) || "재직";

      const sanitizedItem = {
        instructor_id: id,
        name: inst.name || "구성원",
        role: inst.role || "",
        position: inst.position || "",
        chat_position: inst.chat_position || "",
        profile_image_url: inst.profile_image_url || null,
        department: inst.department || "",
        tenant_id: tid || null,
        company_group_id: tInfo.companyGroupId,
        academy_tenant: { name: tName, tenant_type: tInfo.tenantType },
        is_hq_tenant: isHqTenant,
        is_explicit_ghost: isExplicitGhost,
        is_dev_super_admin: isDevSuperAdmin,
        is_it_strategy: isTargetItStrategy,
        work_status: workStatus,
      };

      instructors.push(sanitizedItem);

      if (isHqTenant && (!isExplicitGhost || callerIsPlatformSuper)) {
        const inf = inferRankFromPosition(
          inst.chat_position ?? undefined,
          inst.position ?? undefined
        );
        const rawRank: HqRankCode =
          prof?.rank_code && prof.rank_code in HQ_RANKS
            ? (prof.rank_code as HqRankCode)
            : inf.rankCode;
        const rankCode: HqRankCode =
          tInfo.isExternalHq && rawRank === "SUPER_ADMIN" ? "CEO" : rawRank;
        const rankMeta = getRankMeta(rankCode);
        const department =
          (prof?.department || inst.department || "미지정").trim() || "미지정";
        const isDeptHead = Boolean(prof?.is_dept_head ?? inf.isDeptHead);

        const publicExtra: HqMember["profile_extra"] = {
          is_ghost: isExplicitGhost,
          hr_position:
            typeof rawExtra.hr_position === "string"
              ? rawExtra.hr_position
              : "",
          org_assignments: Array.isArray(rawExtra.org_assignments)
            ? (rawExtra.org_assignments as NonNullable<
                HqMember["profile_extra"]
              >["org_assignments"])
            : [],
        };

        hqMembers.push({
          instructor_id: id,
          name: inst.name || "구성원",
          profile_image_url: inst.profile_image_url || null,
          tenant_id: tid,
          tenant_name: tName,
          is_hq_tenant: true,
          is_ghost: isExplicitGhost,
          department,
          rank_code: rankCode,
          rank_level: getRankLevel(rankCode),
          rank_label: rankMeta.shortLabel,
          job_title: resolveMemberDisplayPosition({
            department,
            rank_code: rankCode,
            job_title: prof?.job_title || inf.jobTitle,
            is_dept_head: isDeptHead,
            profile_extra: publicExtra,
          }),
          is_dept_head: isDeptHead,
          work_status: workStatus,
          profile_extra: publicExtra,
        });
      }
    }

    const savedOrgNodes =
      companySettingsRes?.settings?.extra_settings?.org_chart_nodes;
    const defaultNodes = groupHqTenant?.isExternalHq
      ? buildExternalOrgChartNodes(
          companySettingsRes?.settings?.company_name || groupHqTenant.name
        )
      : DEFAULT_ORG_CHART_NODES;
    const orgNodes =
      Array.isArray(savedOrgNodes) && savedOrgNodes.length > 0
        ? savedOrgNodes
        : defaultNodes;

    const listedIds = new Set(instructors.map((i) => String(i.instructor_id)));
    const branchOrgCharts = Object.fromEntries(
      Object.entries(savedBranchCharts).map(([tid, nodes]) => [
        tid,
        restrictOrgMembers(nodes, listedIds),
      ])
    );

    return NextResponse.json({
      success: true,
      data: {
        branchOrgCharts,
        companyGroupId: activeGroupId,
        hqTenantId: groupHqTenantId,
        hqCompanyName:
          companySettingsRes?.settings?.company_name ||
          groupHqTenant?.name ||
          null,
        tenants,
        instructors,
        hqMembers,
        orgNodes,
        callerIsItStrategy,
        callerIsPlatformSuper,
      },
    });
  } catch (e: unknown) {
    console.error("Chat org-directory GET error:", e);
    const message = e instanceof Error ? e.message : String(e);
    return apiFail(message, 500);
  }
}
