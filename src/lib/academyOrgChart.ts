// src/lib/academyOrgChart.ts
// 학원(본원·분원) 조직도 공용 타입 및 순수 함수 (서버 API · 편집 화면 · 메신저 공용)

export interface AcademyOrgNode {
  id: string;
  name: string;
  parent_id: string | null;
  /** 이 부서의 조직장 (반드시 member_ids에 포함) */
  leader_id: string | null;
  /** 소속 구성원 (한 명이 여러 부서에 겸직 가능) */
  member_ids: string[];
}

export interface AcademyOrgChart {
  /** 배열 순서가 곧 같은 상위 부서 안에서의 표시 순서 */
  nodes: AcademyOrgNode[];
  updated_at: string | null;
  updated_by: string | null;
}

export interface AcademyOrgStaff {
  instructor_id: string;
  name: string;
  position: string;
  profile_image_url: string | null;
  /** IT전략팀·유령 계정 등 일반 구성원의 메신저에는 보이지 않는 계정 (최고관리자에게만 전달) */
  hidden_in_messenger: boolean;
}

/** tenant_id -> 조직도 부서 목록 */
export type AcademyOrgChartMap = Record<string, AcademyOrgNode[]>;

export const MAX_ORG_NODES = 200;
export const MAX_ORG_NAME_LENGTH = 40;

/** 부모별 자식 부서 목록. 존재하지 않는 상위 부서를 가리키면 최상위로 취급합니다. */
export function groupOrgChildren(
  nodes: AcademyOrgNode[]
): Map<string | null, AcademyOrgNode[]> {
  const ids = new Set(nodes.map((n) => n.id));
  const map = new Map<string | null, AcademyOrgNode[]>();
  nodes.forEach((n) => {
    const pid = n.parent_id && ids.has(n.parent_id) ? n.parent_id : null;
    const list = map.get(pid);
    if (list) list.push(n);
    else map.set(pid, [n]);
  });
  return map;
}

/** 해당 부서 자신과 모든 하위 부서의 id */
export function collectOrgSubtreeIds(
  nodes: AcademyOrgNode[],
  rootId: string
): Set<string> {
  const children = groupOrgChildren(nodes);
  const result = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const id = stack.pop()!;
    if (result.has(id)) continue;
    result.add(id);
    (children.get(id) || []).forEach((c) => stack.push(c.id));
  }
  return result;
}

/**
 * 클라이언트가 보낸 부서 목록을 검증·정리합니다. 구조가 잘못되면 Error를 던집니다.
 * validMemberIds에 없는 구성원(퇴사·타 지점 이동 등)은 조용히 제거합니다.
 */
export function parseAcademyOrgNodes(
  raw: unknown,
  validMemberIds: Set<string>
): AcademyOrgNode[] {
  if (!Array.isArray(raw)) throw new Error("조직도 형식이 올바르지 않습니다.");
  if (raw.length > MAX_ORG_NODES) {
    throw new Error(`부서는 최대 ${MAX_ORG_NODES}개까지 만들 수 있습니다.`);
  }

  const seen = new Set<string>();
  const nodes = raw.map((item): AcademyOrgNode => {
    const r = (item && typeof item === "object" ? item : {}) as Record<
      string,
      unknown
    >;
    const id = typeof r.id === "string" ? r.id.trim() : "";
    const name = typeof r.name === "string" ? r.name.trim() : "";
    if (!id || id.length > 80 || seen.has(id)) {
      throw new Error("부서 식별자가 없거나 중복되었습니다.");
    }
    if (!name) throw new Error("이름이 비어 있는 부서가 있습니다.");
    if (name.length > MAX_ORG_NAME_LENGTH) {
      throw new Error(
        `부서 이름은 ${MAX_ORG_NAME_LENGTH}자 이내로 입력해 주세요.`
      );
    }
    seen.add(id);

    const memberIds = Array.from(
      new Set((Array.isArray(r.member_ids) ? r.member_ids : []).map(String))
    ).filter((mid) => validMemberIds.has(mid));
    const leaderId = typeof r.leader_id === "string" ? r.leader_id : null;

    return {
      id,
      name,
      parent_id:
        typeof r.parent_id === "string" && r.parent_id ? r.parent_id : null,
      leader_id: leaderId && memberIds.includes(leaderId) ? leaderId : null,
      member_ids: memberIds,
    };
  });

  const byId = new Map(nodes.map((n) => [n.id, n]));
  nodes.forEach((n) => {
    const visited = new Set<string>([n.id]);
    let pid = n.parent_id;
    while (pid) {
      const parent = byId.get(pid);
      if (!parent) throw new Error("존재하지 않는 상위 부서가 지정되었습니다.");
      if (visited.has(pid)) throw new Error("상·하위 부서가 서로 순환합니다.");
      visited.add(pid);
      pid = parent.parent_id;
    }
  });

  return nodes;
}

/**
 * 편집자에게 보이지 않아 요청에 담길 수 없었던 구성원(휴직·비노출 계정)의
 * 기존 배정을 저장 시 유지합니다.
 */
export function mergeUnseenMembers(
  nextNodes: AcademyOrgNode[],
  prevNodes: AcademyOrgNode[],
  unseenIds: Set<string>
): AcademyOrgNode[] {
  const prevById = new Map(prevNodes.map((n) => [n.id, n]));
  return nextNodes.map((n) => {
    const prev = prevById.get(n.id);
    if (!prev) return n;
    const kept = prev.member_ids.filter(
      (id) => unseenIds.has(id) && !n.member_ids.includes(id)
    );
    if (kept.length === 0) return n;
    return {
      ...n,
      member_ids: [...n.member_ids, ...kept],
      leader_id:
        n.leader_id ||
        (prev.leader_id && kept.includes(prev.leader_id)
          ? prev.leader_id
          : null),
    };
  });
}

/** 조직도에서 허용된 구성원만 남깁니다 (비노출 계정의 존재가 드러나지 않도록). */
export function restrictOrgMembers(
  nodes: AcademyOrgNode[],
  allowedIds: Set<string>
): AcademyOrgNode[] {
  return nodes.map((n) => ({
    ...n,
    member_ids: n.member_ids.filter((id) => allowedIds.has(id)),
    leader_id: n.leader_id && allowedIds.has(n.leader_id) ? n.leader_id : null,
  }));
}
