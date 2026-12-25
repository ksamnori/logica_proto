// src/lib/academyOrgChartServer.ts
import type { SupabaseClient } from "@supabase/supabase-js";
import type {
  AcademyOrgChart,
  AcademyOrgChartMap,
  AcademyOrgNode,
} from "@/lib/academyOrgChart";
import { mutateHqKvPayload } from "@/lib/hq/hqKvStoreServer";

const KEY_PREFIX = "ACADEMY_ORG_CHART:";

export class OrgChartConflictError extends Error {}

const settingKeyOf = (tenantId: string) =>
  `${KEY_PREFIX}${tenantId.trim().toLowerCase()}`;

function toChart(payload: unknown): AcademyOrgChart {
  const p = (payload && typeof payload === "object" ? payload : {}) as Partial<
    AcademyOrgChart
  >;
  return {
    nodes: Array.isArray(p.nodes) ? p.nodes : [],
    updated_at: p.updated_at || null,
    updated_by: p.updated_by || null,
  };
}

/** 여러 지점의 조직도를 한 번에 조회합니다. 조회 실패 시 빈 조직도로 오인하지 않도록 예외를 던집니다. */
export async function readAcademyOrgCharts(
  supabaseAdmin: SupabaseClient,
  tenantIds: string[]
): Promise<Map<string, AcademyOrgChart>> {
  const result = new Map<string, AcademyOrgChart>();
  if (tenantIds.length === 0) return result;

  const { data, error } = await supabaseAdmin
    .from("hq_company_settings")
    .select("setting_key, extra_settings")
    .in("setting_key", tenantIds.map(settingKeyOf));
  if (error) throw new Error(`조직도 조회 실패: ${error.message}`);

  const byKey = new Map(
    (data || []).map((row) => [
      String(row.setting_key),
      (row.extra_settings as { payload?: unknown } | null)?.payload,
    ])
  );
  tenantIds.forEach((tid) => {
    result.set(tid, toChart(byKey.get(settingKeyOf(tid))));
  });
  return result;
}

/** 메신저용: 부서가 하나라도 등록된 지점만 반환합니다. */
export async function readAcademyOrgChartMap(
  supabaseAdmin: SupabaseClient,
  tenantIds: string[]
): Promise<AcademyOrgChartMap> {
  const charts = await readAcademyOrgCharts(supabaseAdmin, tenantIds);
  const map: AcademyOrgChartMap = {};
  charts.forEach((chart, tid) => {
    if (chart.nodes.length > 0) map[tid] = chart.nodes;
  });
  return map;
}

/** 편집 시작 이후 다른 사람이 저장했다면 OrgChartConflictError를 던지고 저장하지 않습니다. */
export async function saveAcademyOrgChart(
  supabaseAdmin: SupabaseClient,
  params: {
    tenantId: string;
    baseUpdatedAt: string | null;
    updatedBy: string;
    buildNodes: (prevNodes: AcademyOrgNode[]) => AcademyOrgNode[];
  }
): Promise<AcademyOrgChart> {
  return mutateHqKvPayload<AcademyOrgChart, AcademyOrgChart>(
    supabaseAdmin,
    settingKeyOf(params.tenantId),
    (current) => {
      const prev = toChart(current);
      if (prev.updated_at !== params.baseUpdatedAt) {
        throw new OrgChartConflictError(
          "다른 관리자가 먼저 조직도를 수정했습니다. 다시 불러온 뒤 수정해 주세요."
        );
      }
      const next: AcademyOrgChart = {
        nodes: params.buildNodes(prev.nodes),
        updated_at: new Date().toISOString(),
        updated_by: params.updatedBy,
      };
      return { nextPayload: next, result: next };
    },
    // 지점 ID가 키에 이미 포함되어 있으므로 워크스페이스 네임스페이스를 추가하지 않음
    { tenantId: null }
  );
}
