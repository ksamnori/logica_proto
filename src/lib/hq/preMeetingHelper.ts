// src/lib/hq/preMeetingHelper.ts
import { resolveHiddenOrgNodeInfo } from "./messengerOrgFilter";
import {
  buildFlatOrgTreeOptions,
  findOrgNodeLeader,
  resolveMemberDisplayPosition,
} from "./orgTreeHelper";
import type {
  HqMeetingItem,
  HqMember,
  HqOrgChartNode,
  HqPreMeetingColLayout,
  HqPreMeetingDeptColumn,
} from "./types";

export const PRE_MEETING_DEFAULT_TEMPLATE = [
  "■ 금주 주요 진행 사항",
  "- ",
  "",
  "■ 차주 계획 · 주요 일정",
  "- ",
  "",
  "■ 부서 간 공유 · 논의 안건",
  "- ",
].join("\n");

export interface AvailablePreMeetingDeptOption {
  deptId: string;
  deptName: string;
  depth: number;
  leaderId: string | null;
  leaderName: string | null;
  leaderPos: string | null;
}

function isExecutiveRootName(name?: string | null): boolean {
  const t = String(name || "").trim();
  return /^(대표|대표이사|대표실|CEO)$/i.test(t);
}

/**
 * 조직도 설정에서 숨김 처리되지 않은 실제 운영 부서 목록과 각 부서의 조직장 정보를 추출합니다.
 */
export function getAvailablePreMeetingDeptOptions(
  orgNodes?: HqOrgChartNode[] | null,
  members: HqMember[] = []
): AvailablePreMeetingDeptOption[] {
  const { visibleNodes, hiddenOrgNames } = resolveHiddenOrgNodeInfo(orgNodes);
  const nodeById = new Map(visibleNodes.map((n) => [n.id, n]));

  const flat = buildFlatOrgTreeOptions(visibleNodes, members, {
    includeHiddenSystemNodes: false,
    excludeRetired: true,
  });

  const options: AvailablePreMeetingDeptOption[] = [];
  const seenNames = new Set<string>();

  for (const item of flat) {
    const cleanName = item.name.trim();
    if (!cleanName || seenNames.has(cleanName)) continue;
    // 최상위 '대표' 루트 노드는 부서 실무 단 목록에서 기본 제외 (필요 시 수동 추가 가능)
    if (item.depth === 0 && isExecutiveRootName(cleanName) && item.hasChildren) {
      continue;
    }
    if (isExecutiveRootName(cleanName)) continue;

    seenNames.add(cleanName);
    const rawNode = nodeById.get(item.id);
    const leader = findOrgNodeLeader(cleanName, members, {
      explicitLeaderId: rawNode?.leader_id || null,
    });

    options.push({
      deptId: item.id,
      deptName: cleanName,
      depth: Math.max(0, item.depth - 1),
      leaderId: leader?.instructor_id || null,
      leaderName: leader?.name || null,
      leaderPos: leader ? resolveMemberDisplayPosition(leader) : null,
    });
  }

  if (options.length > 0) return options;

  // 조직도 노드가 아직 구성되지 않은 경우 재직 구성원의 노출 부서 기준으로 생성
  const fallbackDepts = Array.from(
    new Set(
      members
        .filter((m) => m.work_status === "재직" && !m.is_ghost)
        .map((m) => (m.department || "").trim())
        .filter(
          (d) =>
            Boolean(d) &&
            d !== "미지정" &&
            !isExecutiveRootName(d) &&
            !hiddenOrgNames.has(d)
        )
    )
  );

  return fallbackDepts.map((dName, idx) => {
    const leader = findOrgNodeLeader(dName, members);
    return {
      deptId: `dept-${idx + 1}-${dName}`,
      deptName: dName,
      depth: 0,
      leaderId: leader?.instructor_id || null,
      leaderName: leader?.name || null,
      leaderPos: leader ? resolveMemberDisplayPosition(leader) : null,
    };
  });
}

