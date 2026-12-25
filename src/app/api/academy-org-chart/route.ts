// src/app/api/academy-org-chart/route.ts
// /super-admin 조직도 관리 API
// - 원장: 본인 소속 지점만 / 최고관리자: 모든 본원·분원
// - 본사(HQ) 조직도는 /hq/org-chart 에서 별도로 관리합니다.
import type { SupabaseClient } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";
import {
  type AcademyOrgStaff,
  mergeUnseenMembers,
  parseAcademyOrgNodes,
  restrictOrgMembers,
} from "@/lib/academyOrgChart";
import {
  OrgChartConflictError,
  readAcademyOrgCharts,
  saveAcademyOrgChart,
} from "@/lib/academyOrgChartServer";
import {
  isInactiveForMessengerOrg,
  isItStrategyMember,
} from "@/lib/hq/messengerOrgFilter";
import {
  apiFail,
  extractBearerOrCookieToken,
  getSupabaseAdmin,
  isMissingHqTableError,
} from "@/lib/hq/serverAuth";
import {
  type NormalizedTenantInfo,
  normalizeTenantRow,
  type RawTenantRow,
} from "@/lib/hq/tenantScopeServer";
import { isBlockedStaffStatus } from "@/lib/staffSessionServer";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface OrgChartCaller {
  name: string;
  isSuper: boolean;
  /** 이 사용자가 조직도를 관리할 수 있는 지점 */
  tenants: NormalizedTenantInfo[];
}

const isSuperAccount = (role: unknown, position: unknown) => {
  const pos = String(position || "");
  return (
    String(role || "").trim().toUpperCase() === "SUPER_ADMIN" ||
    pos.includes("최고관리자") ||
    pos.includes("대장")
  );
};

async function resolveCaller(
  req: NextRequest,
  supabaseAdmin: SupabaseClient
): Promise<OrgChartCaller | NextResponse> {
  const token = extractBearerOrCookieToken(req);
  if (!token || token === "undefined" || token === "null") {
    return apiFail("로그인이 필요합니다.", 401);
  }
  const { data: auth, error: authErr } =
    await supabaseAdmin.auth.getUser(token);
  if (authErr || !auth.user) return apiFail("유효하지 않은 세션입니다.", 401);

  const [instRes, tenantRes] = await Promise.all([
    supabaseAdmin
      .from("instructor")
      .select("*")
      .eq("instructor_id", auth.user.id)
      .maybeSingle(),
    supabaseAdmin.from("academy_tenant").select("*"),
  ]);
  if (instRes.error) return apiFail(instRes.error.message, 500);
  if (tenantRes.error) return apiFail(tenantRes.error.message, 500);

  const me = instRes.data;
  if (!me || isBlockedStaffStatus(me.status, me.deleted_at)) {
    return apiFail("접근 권한이 없습니다.", 403);
  }

  const role = String(me.role || "").trim().toUpperCase();
  const position = String(me.position || "");
  const isSuper = isSuperAccount(role, position);
  const isPrincipal =
    role === "ADMIN" ||
    role === "PRINCIPAL" ||
    (position.includes("원장") && !position.includes("부원장"));
  if (!isSuper && !isPrincipal) {
    return apiFail("원장 또는 최고관리자만 조직도를 관리할 수 있습니다.", 403);
  }

  const rows = (tenantRes.data || []) as RawTenantRow[];
  const myTenantId = String(me.tenant_id || "");
  const myRow = rows.find((t) => String(t.tenant_id) === myTenantId);
  const myTenant = myRow ? normalizeTenantRow(myRow) : null;

  const academies = rows
    .map((row) => ({ row, info: normalizeTenantRow(row) }))
    .filter(({ info }) => !info.isAnyHqWorkspace);

  let tenants: NormalizedTenantInfo[];
  if (!isSuper) {
    tenants = academies
      .filter(({ info }) => info.tenantId === myTenantId)
      .map(({ info }) => info);
  } else {
    // 외부 분양 기업의 최고관리자는 자기 법인 그룹의 지점만 관리 가능
    const scoped = myTenant?.isExternalHq
      ? academies.filter(
          ({ info }) => info.companyGroupId === myTenant.companyGroupId
        )
      : academies;
    const active = scoped.filter(
      ({ row }) => !row.status || row.status === "ACTIVE"
    );
    tenants = active
      .map(({ info }) => info)
      .sort(
        (a, b) =>
          Number(b.isDirectBranch) - Number(a.isDirectBranch) ||
          a.name.localeCompare(b.name, "ko")
      );
  }

  return { name: String(me.name || "관리자"), isSuper, tenants };
}

/**
 * 지점 구성원 조회
 * - staff: 편집 화면에 보여 줄 재직 구성원
 * - unseenIds: 소속은 유효하지만 편집자에게 보이지 않는 구성원(휴직, 비노출 계정)
 */
