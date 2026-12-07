// src/lib/hq/messengerOrgFilter.ts
import { normalizeOrgNodes } from "./orgTreeHelper";
import type { HqOrgChartNode } from "./types";

export interface OrgAssignmentLike {
  org_name?: string | null;
}

/**
 * 조직도 노드 목록에서 숨김 처리된 부서(본인이 is_hidden이거나 상위 부서가 is_hidden인 하위 부서 포함)를
 * 재귀적으로 판별하여 노출 가능한 노드 목록과 숨김 부서명 집합을 반환합니다.
 */
export function resolveHiddenOrgNodeInfo(
  orgNodes?: HqOrgChartNode[] | null
): {
  visibleNodes: HqOrgChartNode[];
  hiddenNodeIds: Set<string>;
  hiddenOrgNames: Set<string>;
} {
  const normalized = normalizeOrgNodes(orgNodes);
  const byId = new Map(normalized.map((n) => [n.id, n]));
  const hiddenNodeIds = new Set<string>();
  const hiddenOrgNames = new Set<string>(["퇴직"]);

  const checkHidden = (node: HqOrgChartNode): boolean => {
    const visited = new Set<string>();
    let cur: HqOrgChartNode | undefined = node;
    while (cur && !visited.has(cur.id)) {
      visited.add(cur.id);
      if (cur.id === "org-root-company" && cur !== node) {
        break;
      }
      if (Boolean(cur.is_hidden) || cur.name.trim() === "퇴직") {
        return true;
      }
      cur = cur.parent_id ? byId.get(cur.parent_id) : undefined;
    }
    return false;
  };

  const visibleNodes: HqOrgChartNode[] = [];
  for (const node of normalized) {
    if (checkHidden(node)) {
      hiddenNodeIds.add(node.id);
      const cleanName = node.name.trim();
      if (cleanName) hiddenOrgNames.add(cleanName);
    } else {
      visibleNodes.push(node);
    }
  }

  // 동일 명칭으로 노출 중인 부서가 따로 있다면 숨김 명칭 집합에서 제외
  for (const vn of visibleNodes) {
    hiddenOrgNames.delete(vn.name.trim());
  }

  return { visibleNodes, hiddenNodeIds, hiddenOrgNames };
}

/**
 * 부서명이 숨김 부서에 해당하면 빈 문자열(또는 대체 문자열)로 마스킹합니다.
 */
export function sanitizeVisibleDeptName(
  dept?: string | null,
  hiddenOrgNames?: Set<string>,
  fallback = ""
): string {
  const clean = String(dept || "").trim();
  if (!clean || clean === "미지정" || clean === "퇴직") return fallback;
  if (hiddenOrgNames && hiddenOrgNames.has(clean)) return fallback;
  return clean;
}

/**
 * 재직 구성원의 노출 가능한 소속 부서명을 반환합니다.
 * - 기본 부서가 숨김 부서가 아니면 해당 부서명을 반환합니다.
 * - 기본 부서가 숨김 부서(또는 공란)이더라도 노출 부서 겸직 배정이 있다면 해당 노출 부서명을 반환합니다.
 * - 숨김 부서에만 속한 구성원(예: 테스트용 숨김 부서 계정)이면 null을 반환하여 인원·부서 집계에서 제외합니다.
 */
export function resolveVisibleMemberDepartment(
  member: {
    department?: string | null;
    profile_extra?: {
      org_assignments?: OrgAssignmentLike[] | null;
    } | null;
  },
  hiddenOrgNames?: Set<string>
): string | null {
  const hidden = hiddenOrgNames || new Set<string>();
  const primary = String(member.department || "").trim();
  const assignments = (member.profile_extra?.org_assignments || [])
    .map((a) => String(a?.org_name || "").trim())
    .filter((name) => Boolean(name) && name !== "퇴직");

  if (primary && primary !== "퇴직" && !hidden.has(primary)) {
    return primary;
  }

  const visibleAssignment = assignments.find((name) => !hidden.has(name));
  if (visibleAssignment) {
    return visibleAssignment;
  }

  if (
    (primary && (primary === "퇴직" || hidden.has(primary))) ||
    (assignments.length > 0 && assignments.every((name) => hidden.has(name)))
  ) {
    return null;
  }

  return "미지정";
}

/**
 * 테넌트명이 본사(본부/천종현수학연구소)인지 판별합니다.
 */
export function isHqTenantName(name?: string | null): boolean {
  if (!name) return false;
  const trimmed = String(name).trim();
  if (!trimmed) return false;
  return (
    trimmed === "본사" ||
    trimmed.includes("천종현") ||
    trimmed.includes("본부")
  );
}

/**
 * 부서명이 IT전략팀(대소문자·공백 무관: 'IT전략팀', 'it전략팀', 'IT 전략팀', 'IT전략' 등)인지 판별합니다.
 */
export function isItStrategyDept(dept?: string | null): boolean {
  if (!dept) return false;
  const normalized = String(dept).replace(/\s+/g, "").toLowerCase();
  return normalized.includes("it전략");
}

/**
 * 강사/본부 프로필·겸직 조직 정보를 종합하여 IT전략팀 소속 구성원인지 판별합니다.
 */
export function isItStrategyMember(params: {
  instDept?: string | null;
  hqDept?: string | null;
  orgAssignments?: OrgAssignmentLike[] | null;
}): boolean {
  if (isItStrategyDept(params.instDept)) return true;
  if (isItStrategyDept(params.hqDept)) return true;
  if (Array.isArray(params.orgAssignments)) {
    for (const asg of params.orgAssignments) {
      if (isItStrategyDept(asg?.org_name)) return true;
    }
  }
  return false;
}

/**
 * 메신저 조직도에서 비활성(유령 계정, 휴직, 퇴직/퇴사) 구성원인지 판별합니다.
 */
export function isInactiveForMessengerOrg(params: {
  instStatus?: string | null;
  workStatus?: string | null;
  isGhost?: boolean | null;
  isExplicitGhost?: boolean | null;
}): boolean {
  if (params.isGhost || params.isExplicitGhost) return true;
  const ws = params.workStatus ? String(params.workStatus).trim() : "";
  if (ws === "퇴직" || ws === "휴직" || ws === "퇴사") return true;
  const st = params.instStatus ? String(params.instStatus).trim() : "";
  if (st && st !== "재직") return true;
  return false;
}

/**
 * '학원쪽 IT전략팀' 조직도 비노출 규칙:
 * - 접속자 본인이(본부 또는 학원) IT전략팀 소속이 아니라면,
 *   학원 소속(비본부) IT전략팀 계정은 모든 메신저 조직도에서 숨깁니다.
 * - 본부 소속 IT전략팀은 일반 구성원에게도 정상 노출됩니다.
 * - IT전략팀 본인(학원/본부 무관)이 접속하면 모든 IT전략팀을 볼 수 있습니다.
 */
export function shouldHideAcademyItStrategyInOrg(params: {
  isHqTenant: boolean;
  isTargetItStrategy: boolean;
  viewerIsItStrategy: boolean;
}): boolean {
  if (params.isHqTenant) return false;
  if (!params.isTargetItStrategy) return false;
  return !params.viewerIsItStrategy;
}