export function buildDefaultPreMeetingColumns(
  orgNodes?: HqOrgChartNode[] | null,
  members: HqMember[] = []
): HqPreMeetingDeptColumn[] {
  const opts = getAvailablePreMeetingDeptOptions(orgNodes, members);
  return opts.map((opt, idx) => ({
    dept_id: opt.deptId,
    dept_name: opt.deptName,
    order: idx,
    writer_member_id: null,
    writer_member_name: null,
    content: "",
    updated_by_name: null,
    updated_at: null,
  }));
}

export function resolvePreMeetingColumnWriterInfo(params: {
  column: HqPreMeetingDeptColumn;
  members: HqMember[];
  orgNodes?: HqOrgChartNode[] | null;
}): {
  memberId: string | null;
  name: string | null;
  posLabel: string | null;
  isExplicit: boolean;
} {
  const { column, members, orgNodes } = params;
  const activeMembers = members.filter(
    (m) => m.work_status === "재직" && !m.is_ghost
  );

  if (column.writer_member_id) {
    const explicit = activeMembers.find(
      (m) => String(m.instructor_id) === String(column.writer_member_id)
    );
    if (explicit) {
      return {
        memberId: explicit.instructor_id,
        name: explicit.name,
        posLabel: resolveMemberDisplayPosition(explicit),
        isExplicit: true,
      };
    }
  }

  const matchedNode = (orgNodes || []).find(
    (n) =>
      n.id === column.dept_id || n.name.trim() === column.dept_name.trim()
  );
  const leader = findOrgNodeLeader(column.dept_name, activeMembers, {
    explicitLeaderId: matchedNode?.leader_id || null,
  });

  if (leader) {
    return {
      memberId: leader.instructor_id,
      name: leader.name,
      posLabel: resolveMemberDisplayPosition(leader),
      isExplicit: false,
    };
  }

  return {
    memberId: column.writer_member_id || null,
    name: column.writer_member_name || null,
    posLabel: null,
    isExplicit: Boolean(column.writer_member_id || column.writer_member_name),
  };
}

/**
 * 현재 로그인한 구성원이 특정 부서 단(column)을 작성·수정할 권한이 있는지 판별합니다.
 * - 해당 부서의 조직장(팀장·실장·본부장) 또는 단에 명시 지정된 작성자
 * - 미팅 주최자, 대표(CEO), 인사관리자, 최고관리자
 */
export function canMemberEditPreMeetingColumn(params: {
  me?: HqMember | null;
  callerId: string;
  callerName?: string;
  isOrganizer?: boolean;
  isHqAdmin?: boolean;
  isHrManager?: boolean;
  column: HqPreMeetingDeptColumn;
  members: HqMember[];
  orgNodes?: HqOrgChartNode[] | null;
}): boolean {
  const {
    me,
    callerId,
    callerName,
    isOrganizer,
    isHqAdmin,
    isHrManager,
    column,
    members,
    orgNodes,
  } = params;

  if (!callerId) return false;
  if (isHqAdmin || isHrManager || isOrganizer) return true;
  if (
    me &&
    (me.rank_code === "CEO" ||
      me.rank_code === "SUPER_ADMIN" ||
      (me.rank_level ?? 0) >= 5)
  ) {
    return true;
  }

  if (
    column.writer_member_id &&
    String(column.writer_member_id) === String(callerId)
  ) {
    return true;
  }
  if (
    !column.writer_member_id &&
    column.writer_member_name &&
    callerName &&
    column.writer_member_name.trim() === callerName.trim()
  ) {
    return true;
  }

  const writerInfo = resolvePreMeetingColumnWriterInfo({
    column,
    members,
    orgNodes,
  });
  if (writerInfo.memberId && String(writerInfo.memberId) === String(callerId)) {
    return true;
  }

  const cleanColDept = column.dept_name.trim();
  if (me) {
    const asgs = me.profile_extra?.org_assignments || [];
    if (
      asgs.some(
        (a) =>
          (a?.org_name || "").trim() === cleanColDept && Boolean(a?.is_leader)
      )
    ) {
      return true;
    }
    if (
      (me.department || "").trim() === cleanColDept &&
      (Boolean(me.is_dept_head) ||
        me.rank_code === "TEAM_LEAD" ||
        me.rank_code === "DIRECTOR")
    ) {
      return true;
    }
  }

  return false;
}