async function loadTenantStaff(
  supabaseAdmin: SupabaseClient,
  tenantId: string,
  callerIsSuper: boolean
): Promise<{ staff: AcademyOrgStaff[]; unseenIds: Set<string> }> {
  const { data, error } = await supabaseAdmin
    .from("instructor")
    .select("*")
    .eq("tenant_id", tenantId)
    .order("name");
  if (error) throw new Error(`구성원 조회 실패: ${error.message}`);

  const rows = (data || []).filter(
    (r) => !isBlockedStaffStatus(r.status, r.deleted_at)
  );

  const profiles = new Map<
    string,
    { work_status?: string | null; profile_extra?: { is_ghost?: boolean } | null }
  >();
  if (rows.length > 0) {
    const profRes = await supabaseAdmin
      .from("hq_member_profile")
      .select("instructor_id, work_status, profile_extra")
      .in(
        "instructor_id",
        rows.map((r) => r.instructor_id)
      );
    if (profRes.error && !isMissingHqTableError(profRes.error)) {
      throw new Error(`구성원 조회 실패: ${profRes.error.message}`);
    }
    (profRes.data || []).forEach((p) =>
      profiles.set(String(p.instructor_id), p)
    );
  }

  const staff: AcademyOrgStaff[] = [];
  const unseenIds = new Set<string>();
  rows.forEach((r) => {
    const id = String(r.instructor_id);
    const prof = profiles.get(id);
    const hidden =
      isItStrategyMember({ instDept: r.department }) ||
      prof?.profile_extra?.is_ghost === true ||
      isSuperAccount(r.role, r.position);
    const inactive = isInactiveForMessengerOrg({
      instStatus: r.status,
      workStatus: prof?.work_status,
    });
    if (inactive || (hidden && !callerIsSuper)) {
      unseenIds.add(id);
      return;
    }
    staff.push({
      instructor_id: id,
      name: r.name || "구성원",
      position: r.chat_position || r.position || "",
      profile_image_url: r.profile_image_url || null,
      hidden_in_messenger: hidden,
    });
  });
  return { staff, unseenIds };
}

export async function GET(req: NextRequest) {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const caller = await resolveCaller(req, supabaseAdmin);
    if (caller instanceof NextResponse) return caller;

    const tenants = caller.tenants.map((t) => ({
      tenant_id: t.tenantId,
      name: t.name,
    }));
    const requested = req.nextUrl.searchParams.get("tenant_id");
    const tenantId = requested || tenants[0]?.tenant_id;
    if (!tenantId) {
      return NextResponse.json({
        success: true,
        data: { tenants, tenantId: null, chart: null, staff: [] },
      });
    }
    if (!tenants.some((t) => t.tenant_id === tenantId)) {
      return apiFail("해당 지점의 조직도를 관리할 권한이 없습니다.", 403);
    }

    const [charts, { staff }] = await Promise.all([
      readAcademyOrgCharts(supabaseAdmin, [tenantId]),
      loadTenantStaff(supabaseAdmin, tenantId, caller.isSuper),
    ]);
    const chart = charts.get(tenantId)!;
    const staffIds = new Set(staff.map((s) => s.instructor_id));

    return NextResponse.json({
      success: true,
      data: {
        tenants,
        tenantId,
        chart: { ...chart, nodes: restrictOrgMembers(chart.nodes, staffIds) },
        staff,
      },
    });
  } catch (e: unknown) {
    console.error("Academy org-chart GET error:", e);
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const caller = await resolveCaller(req, supabaseAdmin);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json().catch(() => null);
    const tenantId = String(body?.tenant_id || "");
    if (!caller.tenants.some((t) => t.tenantId === tenantId)) {
      return apiFail("해당 지점의 조직도를 관리할 권한이 없습니다.", 403);
    }

    const { staff, unseenIds } = await loadTenantStaff(
      supabaseAdmin,
      tenantId,
      caller.isSuper
    );
    const staffIds = new Set(staff.map((s) => s.instructor_id));

    let nodes;
    try {
      nodes = parseAcademyOrgNodes(body?.nodes, staffIds);
    } catch (e: unknown) {
      return apiFail(e instanceof Error ? e.message : String(e), 400);
    }

    const saved = await saveAcademyOrgChart(supabaseAdmin, {
      tenantId,
      baseUpdatedAt:
        typeof body?.base_updated_at === "string" ? body.base_updated_at : null,
      updatedBy: caller.name,
      buildNodes: (prev) => mergeUnseenMembers(nodes, prev, unseenIds),
    });

    return NextResponse.json({
      success: true,
      data: {
        chart: { ...saved, nodes: restrictOrgMembers(saved.nodes, staffIds) },
      },
    });
  } catch (e: unknown) {
    if (e instanceof OrgChartConflictError) return apiFail(e.message, 409);
    console.error("Academy org-chart POST error:", e);
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}