export function normalizePreMeetingColLayout(
  raw?: unknown
): HqPreMeetingColLayout {
  const n = Number(raw);
  if (n === 2 || n === 3 || n === 4) return n;
  return 0;
}

export function sanitizePreMeetingColumnsInput(
  rawCols: unknown,
  existingCols?: HqPreMeetingDeptColumn[] | null,
  preserveExistingContent = true
): HqPreMeetingDeptColumn[] {
  if (!Array.isArray(rawCols)) return [];
  const prevByKey = new Map<string, HqPreMeetingDeptColumn>();
  (existingCols || []).forEach((c) => {
    prevByKey.set(c.dept_id, c);
    prevByKey.set(`name::${c.dept_name.trim()}`, c);
  });

  const out: HqPreMeetingDeptColumn[] = [];
  const seenDeptNames = new Set<string>();

  rawCols.forEach((item: any, idx: number) => {
    const deptName = String(item?.dept_name || "").trim();
    if (!deptName || seenDeptNames.has(deptName)) return;
    seenDeptNames.add(deptName);

    const deptId =
      String(item?.dept_id || "").trim() || `dept-${idx + 1}-${deptName}`;
    const prev =
      prevByKey.get(deptId) || prevByKey.get(`name::${deptName}`) || null;

    const incomingContent =
      typeof item?.content === "string" ? item.content : "";
    const keepPrevContent =
      preserveExistingContent &&
      prev &&
      prev.content &&
      (!incomingContent || incomingContent === prev.content);

    out.push({
      dept_id: deptId,
      dept_name: deptName,
      order: idx,
      writer_member_id: item?.writer_member_id
        ? String(item.writer_member_id).trim()
        : null,
      writer_member_name: item?.writer_member_name
        ? String(item.writer_member_name).trim()
        : null,
      content: keepPrevContent ? prev!.content : incomingContent,
      updated_by_name: keepPrevContent
        ? prev!.updated_by_name || null
        : item?.updated_by_name
          ? String(item.updated_by_name)
          : prev?.updated_by_name || null,
      updated_at: keepPrevContent
        ? prev!.updated_at || null
        : item?.updated_at
          ? String(item.updated_at)
          : prev?.updated_at || null,
    });
  });

  return out;
}

export function formatIntegratedMeetingMinutesText(
  meeting: HqMeetingItem
): string {
  const lines: string[] = [];
  lines.push(`# ${meeting.title}`);
  if (meeting.has_schedule && meeting.start_at) {
    lines.push(`- 일시: ${new Date(meeting.start_at).toLocaleString("ko-KR")}`);
  }
  if (meeting.location_or_url) {
    lines.push(`- 장소: ${meeting.location_or_url}`);
  }
  if (meeting.attendees.length > 0) {
    lines.push(
      `- 참석자(${meeting.attendees.length}명): ${meeting.attendees
        .map((a) => a.name)
        .join(", ")}`
    );
  }
  if (meeting.agenda?.trim()) {
    lines.push(`\n## 공통 안건\n${meeting.agenda.trim()}`);
  }

  const cols = meeting.pre_meeting_columns || [];
  if (cols.length > 0) {
    lines.push(`\n## 부서별 사전 회의록`);
    for (const col of cols) {
      lines.push(
        `\n### [${col.dept_name}]${
          col.updated_by_name ? ` (작성: ${col.updated_by_name})` : ""
        }`
      );
      lines.push(col.content?.trim() || "(작성된 내용 없음)");
    }
  }

  if (meeting.summary_notes?.trim()) {
    lines.push(`\n## 회의 결과 · AI 회의록 요약\n${meeting.summary_notes.trim()}`);
  }

  return lines.join("\n");
}
