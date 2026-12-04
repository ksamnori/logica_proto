// src/app/(hq)/hq/org-chart/page.tsx
"use client";

import React, {
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useSearchParams } from "next/navigation";
import { useHqShell } from "@/components/hq/HqShellContext";
import HqMemberProfileModal from "@/components/hq/members/HqMemberProfileModal";
import HqOrgChartHistoryModal from "@/components/hq/org-chart/HqOrgChartHistoryModal";
import HqOrgChartSettingsModal from "@/components/hq/org-chart/HqOrgChartSettingsModal";
import { hqFetch } from "@/lib/hq/clientApi";
import { HQ_RANKS } from "@/lib/hq/constants";
import { DEFAULT_ORG_CHART_NODES } from "@/lib/hq/defaultCompanySettings";
import {
  findOrgNodeLeader,
  getRegisteredOrgNames,
  resolveMemberDisplayPosition,
} from "@/lib/hq/orgTreeHelper";
import type {
  HqMember,
  HqOrgChartHistoryItem,
  HqOrgChartNode,
} from "@/lib/hq/types";

function shortAvatarText(name: string): string {
  const clean = name.trim();
  if (clean.length >= 2) return clean.slice(-2);
  return clean || "HQ";
}

function avatarColor(name: string): string {
  if (name === "천종현") return "#8da2fb";
  if (name === "김근식") return "#2dd4bf";
  if (name === "이웅행") return "#fbbf24";
  const palette = ["#38bdf8", "#4ade80", "#fb923c", "#f87171", "#a78bfa"];
  let sum = 0;
  for (let i = 0; i < name.length; i++) sum += name.charCodeAt(i);
  return palette[sum % palette.length];
}

const CHART_DOT_COLORS = [
  "#22c55e",
  "#38bdf8",
  "#fb923c",
  "#a78bfa",
  "#f87171",
  "#eab308",
  "#14b8a6",
];

function MiniDonutRing({
  pct,
  color,
}: {
  pct: number;
  color: string;
}) {
  const r = 6;
  const c = 2 * Math.PI * r;
  const clamped = Math.max(0, Math.min(100, pct));
  const dash = (clamped / 100) * c;
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0 -rotate-90">
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke="#e2e8f0"
        strokeWidth="2.2"
      />
      <circle
        cx="8"
        cy="8"
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="2.2"
        strokeDasharray={`${dash} ${c}`}
        strokeLinecap="round"
      />
    </svg>
  );
}

type TrendMetricKey = "SALARY_SUM" | "RETENTION" | "AVG_OT" | "AVG_LEAVE";
type AnalysisDimension = "JOB" | "JOB_GROUP" | "TITLE" | "POSITION" | "GRADE";

const ANALYSIS_DIMENSION_LABELS: Record<AnalysisDimension, string> = {
  JOB: "직무",
  JOB_GROUP: "직군",
  TITLE: "직책",
  POSITION: "직위",
  GRADE: "직급",
};

function HqOrgChartWorkspace() {
  const searchParams = useSearchParams();
  const initialModeParam = searchParams.get("mode");

  const {
    instId,
    me,
    members,
    ghostMembers,
    companySettings,
    isBooting,
    isDevSuperAdmin,
    isHrManager,
    isHqAdmin,
    canAccessAnalytics,
    refreshMembers,
    refreshCompanySettings,
  } = useHqShell();

  const canManageOrg = isHrManager || isHqAdmin;
  const canViewSalaryTrend = isHrManager || isHqAdmin || canAccessAnalytics;
  const todayIso = useMemo(() => new Date().toISOString().slice(0, 10), []);

  const [manageMode, setManageMode] = useState<boolean>(
    initialModeParam === "manage"
  );
  const [asOfDate, setAsOfDate] = useState<string>(todayIso);
  const [datePickerOpen, setDatePickerOpen] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const [includeOnLeave, setIncludeOnLeave] = useState(true);
  const [includeHiddenOrgs, setIncludeHiddenOrgs] = useState(false);
  const [includeGhostInOrg, setIncludeGhostInOrg] = useState(false);
  const didAutoInitSuperOrgRef = useRef(false);

  useEffect(() => {
    if (isDevSuperAdmin && !didAutoInitSuperOrgRef.current) {
      didAutoInitSuperOrgRef.current = true;
      setIncludeHiddenOrgs(true);
      setIncludeGhostInOrg(true);
    }
  }, [isDevSuperAdmin]);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [zoomPct, setZoomPct] = useState<number>(100);
  const [treeSize, setTreeSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });
  const [isPanning, setIsPanning] = useState(false);

  const viewportRef = useRef<HTMLDivElement | null>(null);
  const treeRef = useRef<HTMLDivElement | null>(null);
  const pendingCenterScrollRef = useRef<boolean>(false);
  const userTouchedZoomRef = useRef<boolean>(false);
  const didInitialBootFitRef = useRef<boolean>(false);
  const panStartRef = useRef<{
    x: number;
    y: number;
    scrollLeft: number;
    scrollTop: number;
  } | null>(null);

  const [openTool, setOpenTool] = useState<null | "TREND" | "VIEW">(null);
  const [direction, setDirection] = useState<"DOWN" | "RIGHT">("DOWN");
  const [countMode, setCountMode] = useState<"INCLUDE_SUB" | "DIRECT_ONLY">(
    "INCLUDE_SUB"
  );
  // 조직도 관리 탭에서는 Flex와 동일하게 '구성원 유지율'이 기본 활성
  const [selectedTrends, setSelectedTrends] = useState<TrendMetricKey[]>([
    "RETENTION",
  ]);
  const [monthlyOtByMember, setMonthlyOtByMember] = useState<
    Record<string, number>
  >({});

  const [collapsedNodeIds, setCollapsedNodeIds] = useState<string[]>([]);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [profileTargetId, setProfileTargetId] = useState<string | null>(null);

  // 조직도 이력 모달 & 조직도 편집 모달
  const [historyModalOpen, setHistoryModalOpen] = useState(false);
  const [orgModalOpen, setOrgModalOpen] = useState(false);
  const [editorSeedNodes, setEditorSeedNodes] = useState<
    HqOrgChartNode[] | null
  >(null);
  const [savingOrg, setSavingOrg] = useState(false);

  // 우측 [조직도 관리] 드로어 전용 상태 (팀 소개 인라인 편집 · 조직장 지정 · 팀 구성원 분석)
  const [editingDescNodeId, setEditingDescNodeId] = useState<string | null>(
    null
  );
  const [descDraft, setDescDraft] = useState("");
  const [leaderPickerOpen, setLeaderPickerOpen] = useState(false);
  const [leaderSearch, setLeaderSearch] = useState("");
  const [savingLeader, setSavingLeader] = useState(false);
  const [analysisIncludeSub, setAnalysisIncludeSub] = useState<boolean>(true);
  const [analysisDimension, setAnalysisDimension] =
    useState<AnalysisDimension>("JOB");
  const [dimensionMenuOpen, setDimensionMenuOpen] = useState(false);

  useEffect(() => {
    if (!canManageOrg && manageMode) {
      setManageMode(false);
    }
  }, [canManageOrg, manageMode]);

  useEffect(() => {
    setLeaderPickerOpen(false);
    setLeaderSearch("");
    setEditingDescNodeId(null);
    setDimensionMenuOpen(false);
  }, [selectedNodeId, manageMode]);

  const orgNodes: HqOrgChartNode[] = useMemo(() => {
    const saved = companySettings?.extra_settings?.org_chart_nodes;
    return Array.isArray(saved) && saved.length > 0
      ? saved
      : DEFAULT_ORG_CHART_NODES;
  }, [companySettings?.extra_settings?.org_chart_nodes]);

  const visibleNodes = useMemo(
    () =>
      orgNodes
        .filter((n) => (isDevSuperAdmin && includeHiddenOrgs ? true : !n.is_hidden))
        .sort((a, b) => a.order - b.order),
    [includeHiddenOrgs, isDevSuperAdmin, orgNodes]
  );

  const nodeById = useMemo(() => {
    const m = new Map<string, HqOrgChartNode>();
    visibleNodes.forEach((n) => m.set(n.id, n));
    return m;
  }, [visibleNodes]);

  const isRetiredNodeVisible = useMemo(
    () =>
      visibleNodes.some((n) => n.name === "퇴직" || n.id === "org-retired"),
    [visibleNodes]
  );

  const childrenByParent = useMemo(() => {
    const validIds = new Set(visibleNodes.map((n) => n.id));
    const map = new Map<string | null, HqOrgChartNode[]>();
    visibleNodes.forEach((n) => {
      const pid = n.parent_id && validIds.has(n.parent_id) ? n.parent_id : null;
      map.set(pid, [...(map.get(pid) || []), n]);
    });
    return map;
  }, [visibleNodes]);

  const rootNodes = useMemo(() => {
    const roots = childrenByParent.get(null) || [];
    return roots.length > 0
      ? roots
      : [
          {
            id: "org-ceo",
            name: "대표",
            parent_id: null,
            order: 1,
          },
        ];
  }, [childrenByParent]);

  const orgSourceMembers = useMemo(() => {
    if (!(isDevSuperAdmin && includeGhostInOrg)) return members;
    const seen = new Set(members.map((m) => m.instructor_id));
    const extras = ghostMembers.filter((g) => !seen.has(g.instructor_id));
    return [...members, ...extras];
  }, [ghostMembers, includeGhostInOrg, isDevSuperAdmin, members]);

  // 기준일 기준 재직 구성원 필터링 (Lv.6 최고관리자는 유령 계정 포함 옵션 지원)
  const snapshotMembers = useMemo(() => {
    const allowGhost = isDevSuperAdmin && includeGhostInOrg;
    return orgSourceMembers.filter((m) => {
      if (m.is_ghost && !allowGhost) return false;
      if (m.work_status === "가입대기") return false;
      if (m.hire_date && m.hire_date > asOfDate) return false;
      if (m.work_status === "퇴직") {
        if (!m.resign_date || m.resign_date <= asOfDate) return false;
      }
      if (!includeOnLeave && m.work_status === "휴직") return false;
      return true;
    });
  }, [orgSourceMembers, asOfDate, includeOnLeave, isDevSuperAdmin, includeGhostInOrg]);

  const ceoNamesFromSettings = useMemo(
    () => companySettings?.ceo_names || [],
    [companySettings?.ceo_names]
  );

  const findNodeLeader = useCallback(
    (node: HqOrgChartNode): HqMember | null => {
      const isRoot = !node.parent_id;
      return (
        findOrgNodeLeader(node.name, snapshotMembers, {
          isRootNode: isRoot,
          ceoNames: ceoNamesFromSettings,
          explicitLeaderId: node.leader_id || null,
        }) || null
      );
    },
    [snapshotMembers, ceoNamesFromSettings]
  );

  // 직속 조직장이 없는 하위 조직일 때 상위 1차 조직장 자동 탐색 (Flex [1차] 표시)
  const resolveEffectiveLeaderInfo = useCallback(
    (
      node: HqOrgChartNode
    ): { leader: HqMember | null; isInheritedSuperior: boolean } => {
      const direct = findNodeLeader(node);
      if (direct) {
        return { leader: direct, isInheritedSuperior: false };
      }
      const visited = new Set<string>([node.id]);
      let curParentId = node.parent_id;
      while (curParentId && !visited.has(curParentId)) {
        visited.add(curParentId);
        const pNode = nodeById.get(curParentId);
        if (!pNode) break;
        const pLeader = findNodeLeader(pNode);
        if (pLeader) {
          return { leader: pLeader, isInheritedSuperior: true };
        }
        curParentId = pNode.parent_id;
      }
      return { leader: null, isInheritedSuperior: false };
    },
    [findNodeLeader, nodeById]
  );

  // 각 조직별 직속 소속 멤버 (주조직 + 겸직 배정 + 해당 노드의 지정된 대표/조직장 포함)
  const directMembersByDept = useMemo(() => {
    const map = new Map<string, HqMember[]>();
    visibleNodes.forEach((n) => map.set(n.name, []));

    snapshotMembers.forEach((m) => {
      // 개발자용 Lv.6 수퍼어드민 계정은 명시 배정되지 않은 한 일반 부서 카운트에서 제외
      if (
        m.rank_code === "SUPER_ADMIN" &&
        !ceoNamesFromSettings.includes((m.name || "").trim()) &&
        !visibleNodes.some((n) => n.leader_id === m.instructor_id)
      ) {
        return;
      }

      const primaryDept =
        m.rank_code === "CEO" && !m.department
          ? "대표"
          : (m.department || "").trim();

      const assignedNames = new Set<string>();
      if (primaryDept) assignedNames.add(primaryDept);
      if (m.rank_code === "CEO") assignedNames.add("대표");

      (m.profile_extra?.org_assignments || []).forEach((asg) => {
        if (asg.org_name) assignedNames.add(asg.org_name.trim());
      });

      assignedNames.forEach((deptName) => {
        const bucket = map.get(deptName) || [];
        if (!bucket.some((x) => x.instructor_id === m.instructor_id)) {
          bucket.push(m);
          map.set(deptName, bucket);
        }
      });
    });

    // 대표 또는 각 조직의 조직장으로 탐색·지정된 사람은 해당 조직의 직속 멤버(소속 멤버)에도 반드시 포함!
    visibleNodes.forEach((node) => {
      const nodeLeader = findNodeLeader(node);
      if (nodeLeader) {
        const bucket = map.get(node.name) || [];
        if (!bucket.some((x) => x.instructor_id === nodeLeader.instructor_id)) {
          map.set(node.name, [nodeLeader, ...bucket]);
        } else {
          // 조직장이 목록 맨 위에 오도록 정렬
          map.set(node.name, [
            nodeLeader,
            ...bucket.filter(
              (x) => x.instructor_id !== nodeLeader.instructor_id
            ),
          ]);
        }
      }
    });

    if (isRetiredNodeVisible) {
      const retiredBucket = members.filter((m) => m.work_status === "퇴직");
      map.set("퇴직", retiredBucket);
    }

    return map;
  }, [
    visibleNodes,
    snapshotMembers,
    ceoNamesFromSettings,
    findNodeLeader,
    isRetiredNodeVisible,
    members,
  ]);

  const collectSubtreeMembers = useCallback(
    (node: HqOrgChartNode): HqMember[] => {
      const uniq = new Map<string, HqMember>();
      const walk = (cur: HqOrgChartNode) => {
        (directMembersByDept.get(cur.name) || []).forEach((m) => {
          uniq.set(m.instructor_id, m);
        });
        (childrenByParent.get(cur.id) || []).forEach(walk);
      };
      walk(node);
      return Array.from(uniq.values());
    },
    [directMembersByDept, childrenByParent]
  );

  const collectSubtreeOrgNames = useCallback(
    (node: HqOrgChartNode): Set<string> => {
      const names = new Set<string>();
      const walk = (cur: HqOrgChartNode) => {
        names.add(cur.name);
        (childrenByParent.get(cur.id) || []).forEach(walk);
      };
      walk(node);
      return names;
    },
    [childrenByParent]
  );

  // 평균 초과 근무 지표 선택 시 기준월 근태 데이터 로드
  const asOfMonth = asOfDate.slice(0, 7);
  const needsOtFetch = manageMode && selectedTrends.includes("AVG_OT");
  useEffect(() => {
    if (!needsOtFetch) return;
    let cancelled = false;
    hqFetch<{
      success: boolean;
      data?: {
        records?: {
          instructor_id?: string;
          work_date?: string;
          overtime_minutes?: number;
        }[];
      };
    }>(`/api/hq/attendance?month=${encodeURIComponent(asOfMonth)}`)
      .then((res) => {
        if (cancelled) return;
        const map: Record<string, number> = {};
        (res.data?.records || []).forEach((r) => {
          const id = String(r.instructor_id || "");
          const wd = String(r.work_date || "");
          if (!id || (wd && wd > asOfDate)) return;
          const ot = Math.max(0, Number(r.overtime_minutes || 0));
          if (ot > 0) map[id] = (map[id] || 0) + ot;
        });
        setMonthlyOtByMember(map);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [asOfMonth, asOfDate, needsOtFetch]);

  const calcNodeMetrics = (node: HqOrgChartNode, includeSub: boolean) => {
    const directList = directMembersByDept.get(node.name) || [];
    const targetMembers = includeSub ? collectSubtreeMembers(node) : directList;
    const scopeOrgNames = includeSub
      ? collectSubtreeOrgNames(node)
      : new Set<string>([node.name]);

    const salarySum = targetMembers.reduce((acc, m) => {
      const wc = m.profile_extra?.wage_contract;
      const monthly =
        Number(wc?.monthly_base || 0) ||
        (wc?.annual_salary ? Math.round(Number(wc.annual_salary) / 12) : 0);
      return acc + monthly;
    }, 0);

    const activeCnt = targetMembers.length;
    const allowGhost = isDevSuperAdmin && includeGhostInOrg;
    const allEverInScope = orgSourceMembers.filter((m) => {
      if (!allowGhost && (m.is_ghost || m.rank_code === "SUPER_ADMIN")) {
        return false;
      }
      if (m.hire_date && m.hire_date > asOfDate) return false;
      const primaryDept =
        m.rank_code === "CEO" && !m.department
          ? "대표"
          : (m.department || "").trim();
      if (primaryDept && scopeOrgNames.has(primaryDept)) return true;
      if (m.rank_code === "CEO" && scopeOrgNames.has("대표")) return true;
      return (m.profile_extra?.org_assignments || []).some(
        (asg) => asg.org_name && scopeOrgNames.has(asg.org_name.trim())
      );
    }).length;
    const allEverCnt = Math.max(activeCnt, allEverInScope);
    const retentionPct =
      allEverCnt > 0 ? Math.round((activeCnt / allEverCnt) * 100) : null;

    const totalOtMinutes = targetMembers.reduce(
      (acc, m) => acc + Number(monthlyOtByMember[m.instructor_id] || 0),
      0
    );
    const avgOtHours =
      activeCnt > 0
        ? Number((totalOtMinutes / 60 / activeCnt).toFixed(1))
        : null;

    const avgLeaveUsed =
      activeCnt > 0
        ? Number(
            (
              targetMembers.reduce(
                (acc, m) => acc + Number(m.annual_leave_used || 0),
                0
              ) / activeCnt
            ).toFixed(1)
          )
        : null;

    return {
      directCount: directList.length,
      totalCount: collectSubtreeMembers(node).length,
      activeCnt,
      salarySum,
      retentionPct,
      avgOtHours,
      avgLeaveUsed,
    };
  };

  const subtreeMatchesQuery = useCallback(
    (rootTarget: HqOrgChartNode, kw: string): boolean => {
      if (!kw) return true;
      const walkMatch = (cur: HqOrgChartNode): boolean => {
        if (cur.name.toLowerCase().includes(kw)) return true;
        const direct = directMembersByDept.get(cur.name) || [];
        if (direct.some((m) => m.name.toLowerCase().includes(kw))) return true;
        return (childrenByParent.get(cur.id) || []).some(walkMatch);
      };
      return walkMatch(rootTarget);
    },
    [directMembersByDept, childrenByParent]
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const collapsibleNodeIds = useMemo(() => {
    return visibleNodes
      .filter((n) =>
        (childrenByParent.get(n.id) || []).some((ch) =>
          subtreeMatchesQuery(ch, normalizedQuery)
        )
      )
      .map((n) => n.id);
  }, [visibleNodes, childrenByParent, subtreeMatchesQuery, normalizedQuery]);

  const hasExpandedBranches = useMemo(() => {
    const collapsedSet = new Set(collapsedNodeIds);
    const checkExpanded = (node: HqOrgChartNode): boolean => {
      if (!subtreeMatchesQuery(node, normalizedQuery)) return false;
      const visChildren = (childrenByParent.get(node.id) || []).filter((ch) =>
        subtreeMatchesQuery(ch, normalizedQuery)
      );
      if (visChildren.length === 0) return false;
      return !collapsedSet.has(node.id);
    };
    return rootNodes.some(checkExpanded);
  }, [
    rootNodes,
    collapsedNodeIds,
    childrenByParent,
    subtreeMatchesQuery,
    normalizedQuery,
  ]);

  const centerCanvasScroll = useCallback(() => {
    const vp = viewportRef.current;
    if (!vp) return;
    vp.scrollLeft = Math.max(0, (vp.scrollWidth - vp.clientWidth) / 2);
    vp.scrollTop = Math.max(0, (vp.scrollHeight - vp.clientHeight) / 2);
  }, []);

  const fitToScreen = useCallback(
    (markUserAction = false) => {
      const viewport = viewportRef.current;
      const treeEl = treeRef.current;
      if (!viewport || !treeEl) return;

      const treeW = treeEl.offsetWidth;
      const treeH = treeEl.offsetHeight;
      if (treeW <= 0 || treeH <= 0) return;

      if (markUserAction) {
        userTouchedZoomRef.current = true;
      }

      const drawerWidth = selectedNodeId ? (manageMode ? 360 : 330) : 0;
      const availW = Math.max(240, viewport.clientWidth - drawerWidth - 160);
      const availH = Math.max(180, viewport.clientHeight - 150);

      const rawScale = Math.min(availW / treeW, availH / treeH, 1);
      const nextZoom = Math.max(20, Math.min(100, Math.floor(rawScale * 100)));

      pendingCenterScrollRef.current = true;
      setTreeSize((prev) =>
        prev.width === treeW && prev.height === treeH
          ? prev
          : { width: treeW, height: treeH }
      );
      setZoomPct(nextZoom);

      requestAnimationFrame(() => {
        centerCanvasScroll();
      });
    },
    [selectedNodeId, manageMode, centerCanvasScroll]
  );

  const handleToggleCollapseAll = useCallback(() => {
    pendingCenterScrollRef.current = true;
    if (hasExpandedBranches) {
      setCollapsedNodeIds(collapsibleNodeIds);
    } else {
      setCollapsedNodeIds([]);
    }
  }, [hasExpandedBranches, collapsibleNodeIds]);

  useLayoutEffect(() => {
    const el = treeRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      setTreeSize((prev) =>
        prev.width === w && prev.height === h ? prev : { width: w, height: h }
      );
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(el);
    return () => ro.disconnect();
  }, [
    rootNodes,
    collapsedNodeIds,
    direction,
    manageMode,
    selectedTrends,
    countMode,
    normalizedQuery,
    snapshotMembers,
  ]);

  useLayoutEffect(() => {
    if (!pendingCenterScrollRef.current) return;
    pendingCenterScrollRef.current = false;
    centerCanvasScroll();
  }, [zoomPct, treeSize, collapsedNodeIds, centerCanvasScroll]);

  useEffect(() => {
    if (isBooting || didInitialBootFitRef.current) return;
    if (treeSize.width <= 0 || treeSize.height <= 0) return;
    didInitialBootFitRef.current = true;
    if (!userTouchedZoomRef.current) {
      fitToScreen(false);
    }
  }, [isBooting, treeSize.width, treeSize.height, fitToScreen]);

  useEffect(() => {
    if (!isPanning) return;
    const onMove = (e: MouseEvent) => {
      const start = panStartRef.current;
      const vp = viewportRef.current;
      if (!start || !vp) return;
      vp.scrollLeft = start.scrollLeft - (e.clientX - start.x);
      vp.scrollTop = start.scrollTop - (e.clientY - start.y);
    };
    const onUp = () => {
      panStartRef.current = null;
      setIsPanning(false);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
    return () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
    };
  }, [isPanning]);

  const handleCanvasMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    const target = e.target as HTMLElement;
    if (
      target.closest(
        'button, input, label, a, [data-org-card="true"], [data-floating-ui="true"]'
      )
    ) {
      return;
    }
    const vp = viewportRef.current;
    if (!vp) return;
    panStartRef.current = {
      x: e.clientX,
      y: e.clientY,
      scrollLeft: vp.scrollLeft,
      scrollTop: vp.scrollTop,
    };
    setIsPanning(true);
  };

  const toggleTrendMetric = (key: TrendMetricKey) => {
    setSelectedTrends((prev) =>
      prev.includes(key) ? prev.filter((x) => x !== key) : [...prev, key]
    );
  };

  const handleSwitchManageMode = (nextManage: boolean) => {
    setManageMode(nextManage);
    setOpenTool(null);
    // 조직도 관리 진입 시 최상위 노드가 기본 선택되도록 하여 Flex처럼 우측 분석 패널을 바로 제공
    if (nextManage && !selectedNodeId && rootNodes[0]) {
      setSelectedNodeId(rootNodes[0].id);
    }
  };

  // 조직도 설정 저장 (이력 스냅샷 자동 누적)
  const handleSaveOrgSettings = async (payload: {
    nodes: HqOrgChartNode[];
    effectiveDate: string;
    memo: string;
    renameMap: Record<string, string>;
  }) => {
    setSavingOrg(true);
    try {
      const prevHist = Array.isArray(
        companySettings?.extra_settings?.org_chart_history
      )
        ? companySettings.extra_settings.org_chart_history
        : [];

      const newHistItem: HqOrgChartHistoryItem = {
        id: `org-hist-${Date.now()}`,
        effective_date: payload.effectiveDate || todayIso,
        memo: payload.memo || "조직 구조 변경",
        changed_at: new Date().toISOString(),
        actor_name: me?.name || "관리자",
        nodes: payload.nodes,
      };

      await hqFetch("/api/hq/settings", {
        method: "PATCH",
        body: {
          extra_settings: {
            ...companySettings.extra_settings,
            org_chart_nodes: payload.nodes,
            org_chart_effective_date: payload.effectiveDate,
            org_chart_memo: payload.memo,
            org_chart_history: [newHistItem, ...prevHist].slice(0, 30),
          },
          org_rename_map: payload.renameMap,
        },
      });
      await Promise.all([refreshCompanySettings(), refreshMembers()]);
      setOrgModalOpen(false);
      setHistoryModalOpen(false);
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "조직도 설정 저장 실패");
    } finally {
      setSavingOrg(false);
    }
  };

  // 팀 한줄 소개 인라인 저장
  const handleSaveNodeDescription = async (
    targetNode: HqOrgChartNode,
    nextDesc: string
  ) => {
    const trimmed = nextDesc.trim();
    setEditingDescNodeId(null);
    if ((targetNode.description || "") === trimmed) return;

    const nextNodes = orgNodes.map((n) =>
      n.id === targetNode.id ? { ...n, description: trimmed } : n
    );
    try {
      await hqFetch("/api/hq/settings", {
        method: "PATCH",
        body: {
          extra_settings: {
            ...companySettings.extra_settings,
            org_chart_nodes: nextNodes,
          },
        },
      });
      await refreshCompanySettings();
    } catch {
      alert("팀 소개 저장에 실패했습니다.");
    }
  };

  // 조직장(또는 대표 칸의 대표자) 원클릭 지정 / 변경 / 해제
  const handleAssignNodeLeader = async (
    targetNode: HqOrgChartNode,
    pickedMember: HqMember | null
  ) => {
    setSavingLeader(true);
    try {
      const isCeoRoot =
        !targetNode.parent_id ||
        targetNode.name.trim() === "대표" ||
        targetNode.name.trim().startsWith("대표");

      const prevLeader = findNodeLeader(targetNode);

      // 1) org_chart_nodes의 leader_id 갱신 (+ 대표 노드면 ceo_names도 함께 동기화)
      const nextNodes = orgNodes.map((n) =>
        n.id === targetNode.id
          ? { ...n, leader_id: pickedMember ? pickedMember.instructor_id : null }
          : n
      );

      await hqFetch("/api/hq/settings", {
        method: "PATCH",
        body: {
          ...(isCeoRoot && pickedMember
            ? { ceo_names: [pickedMember.name] }
            : {}),
          extra_settings: {
            ...companySettings.extra_settings,
            org_chart_nodes: nextNodes,
          },
        },
      });

      // 2) 이전 조직장의 해당 조직 is_leader 플래그 해제
      if (
        prevLeader &&
        (!pickedMember ||
          prevLeader.instructor_id !== pickedMember.instructor_id)
      ) {
        const prevAsgs = (
          prevLeader.profile_extra?.org_assignments || []
        ).map((a) =>
          (a.org_name || "").trim() === targetNode.name.trim()
            ? { ...a, is_leader: false }
            : a
        );
        await hqFetch("/api/hq/members", {
          method: "PATCH",
          body: {
            instructor_id: prevLeader.instructor_id,
            ...(prevLeader.department === targetNode.name
              ? { is_dept_head: false }
              : {}),
            profile_extra: {
              ...prevLeader.profile_extra,
              org_assignments: prevAsgs,
            },
          },
        }).catch(() => {});
      }

      // 3) 새로 선택된 조직장의 프로필(org_assignments.is_leader + 대표일 경우 CEO 직급) 반영
      if (pickedMember) {
        const curAsgs = Array.isArray(
          pickedMember.profile_extra?.org_assignments
        )
          ? [...pickedMember.profile_extra.org_assignments]
          : [];
        const existingIdx = curAsgs.findIndex(
          (a) => (a.org_name || "").trim() === targetNode.name.trim()
        );
        const defaultLeaderTitle = isCeoRoot ? "대표" : "팀장";

        if (existingIdx >= 0) {
          curAsgs[existingIdx] = {
            ...curAsgs[existingIdx],
            is_leader: true,
            title: curAsgs[existingIdx].title || defaultLeaderTitle,
          };
        } else {
          curAsgs.push({
            id: `org-asg-${Date.now()}`,
            org_name: targetNode.name,
            is_primary:
              !pickedMember.department ||
              pickedMember.department === "미지정" ||
              pickedMember.department === targetNode.name,
            is_leader: true,
            title: defaultLeaderTitle,
          });
        }

        const shouldPromoteCeoRank =
          isCeoRoot && pickedMember.rank_code !== "SUPER_ADMIN";

        await hqFetch("/api/hq/members", {
          method: "PATCH",
          body: {
            instructor_id: pickedMember.instructor_id,
            ...(pickedMember.department === targetNode.name || isCeoRoot
              ? { is_dept_head: true }
              : {}),
            ...(shouldPromoteCeoRank ? { rank_code: "CEO" } : {}),
            profile_extra: {
              ...pickedMember.profile_extra,
              org_assignments: curAsgs,
            },
          },
        });
      }

      await Promise.all([refreshCompanySettings(), refreshMembers()]);
      setLeaderPickerOpen(false);
      setLeaderSearch("");
    } catch (err: unknown) {
      alert(
        err instanceof Error ? err.message : "조직장 지정 저장에 실패했습니다."
      );
    } finally {
      setSavingLeader(false);
    }
  };

  // 트렌드 알약은 [조직도 관리] 모드에서만 표시 (일반 [조직도] 탭과 명확히 차별화)
  const renderTrendPills = (metrics: ReturnType<typeof calcNodeMetrics>) => {
    if (!manageMode) return null;
    const visibleTrendKeys = selectedTrends.filter(
      (k) => k !== "SALARY_SUM" || canViewSalaryTrend
    );
    if (visibleTrendKeys.length === 0) return null;
    return (
      <div className="mt-3 pt-2.5 border-t border-slate-100 flex flex-col items-start gap-1.5">
        {visibleTrendKeys.includes("SALARY_SUM") && (
          <span className="px-2.5 py-0.5 rounded-full border border-slate-200 bg-slate-50/70 text-[10px] text-slate-500">
            계약월급 총합{" "}
            <b className="text-slate-800">
              {metrics.salarySum > 0
                ? `${metrics.salarySum.toLocaleString()}원`
                : "-"}
            </b>
          </span>
        )}
        {visibleTrendKeys.includes("RETENTION") && (
          <span className="px-2.5 py-0.5 rounded-full border border-slate-200 bg-slate-50/70 text-[10px] text-slate-500">
            구성원 유지율{" "}
            <b className="text-slate-800">
              {metrics.activeCnt > 0 && metrics.retentionPct !== null
                ? `${metrics.retentionPct}%`
                : "-"}
            </b>
          </span>
        )}
        {visibleTrendKeys.includes("AVG_OT") && (
          <span className="px-2.5 py-0.5 rounded-full border border-slate-200 bg-slate-50/70 text-[10px] text-slate-500">
            평균 초과 근무{" "}
            <b className="text-slate-800">
              {metrics.activeCnt > 0 && metrics.avgOtHours !== null
                ? `${metrics.avgOtHours}시간`
                : "-"}
            </b>
          </span>
        )}
        {visibleTrendKeys.includes("AVG_LEAVE") && (
          <span className="px-2.5 py-0.5 rounded-full border border-slate-200 bg-slate-50/70 text-[10px] text-slate-500">
            평균 휴가 사용{" "}
            <b className="text-slate-800">
              {metrics.activeCnt > 0 && metrics.avgLeaveUsed !== null
                ? `${metrics.avgLeaveUsed}일`
                : "-"}
            </b>
          </span>
        )}
      </div>
    );
  };

  const renderOrgBranch = (
    node: HqOrgChartNode,
    depth: number
  ): React.ReactNode => {
    const kw = normalizedQuery;
    if (!subtreeMatchesQuery(node, kw)) return null;

    const rawChildren = childrenByParent.get(node.id) || [];
    const visibleChildren = rawChildren.filter((ch) =>
      subtreeMatchesQuery(ch, kw)
    );
    const hasChildren = visibleChildren.length > 0;
    const isCollapsed = collapsedNodeIds.includes(node.id);
    const leader = findNodeLeader(node);
    const metrics = calcNodeMetrics(node, countMode === "INCLUDE_SUB");
    const displayCount =
      countMode === "INCLUDE_SUB" ? metrics.totalCount : metrics.directCount;
    const isSelected = selectedNodeId === node.id;

    return (
      <div
        key={node.id}
        className={
          direction === "DOWN"
            ? "flex flex-col items-center"
            : "flex items-center"
        }
      >
        <div
          className={
            direction === "DOWN"
              ? "flex flex-col items-center"
              : "flex items-center"
          }
        >
          <div
            data-org-card="true"
            onClick={() => setSelectedNodeId(node.id)}
            className={`${
              depth === 0 ? "w-[235px]" : "w-[215px]"
            } relative z-10 rounded-2xl bg-white border transition-all p-4 cursor-pointer shadow-2xs select-none ${
              isSelected
                ? "border-[#00c458] ring-2 ring-[#00c458]/20"
                : "border-slate-200 hover:border-blue-400"
            }`}
          >
            <div className="flex items-center justify-between gap-1.5">
              <span
                className={`${
                  depth === 0 ? "text-sm" : "text-[13px]"
                } font-extrabold text-slate-900 truncate flex items-center gap-1`}
              >
                <span className="truncate">{node.name}</span>
                {node.is_hidden && (
                  <span className="px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 border border-purple-200 text-[9px] font-extrabold shrink-0">
                    숨김
                  </span>
                )}
              </span>
              <span className="text-slate-300 text-xs font-bold">›</span>
            </div>

            <div className="mt-2 flex items-center gap-2 text-xs text-slate-500">
              <span>
                👤 <b className="text-slate-700">{displayCount}</b>
              </span>

              {leader && (
                <span className="inline-flex items-center gap-1 text-slate-700 font-semibold truncate">
                  <span
                    style={{ backgroundColor: avatarColor(leader.name) }}
                    className="w-4 h-4 rounded text-white text-[8px] font-extrabold flex items-center justify-center shrink-0"
                  >
                    {shortAvatarText(leader.name)}
                  </span>
                  <span className="truncate">{leader.name}</span>
                  {depth === 0 && (
                    <span className="text-amber-500 text-[11px]">✪</span>
                  )}
                </span>
              )}
            </div>

            {renderTrendPills(metrics)}
          </div>

          {hasChildren && direction === "DOWN" && (
            <div className="flex flex-col items-center">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setCollapsedNodeIds((prev) =>
                    isCollapsed
                      ? prev.filter((x) => x !== node.id)
                      : [...prev, node.id]
                  );
                }}
                className={`-mt-2.5 relative z-20 px-2.5 py-0.5 rounded-full text-white text-[10px] font-extrabold shadow-xs transition-colors ${
                  isCollapsed
                    ? "bg-[#525866] hover:bg-[#3f444f]"
                    : "bg-[#00c458] hover:bg-[#00b04f]"
                }`}
              >
                {visibleChildren.length} {isCollapsed ? "▾" : "−"}
              </button>
              {!isCollapsed && <div className="w-[1.5px] h-5 bg-[#64748b]" />}
            </div>
          )}

          {hasChildren && direction === "RIGHT" && (
            <div className="flex items-center">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  setCollapsedNodeIds((prev) =>
                    isCollapsed
                      ? prev.filter((x) => x !== node.id)
                      : [...prev, node.id]
                  );
                }}
                className={`-ml-2.5 relative z-20 px-2 py-0.5 rounded-full text-white text-[10px] font-extrabold shadow-xs transition-colors ${
                  isCollapsed
                    ? "bg-[#525866] hover:bg-[#3f444f]"
                    : "bg-[#00c458] hover:bg-[#00b04f]"
                }`}
              >
                {visibleChildren.length} {isCollapsed ? "▸" : "−"}
              </button>
              {!isCollapsed && <div className="w-5 h-[1.5px] bg-[#64748b]" />}
            </div>
          )}
        </div>

        {hasChildren && !isCollapsed && direction === "DOWN" && (
          <div className="flex items-start">
            {visibleChildren.map((ch, idx) => {
              const total = visibleChildren.length;
              return (
                <div
                  key={ch.id}
                  className="relative flex flex-col items-center pt-5 px-2.5"
                >
                  {total > 1 && idx === 0 && (
                    <div
                      style={{ left: "calc(50% - 0.75px)" }}
                      className="absolute top-0 right-0 h-[1.5px] bg-[#64748b]"
                    />
                  )}
                  {total > 1 && idx > 0 && idx < total - 1 && (
                    <div className="absolute top-0 left-0 right-0 h-[1.5px] bg-[#64748b]" />
                  )}
                  {total > 1 && idx === total - 1 && (
                    <div
                      style={{ right: "calc(50% - 0.75px)" }}
                      className="absolute top-0 left-0 h-[1.5px] bg-[#64748b]"
                    />
                  )}
                  <div className="absolute top-0 left-1/2 -translate-x-1/2 w-[1.5px] h-5 bg-[#64748b]" />
                  {renderOrgBranch(ch, depth + 1)}
                </div>
              );
            })}
          </div>
        )}

        {hasChildren && !isCollapsed && direction === "RIGHT" && (
          <div className="flex flex-col items-start">
            {visibleChildren.map((ch, idx) => {
              const total = visibleChildren.length;
              return (
                <div
                  key={ch.id}
                  className="relative flex items-center pl-5 py-2"
                >
                  {total > 1 && idx === 0 && (
                    <div
                      style={{ top: "calc(50% - 0.75px)" }}
                      className="absolute left-0 bottom-0 w-[1.5px] bg-[#64748b]"
                    />
                  )}
                  {total > 1 && idx > 0 && idx < total - 1 && (
                    <div className="absolute left-0 top-0 bottom-0 w-[1.5px] bg-[#64748b]" />
                  )}
                  {total > 1 && idx === total - 1 && (
                    <div
                      style={{ bottom: "calc(50% - 0.75px)" }}
                      className="absolute left-0 top-0 w-[1.5px] bg-[#64748b]"
                    />
                  )}
                  <div className="absolute left-0 top-1/2 -translate-y-1/2 w-5 h-[1.5px] bg-[#64748b]" />
                  {renderOrgBranch(ch, depth + 1)}
                </div>
              );
            })}
          </div>
        )}
      </div>
    );
  };

  const registeredOrgNames = useMemo(
    () => getRegisteredOrgNames(orgNodes),
    [orgNodes]
  );

  const selectedNode = useMemo(
    () => visibleNodes.find((n) => n.id === selectedNodeId) || null,
    [visibleNodes, selectedNodeId]
  );

  // Flex 기준: 우측 드로어 상단 '소속 멤버'는 언제나 해당 조직의 직속 소속 멤버만 표시!
  const selectedDirectMembers = useMemo(() => {
    if (!selectedNode) return [];
    return directMembersByDept.get(selectedNode.name) || [];
  }, [selectedNode, directMembersByDept]);

  const selectedChildNodes = useMemo(() => {
    if (!selectedNode) return [];
    return childrenByParent.get(selectedNode.id) || [];
  }, [selectedNode, childrenByParent]);

  const selectedLeaderInfo = useMemo(() => {
    if (!selectedNode) {
      return { leader: null as HqMember | null, isInheritedSuperior: false };
    }
    return resolveEffectiveLeaderInfo(selectedNode);
  }, [selectedNode, resolveEffectiveLeaderInfo]);

  // [조직도 관리] 팀 구성원 분석 대상 멤버 (하위 포함 vs 소속 멤버)
  const analysisTargetMembers = useMemo(() => {
    if (!selectedNode) return [];
    return analysisIncludeSub
      ? collectSubtreeMembers(selectedNode)
      : selectedDirectMembers;
  }, [
    selectedNode,
    analysisIncludeSub,
    collectSubtreeMembers,
    selectedDirectMembers,
  ]);

  // 차원별(직무·직군·직책·직위·직급) 분포 집계
  const analysisBreakdown = useMemo(() => {
    const total = analysisTargetMembers.length;
    if (total === 0) return [];

    const jobGroups = companySettings?.extra_settings?.hr_job_groups || [];
    const counts = new Map<string, number>();

    analysisTargetMembers.forEach((m) => {
      let label = "";
      if (analysisDimension === "JOB") {
        label = String(m.job_description || "").trim();
        if (!label && (!selectedNode?.parent_id || m.rank_code === "CEO")) {
          label = m.rank_code === "CEO" ? "경영" : "";
        }
        if (!label) label = "직무 없음";
      } else if (analysisDimension === "JOB_GROUP") {
        const job = String(m.job_description || "").trim();
        const matchedGroup = job
          ? jobGroups.find((g) => (g.jobs || []).includes(job))
          : undefined;
        label =
          matchedGroup?.name ||
          (m.department && m.department !== "미지정"
            ? m.department
            : "직군 미지정");
      } else if (analysisDimension === "TITLE") {
        const asgTitle = (m.profile_extra?.org_assignments || []).find(
          (a) => a.title
        )?.title;
        label = String(asgTitle || (m.is_dept_head ? "팀장" : "")).trim() || "직책 없음";
      } else if (analysisDimension === "POSITION") {
        label = resolveMemberDisplayPosition(m) || "사원";
      } else {
        label = HQ_RANKS[m.rank_code]?.label || "사원";
      }
      counts.set(label, (counts.get(label) || 0) + 1);
    });

    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([label, cnt], idx) => ({
        label,
        count: cnt,
        pct: Math.round((cnt / total) * 100),
        color:
          label.includes("없음") || label.includes("미지정")
            ? "#4ade80"
            : CHART_DOT_COLORS[idx % CHART_DOT_COLORS.length],
      }));
  }, [
    analysisTargetMembers,
    analysisDimension,
    companySettings?.extra_settings?.hr_job_groups,
    selectedNode,
  ]);

  // 월별 구성원 현황 (최근 6개월: 추가 / 감소 / 총 인원)
  const monthlyHeadcountRows = useMemo(() => {
    if (!selectedNode) return [];
    const scopeNames = analysisIncludeSub
      ? collectSubtreeOrgNames(selectedNode)
      : new Set<string>([selectedNode.name]);
    const directIds = new Set(
      selectedDirectMembers.map((m) => m.instructor_id)
    );

    const allowGhost = isDevSuperAdmin && includeGhostInOrg;
    const eligiblePool = orgSourceMembers.filter((m) => {
      if (m.work_status === "가입대기") return false;
      if (!allowGhost && m.is_ghost) return false;
      if (
        !allowGhost &&
        m.rank_code === "SUPER_ADMIN" &&
        !ceoNamesFromSettings.includes((m.name || "").trim())
      ) {
        return false;
      }
      if (!analysisIncludeSub) {
        return directIds.has(m.instructor_id);
      }
      if (directIds.has(m.instructor_id)) return true;
      const pDept =
        m.rank_code === "CEO" && !m.department
          ? "대표"
          : (m.department || "").trim();
      if (pDept && scopeNames.has(pDept)) return true;
      return (m.profile_extra?.org_assignments || []).some(
        (a) => a.org_name && scopeNames.has(a.org_name.trim())
      );
    });

    const baseDate = new Date(`${asOfDate}T00:00:00`);
    const rows: Array<{
      monthLabel: string;
      added: number;
      removed: number;
      total: number;
    }> = [];

    for (let offset = 0; offset < 6; offset += 1) {
      const d = new Date(baseDate.getFullYear(), baseDate.getMonth() - offset, 1);
      const y = d.getFullYear();
      const m = d.getMonth() + 1;
      const ymPrefix = `${y}-${String(m).padStart(2, "0")}`;
      const lastDay = new Date(y, m, 0).getDate();
      const monthEndIso = `${ymPrefix}-${String(lastDay).padStart(2, "0")}`;

      let added = 0;
      let removed = 0;
      let total = 0;

      eligiblePool.forEach((mem) => {
        const hire = (mem.hire_date || "").slice(0, 10);
        const resign = (mem.resign_date || "").slice(0, 10);
        if (hire.startsWith(ymPrefix)) added += 1;
        if (mem.work_status === "퇴직" && resign.startsWith(ymPrefix)) {
          removed += 1;
        }
        const hiredByEnd = !hire || hire <= monthEndIso;
        const notResignedByEnd =
          mem.work_status !== "퇴직" || (resign && resign > monthEndIso);
        if (hiredByEnd && notResignedByEnd) {
          total += 1;
        }
      });

      rows.push({
        monthLabel: `${m}월`,
        added,
        removed,
        total,
      });
    }

    return rows;
  }, [
    selectedNode,
    analysisIncludeSub,
    collectSubtreeOrgNames,
    selectedDirectMembers,
    members,
    ceoNamesFromSettings,
    asOfDate,
  ]);

  const assignableLeaderPool = useMemo(() => {
    const q = leaderSearch.trim().toLowerCase();
    return snapshotMembers
      .filter((m) => m.work_status === "재직")
      .filter(
        (m) =>
          !q ||
          m.name.toLowerCase().includes(q) ||
          (m.department || "").toLowerCase().includes(q) ||
          (m.job_title || "").toLowerCase().includes(q)
      );
  }, [snapshotMembers, leaderSearch]);

  const activeProfileMember = useMemo(
    () =>
      orgSourceMembers.find((m) => m.instructor_id === profileTargetId) || null,
    [orgSourceMembers, profileTargetId]
  );

  const rightFloatingOffset = selectedNode
    ? manageMode
      ? "right-[380px]"
      : "right-[350px]"
    : "right-6";

  return (
    <>
      <div
        onClick={() => {
          if (openTool) setOpenTool(null);
          if (datePickerOpen) setDatePickerOpen(false);
          if (filterOpen) setFilterOpen(false);
          if (dimensionMenuOpen) setDimensionMenuOpen(false);
        }}
        className="flex-1 flex flex-col min-h-0 bg-white overflow-hidden relative"
      >
        {/* 상단 타이틀 & [조직도 | 조직도 관리] 전환 탭 */}
        <div className="px-8 py-4 border-b border-slate-100 flex items-center justify-between shrink-0 bg-white z-10">
          <div className="flex items-center gap-5">
            <button
              type="button"
              onClick={() => handleSwitchManageMode(false)}
              className={`text-[21px] font-extrabold tracking-tight pb-1 border-b-2 transition-colors ${
                !manageMode
                  ? "text-slate-900 border-slate-900"
                  : "text-slate-300 border-transparent hover:text-slate-500"
              }`}
            >
              조직도
            </button>

            {canManageOrg && (
              <button
                type="button"
                onClick={() => handleSwitchManageMode(true)}
                className={`text-[21px] font-extrabold tracking-tight pb-1 border-b-2 transition-colors flex items-center gap-2 ${
                  manageMode
                    ? "text-slate-900 border-[#00c458]"
                    : "text-slate-300 border-transparent hover:text-slate-500"
                }`}
              >
                <span>조직도 관리</span>
                {manageMode && (
                  <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-[#00a84b] text-[10px] font-extrabold">
                    HR 분석 · 개편 모드
                  </span>
                )}
              </button>
            )}
          </div>

          <div className="flex items-center gap-2">
            {searchOpen && (
              <input
                autoFocus
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="조직명 또는 구성원 이름 검색"
                className="px-3 py-1.5 rounded-lg border border-slate-200 text-xs focus:outline-none focus:border-[#00c458]"
              />
            )}
            <button
              type="button"
              onClick={() => {
                setSearchOpen((p) => !p);
                if (searchOpen) setSearchQuery("");
              }}
              className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-500 flex items-center justify-center text-sm"
              title="조직·구성원 검색"
            >
              🔍
            </button>

            {manageMode && canManageOrg && (
              <button
                type="button"
                onClick={() => setHistoryModalOpen(true)}
                className="px-3 py-1.5 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-extrabold text-slate-700 flex items-center gap-1.5"
              >
                <span>🗂️</span>
                <span>조직도 이력 · 개편</span>
              </button>
            )}
          </div>
        </div>

        {/* 도트 그리드 인터랙티브 조직도 캔버스 */}
        <div className="flex-1 relative min-h-0 overflow-hidden bg-[#fafbfc]">
          {/* 좌상단 플로팅 기준일 · 필터 */}
          <div
            data-floating-ui="true"
            className="absolute top-5 left-6 z-20 inline-flex items-center gap-2"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="relative">
              <button
                type="button"
                onClick={() => setDatePickerOpen((p) => !p)}
                className="px-3.5 py-1.5 rounded-full bg-white border border-slate-200 shadow-2xs hover:border-slate-300 text-xs text-slate-600 flex items-center gap-1.5"
              >
                <span>📅 기준일</span>
                <b className="text-slate-900">
                  {asOfDate === todayIso ? "오늘" : asOfDate}
                </b>
                <span className="text-[10px] text-slate-400">▾</span>
              </button>

              {datePickerOpen && (
                <div className="absolute left-0 top-full mt-1.5 p-3 bg-white rounded-2xl shadow-xl border border-slate-200 z-30 space-y-2 text-xs">
                  <div className="font-bold text-slate-700">
                    시점 기준 조직도 조회
                  </div>
                  <input
                    type="date"
                    value={asOfDate}
                    onChange={(e) => {
                      setAsOfDate(e.target.value || todayIso);
                      setDatePickerOpen(false);
                    }}
                    className="px-3 py-1.5 rounded-lg border border-slate-200 font-mono"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      setAsOfDate(todayIso);
                      setDatePickerOpen(false);
                    }}
                    className="w-full py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 font-bold text-slate-700"
                  >
                    오늘 기준으로 복원
                  </button>
                </div>
              )}
            </div>

            <div className="relative">
              <button
                type="button"
                onClick={() => setFilterOpen((p) => !p)}
                className="px-3.5 py-1.5 rounded-full bg-white border border-slate-200 shadow-2xs hover:border-slate-300 text-xs font-semibold text-slate-600 flex items-center gap-1"
              >
                <span>+ 필터 추가</span>
              </button>

              {filterOpen && (
                <div className="absolute left-0 top-full mt-1.5 w-[210px] p-3 bg-white rounded-2xl shadow-xl border border-slate-200 z-30 text-xs space-y-2">
                  <label className="flex items-center justify-between cursor-pointer">
                    <span className="font-semibold text-slate-700">
                      휴직자 포함 표시
                    </span>
                    <input
                      type="checkbox"
                      checked={includeOnLeave}
                      onChange={(e) => setIncludeOnLeave(e.target.checked)}
                      className="rounded border-slate-300"
                    />
                  </label>
                  {isDevSuperAdmin && (
                    <>
                      <label className="flex items-center justify-between cursor-pointer pt-1 border-t border-slate-100">
                        <span className="font-semibold text-purple-700">
                          숨김 조직 포함 표시
                        </span>
                        <input
                          type="checkbox"
                          checked={includeHiddenOrgs}
                          onChange={(e) =>
                            setIncludeHiddenOrgs(e.target.checked)
                          }
                          className="rounded border-slate-300"
                        />
                      </label>
                      <label className="flex items-center justify-between cursor-pointer">
                        <span className="font-semibold text-purple-700">
                          숨김(유령) 계정 포함
                        </span>
                        <input
                          type="checkbox"
                          checked={includeGhostInOrg}
                          onChange={(e) =>
                            setIncludeGhostInOrg(e.target.checked)
                          }
                          className="rounded border-slate-300"
                        />
                      </label>
                    </>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* 스크롤 & 드래그 가능한 캔버스 뷰포트 */}
          <div
            ref={viewportRef}
            onMouseDown={handleCanvasMouseDown}
            style={{
              backgroundImage: "radial-gradient(#d8dee6 1px, transparent 1px)",
              backgroundSize: "18px 18px",
            }}
            className={`w-full h-full overflow-auto custom-scroll ${
              isPanning ? "cursor-grabbing select-none" : "cursor-grab"
            }`}
          >
            <div className="w-max min-w-full min-h-full flex items-center justify-center px-14 py-14">
              <div
                style={{
                  width:
                    treeSize.width > 0
                      ? Math.ceil((treeSize.width * zoomPct) / 100)
                      : undefined,
                  height:
                    treeSize.height > 0
                      ? Math.ceil((treeSize.height * zoomPct) / 100)
                      : undefined,
                }}
                className="relative shrink-0"
              >
                <div
                  ref={treeRef}
                  style={{
                    transform: `scale(${zoomPct / 100})`,
                    transformOrigin: "top left",
                  }}
                  className={`w-max ${
                    direction === "DOWN"
                      ? "flex items-start gap-10"
                      : "flex flex-col gap-10"
                  }`}
                >
                  {rootNodes.map((rNode) => renderOrgBranch(rNode, 0))}
                </div>
              </div>
            </div>
          </div>

          {/* 우측 플로팅 도구 독: [조직도]는 '조직뷰'만, [조직도 관리]는 '트렌드 · 조직뷰 · 조직설정' 모두 제공 */}
          <div
            data-floating-ui="true"
            onClick={(e) => e.stopPropagation()}
            className={`absolute top-5 z-20 flex flex-col gap-2 transition-[right] duration-150 ${rightFloatingOffset}`}
          >
            {manageMode && (
              <div className="relative">
                <button
                  type="button"
                  onClick={() =>
                    setOpenTool(openTool === "TREND" ? null : "TREND")
                  }
                  className={`w-13 py-2.5 rounded-2xl border shadow-xs flex flex-col items-center gap-1 text-[10px] font-extrabold transition-colors ${
                    openTool === "TREND" || selectedTrends.length > 0
                      ? "bg-white border-blue-200 text-blue-600"
                      : "bg-white border-slate-200 text-slate-600 hover:bg-slate-50"
                  }`}
                >
                  <svg
                    width="16"
                    height="16"
                    viewBox="0 0 16 16"
                    fill="currentColor"
                  >
                    <rect x="2" y="9" width="2.4" height="5" rx="0.8" />
                    <rect x="6.8" y="5.5" width="2.4" height="8.5" rx="0.8" />
                    <rect x="11.6" y="2.5" width="2.4" height="11.5" rx="0.8" />
                  </svg>
                  <span>트렌드</span>
                </button>

                {openTool === "TREND" && (
                  <div className="absolute right-full mr-2.5 top-0 w-[205px] bg-white rounded-2xl shadow-2xl border border-slate-200/90 p-3.5 text-xs space-y-1.5">
                    <div className="px-1.5 pb-1 flex items-center gap-1 text-[11px] font-bold text-slate-400">
                      <span>트렌드 지표</span>
                    </div>
                    {(
                      [
                        ...(canViewSalaryTrend
                          ? [
                              {
                                key: "SALARY_SUM" as const,
                                label: "계약월급 총합",
                              },
                            ]
                          : []),
                        { key: "RETENTION" as const, label: "구성원 유지율" },
                        { key: "AVG_OT" as const, label: "평균 초과 근무" },
                        { key: "AVG_LEAVE" as const, label: "평균 휴가 사용" },
                      ] as const
                    ).map((tr) => {
                      const active = selectedTrends.includes(tr.key);
                      return (
                        <button
                          key={tr.key}
                          type="button"
                          onClick={() => toggleTrendMetric(tr.key)}
                          className="w-full py-2 px-2 rounded-xl hover:bg-slate-50 flex items-center justify-between text-left transition-colors"
                        >
                          <span className="font-bold text-slate-700">
                            {tr.label}
                          </span>
                          {active && (
                            <span className="text-[#00c458] font-extrabold">
                              ✓
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            <div className="relative">
              <button
                type="button"
                onClick={() => setOpenTool(openTool === "VIEW" ? null : "VIEW")}
                className={`w-13 py-2.5 rounded-2xl bg-white border shadow-xs flex flex-col items-center gap-1 text-[10px] font-extrabold transition-colors ${
                  openTool === "VIEW"
                    ? "border-blue-400 text-blue-600"
                    : "border-slate-200 text-slate-600 hover:bg-slate-50"
                }`}
              >
                <span className="text-sm">品</span>
                <span>조직뷰</span>
              </button>

              {openTool === "VIEW" && (
                <div className="absolute right-full mr-2.5 top-0 w-[210px] bg-white rounded-2xl shadow-2xl border border-slate-200 p-4 text-xs space-y-4">
                  <div>
                    <div className="text-[11px] font-bold text-slate-400 mb-2">
                      정렬 방식
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        onClick={() => setDirection("DOWN")}
                        className={`py-2.5 rounded-xl border flex flex-col items-center gap-1 font-bold ${
                          direction === "DOWN"
                            ? "border-blue-500 bg-blue-50/50 text-blue-600"
                            : "border-slate-200 text-slate-600"
                        }`}
                      >
                        <span>品</span>
                        <span className="text-[11px]">아래로</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setDirection("RIGHT")}
                        className={`py-2.5 rounded-xl border flex flex-col items-center gap-1 font-bold ${
                          direction === "RIGHT"
                            ? "border-blue-500 bg-blue-50/50 text-blue-600"
                            : "border-slate-200 text-slate-600"
                        }`}
                      >
                        <span>◫</span>
                        <span className="text-[11px]">옆으로</span>
                      </button>
                    </div>
                  </div>

                  <div>
                    <div className="text-[11px] font-bold text-slate-400 mb-1.5">
                      구성원 숫자 표기
                    </div>
                    <button
                      type="button"
                      onClick={() => setCountMode("INCLUDE_SUB")}
                      className="w-full py-1.5 flex items-center justify-between font-bold text-slate-800"
                    >
                      <span>하위 조직 포함</span>
                      {countMode === "INCLUDE_SUB" && (
                        <span className="text-[#00c458]">✓</span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setCountMode("DIRECT_ONLY")}
                      className="w-full py-1.5 flex items-center justify-between font-bold text-slate-800"
                    >
                      <span>직속 조직만</span>
                      {countMode === "DIRECT_ONLY" && (
                        <span className="text-[#00c458]">✓</span>
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>

            {manageMode && canManageOrg && (
              <button
                type="button"
                onClick={() => setHistoryModalOpen(true)}
                className="w-13 py-2.5 rounded-2xl bg-white border border-slate-200 hover:bg-slate-50 shadow-xs flex flex-col items-center gap-1 text-[10px] font-extrabold text-slate-600"
              >
                <span className="text-sm">⚙️</span>
                <span>조직설정</span>
              </button>
            )}
          </div>

          {/* 우하단 컨트롤 바 (조직 접기/펼치기 · 화면에 맞추기 · 줌 배율) */}
          <div
            data-floating-ui="true"
            onClick={(e) => e.stopPropagation()}
            className={`absolute bottom-6 z-20 flex items-center gap-1.5 transition-[right] duration-150 ${rightFloatingOffset}`}
          >
            <button
              type="button"
              disabled={collapsibleNodeIds.length === 0}
              onClick={handleToggleCollapseAll}
              title={hasExpandedBranches ? "조직 접기" : "조직 펼치기"}
              className="w-9 h-9 rounded-xl bg-white border border-slate-200/90 shadow-xs hover:bg-slate-50 disabled:opacity-40 text-slate-600 flex items-center justify-center text-xs font-bold"
            >
              {hasExpandedBranches ? "⤡" : "⤢"}
            </button>

            <button
              type="button"
              onClick={() => fitToScreen(true)}
              title="화면에 맞추기"
              className="w-9 h-9 rounded-xl bg-white border border-slate-200/90 shadow-xs hover:bg-slate-50 text-slate-600 flex items-center justify-center text-xs font-bold"
            >
              ⛶
            </button>

            <div className="h-9 rounded-xl bg-white border border-slate-200/90 shadow-xs flex items-center divide-x divide-slate-100 text-xs font-bold text-slate-700">
              <button
                type="button"
                disabled={zoomPct <= 20}
                onClick={() => {
                  userTouchedZoomRef.current = true;
                  setZoomPct((z) => Math.max(20, z - 10));
                }}
                className="w-8 h-full rounded-l-xl flex items-center justify-center text-slate-500 hover:bg-slate-50 disabled:opacity-35"
              >
                −
              </button>
              <button
                type="button"
                onClick={() => {
                  userTouchedZoomRef.current = true;
                  pendingCenterScrollRef.current = true;
                  setZoomPct(100);
                  requestAnimationFrame(() => centerCanvasScroll());
                }}
                className="min-w-[56px] h-full px-2.5 flex items-center justify-center text-[12px] font-semibold text-slate-700 hover:bg-slate-50 tabular-nums"
              >
                {zoomPct} %
              </button>
              <button
                type="button"
                disabled={zoomPct >= 150}
                onClick={() => {
                  userTouchedZoomRef.current = true;
                  setZoomPct((z) => Math.min(150, z + 10));
                }}
                className="w-8 h-full rounded-r-xl flex items-center justify-center text-slate-500 hover:bg-slate-50 disabled:opacity-35"
              >
                +
              </button>
            </div>
          </div>
        </div>

        {/* ====================================================================
            우측 상세 드로어:
            - [조직도] 모드: 깔끔한 전사 구성원/조직장/하위조직 열람 드로어
            - [조직도 관리] 모드: Flex 스타일 조직 소개 인라인 편집 + 조직장 지정 + 팀 구성원 분석 + 월별 구성원 현황
           ==================================================================== */}
        {selectedNode && !manageMode && (
          <div className="absolute inset-y-0 right-0 w-[330px] bg-white border-l border-slate-200 shadow-2xl z-30 flex flex-col">
            <div className="px-5 py-4 border-b border-slate-100 flex items-start justify-between gap-2">
              <div>
                <h3 className="text-base font-extrabold text-slate-900">
                  {selectedNode.name}
                </h3>
                {selectedNode.description && (
                  <p className="text-xs text-slate-500 mt-1">
                    {selectedNode.description}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setSelectedNodeId(null)}
                className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-400 flex items-center justify-center font-bold"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll p-5 space-y-5">
              {/* 조직장 정보 */}
              {selectedLeaderInfo.leader && (
                <div className="space-y-2">
                  <div className="text-xs font-extrabold text-slate-700">
                    조직장 정보
                  </div>
                  <div
                    onClick={() =>
                      setProfileTargetId(
                        selectedLeaderInfo.leader!.instructor_id
                      )
                    }
                    className="p-3 rounded-xl border border-slate-200/80 hover:border-blue-400 flex items-center justify-between cursor-pointer transition-colors"
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      {selectedLeaderInfo.isInheritedSuperior ? (
                        <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 text-[10px] font-extrabold shrink-0">
                          1차
                        </span>
                      ) : (
                        <span
                          style={{
                            backgroundColor: avatarColor(
                              selectedLeaderInfo.leader.name
                            ),
                          }}
                          className="w-7 h-7 rounded-full text-white text-[10px] font-extrabold flex items-center justify-center shrink-0"
                        >
                          {shortAvatarText(selectedLeaderInfo.leader.name)}
                        </span>
                      )}
                      <span className="text-xs font-extrabold text-slate-900 truncate">
                        {selectedLeaderInfo.leader.name}
                      </span>
                    </div>
                    <span className="text-[11px] font-semibold text-slate-400 shrink-0">
                      {resolveMemberDisplayPosition(selectedLeaderInfo.leader)}
                    </span>
                  </div>
                </div>
              )}

              {/* 직속 소속 멤버 */}
              <div className="space-y-2">
                <div className="text-xs font-extrabold text-slate-700">
                  소속 멤버{" "}
                  <span className="text-blue-600">
                    {selectedDirectMembers.length}
                  </span>
                </div>

                {selectedDirectMembers.length === 0 ? (
                  <div className="py-8 text-center text-xs text-slate-400 bg-slate-50 rounded-xl">
                    직속 배정된 구성원이 없습니다.
                  </div>
                ) : (
                  <div className="space-y-1.5">
                    {selectedDirectMembers.map((m) => {
                      const isNodeDirectLeader =
                        !selectedLeaderInfo.isInheritedSuperior &&
                        selectedLeaderInfo.leader?.instructor_id ===
                          m.instructor_id;
                      const roleOrJob = [
                        isNodeDirectLeader ? "조직장" : "",
                        m.job_description || resolveMemberDisplayPosition(m),
                      ]
                        .filter(Boolean)
                        .join(" · ");

                      return (
                        <div
                          key={m.instructor_id}
                          onClick={() => setProfileTargetId(m.instructor_id)}
                          className="p-2.5 rounded-xl hover:bg-slate-50 flex items-center justify-between gap-2.5 cursor-pointer transition-colors"
                        >
                          <div className="flex items-center gap-2.5 min-w-0">
                            <span
                              style={{ backgroundColor: avatarColor(m.name) }}
                              className="w-8 h-8 rounded-full text-white text-[10px] font-extrabold flex items-center justify-center shrink-0"
                            >
                              {shortAvatarText(m.name)}
                            </span>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="text-xs font-extrabold text-slate-900">
                                  {m.name}
                                </span>
                                {roleOrJob && (
                                  <span className="text-[11px] text-slate-400 truncate">
                                    {roleOrJob}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                          <span className="text-slate-300 text-xs">›</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 하위 조직 바로가기 */}
              {selectedChildNodes.length > 0 && (
                <div className="space-y-2 pt-3 border-t border-slate-100">
                  <div className="text-xs font-extrabold text-slate-700">
                    하위 조직{" "}
                    <span className="text-slate-400">
                      {selectedChildNodes.length}
                    </span>
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    {selectedChildNodes.map((ch) => {
                      const cnt = collectSubtreeMembers(ch).length;
                      return (
                        <button
                          key={ch.id}
                          type="button"
                          onClick={() => setSelectedNodeId(ch.id)}
                          className="px-3 py-2 rounded-xl border border-slate-200 hover:border-blue-400 bg-slate-50/60 flex items-center justify-between text-xs font-bold text-slate-700"
                        >
                          <span className="truncate">{ch.name}</span>
                          <span className="text-[11px] text-slate-400 shrink-0">
                            {cnt}명 ›
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* [조직도 관리] 전용 Flex 스타일 우측 분석·편집 드로어 */}
        {selectedNode && manageMode && (
          <div
            onClick={(e) => e.stopPropagation()}
            className="absolute inset-y-0 right-0 w-[360px] bg-white border-l border-slate-200 shadow-2xl z-30 flex flex-col overflow-hidden"
          >
            {/* 우상단 설정 · 닫기 아이콘 바 */}
            <div className="px-5 pt-4 pb-1 flex items-center justify-end gap-1.5 shrink-0">
              <button
                type="button"
                onClick={() => setHistoryModalOpen(true)}
                className="w-7 h-7 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-500 flex items-center justify-center text-xs"
                title="조직도 이력 · 구조 설정"
              >
                ⚙️
              </button>
              <button
                type="button"
                onClick={() => setSelectedNodeId(null)}
                className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-400 flex items-center justify-center text-xs font-bold"
                title="패널 닫기"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll px-6 pb-8 space-y-6">
              {/* 1. 조직명 + 인라인 팀 소개 편집 */}
              <div>
                <h2 className="text-[20px] font-extrabold text-slate-900 tracking-tight">
                  {selectedNode.name}
                </h2>
                {editingDescNodeId === selectedNode.id ? (
                  <input
                    autoFocus
                    value={descDraft}
                    onChange={(e) => setDescDraft(e.target.value)}
                    onBlur={() =>
                      void handleSaveNodeDescription(selectedNode, descDraft)
                    }
                    onKeyDown={(e) => {
                      if (e.key === "Enter") {
                        void handleSaveNodeDescription(selectedNode, descDraft);
                      } else if (e.key === "Escape") {
                        setEditingDescNodeId(null);
                      }
                    }}
                    placeholder="우리 팀을 소개해보세요."
                    className="mt-1.5 w-full px-2.5 py-1.5 rounded-lg border border-[#00c458] text-xs text-slate-700 outline-none"
                  />
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      setEditingDescNodeId(selectedNode.id);
                      setDescDraft(selectedNode.description || "");
                    }}
                    className="mt-1 text-xs text-slate-400 hover:text-slate-600 text-left block w-full"
                  >
                    {selectedNode.description || "우리 팀을 소개해보세요."}
                  </button>
                )}
              </div>

              {/* 2. 소속 멤버 (해당 조직 직속 멤버만 표시 — Flex 동일) */}
              <div className="space-y-2.5">
                <div className="text-xs font-extrabold text-slate-800">
                  소속 멤버{" "}
                  <span className="text-blue-600">
                    {selectedDirectMembers.length}
                  </span>
                </div>

                {selectedDirectMembers.length === 0 ? (
                  <div className="py-4 text-xs text-slate-400">
                    직속 배정된 멤버가 없습니다.
                  </div>
                ) : (
                  <div className="space-y-2">
                    {selectedDirectMembers.map((m) => {
                      const isDirectLeader =
                        !selectedLeaderInfo.isInheritedSuperior &&
                        selectedLeaderInfo.leader?.instructor_id ===
                          m.instructor_id;
                      const metaLabel = [
                        isDirectLeader ? "조직장" : "",
                        m.job_description ||
                          (!selectedNode.parent_id && m.rank_code === "CEO"
                            ? "경영"
                            : ""),
                      ]
                        .filter(Boolean)
                        .join(" · ");

                      return (
                        <div
                          key={m.instructor_id}
                          onClick={() => setProfileTargetId(m.instructor_id)}
                          className="py-1 flex items-center gap-2.5 cursor-pointer group"
                        >
                          <span
                            style={{ backgroundColor: avatarColor(m.name) }}
                            className="w-7 h-7 rounded-full text-white text-[10px] font-extrabold flex items-center justify-center shrink-0"
                          >
                            {shortAvatarText(m.name)}
                          </span>
                          <div className="min-w-0 flex items-center gap-1.5 text-xs">
                            <span className="font-bold text-slate-900 group-hover:text-blue-600 transition-colors">
                              {m.name}
                            </span>
                            {metaLabel && (
                              <span className="text-[11px] text-slate-400 truncate">
                                {metaLabel}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 3. 조직장 정보 + 원클릭 조직장/대표 지정 버튼 */}
              <div className="pt-4 border-t border-slate-100 space-y-2.5 relative">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-extrabold text-slate-800">
                    조직장 정보
                  </span>
                  <button
                    type="button"
                    onClick={() => setLeaderPickerOpen((p) => !p)}
                    className="w-7 h-7 rounded-lg border border-slate-200 hover:bg-slate-50 text-slate-600 flex items-center justify-center text-xs"
                    title={
                      !selectedNode.parent_id
                        ? "대표자 지정 · 변경"
                        : `${selectedNode.name} 조직장 지정 · 변경`
                    }
                  >
                    👤
                  </button>
                </div>

                {selectedLeaderInfo.leader ? (
                  <div
                    onClick={() =>
                      setProfileTargetId(
                        selectedLeaderInfo.leader!.instructor_id
                      )
                    }
                    className="py-1 flex items-center justify-between cursor-pointer group"
                  >
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 text-[10px] font-extrabold shrink-0">
                        1차
                      </span>
                      <span className="text-xs font-bold text-slate-800 group-hover:text-blue-600 truncate">
                        {selectedLeaderInfo.leader.name}
                      </span>
                    </div>
                    <span className="text-[11px] text-slate-400 font-medium shrink-0">
                      {!selectedNode.parent_id ||
                      selectedLeaderInfo.isInheritedSuperior
                        ? "대표"
                        : resolveMemberDisplayPosition(
                            selectedLeaderInfo.leader
                          )}
                    </span>
                  </div>
                ) : (
                  <div className="text-xs text-slate-400 flex items-center justify-between">
                    <span>지정된 조직장이 없습니다.</span>
                    <button
                      type="button"
                      onClick={() => setLeaderPickerOpen(true)}
                      className="text-blue-600 font-bold hover:underline"
                    >
                      + 지정하기
                    </button>
                  </div>
                )}

                {leaderPickerOpen && (
                  <div className="p-3 rounded-2xl bg-slate-50 border border-slate-200 space-y-2 text-xs shadow-sm">
                    <div className="flex items-center justify-between">
                      <span className="font-extrabold text-slate-800">
                        {!selectedNode.parent_id
                          ? "👑 대표 칸 대표자 지정"
                          : `[${selectedNode.name}] 조직장 지정`}
                      </span>
                      {!selectedLeaderInfo.isInheritedSuperior &&
                        selectedLeaderInfo.leader && (
                          <button
                            type="button"
                            disabled={savingLeader}
                            onClick={() =>
                              void handleAssignNodeLeader(selectedNode, null)
                            }
                            className="text-[11px] font-bold text-rose-500 hover:underline"
                          >
                            지정 해제
                          </button>
                        )}
                    </div>
                    <input
                      value={leaderSearch}
                      onChange={(e) => setLeaderSearch(e.target.value)}
                      placeholder="구성원 이름 검색..."
                      className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs outline-none focus:border-[#00c458]"
                    />
                    <div className="max-h-44 overflow-y-auto custom-scroll divide-y divide-slate-100 bg-white rounded-xl border border-slate-200">
                      {assignableLeaderPool.map((cand) => {
                        const isCurrentDirect =
                          !selectedLeaderInfo.isInheritedSuperior &&
                          selectedLeaderInfo.leader?.instructor_id ===
                            cand.instructor_id;
                        return (
                          <button
                            key={cand.instructor_id}
                            type="button"
                            disabled={savingLeader}
                            onClick={() =>
                              void handleAssignNodeLeader(selectedNode, cand)
                            }
                            className="w-full px-3 py-2 flex items-center justify-between hover:bg-emerald-50/50 text-left disabled:opacity-50"
                          >
                            <div>
                              <span className="font-bold text-slate-900">
                                {cand.name}
                              </span>
                              <span className="text-[11px] text-slate-400 ml-1.5">
                                {cand.department} ·{" "}
                                {resolveMemberDisplayPosition(cand)}
                              </span>
                            </div>
                            {isCurrentDirect && (
                              <span className="text-[#00c458] font-extrabold">
                                ✓
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* 4. 팀 구성원 분석 (하위 포함 / 소속 멤버 + 직무·직군·직책·직위·직급 도넛 지표) */}
              <div className="pt-4 border-t border-slate-100 space-y-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-extrabold text-slate-800">
                    팀 구성원 분석
                  </span>
                  <div className="inline-flex rounded-lg bg-slate-100 p-0.5 text-[11px] font-bold">
                    <button
                      type="button"
                      onClick={() => setAnalysisIncludeSub(true)}
                      className={`px-2 py-1 rounded-md transition-colors ${
                        analysisIncludeSub
                          ? "bg-white text-slate-900 shadow-2xs"
                          : "text-slate-500"
                      }`}
                    >
                      하위 포함
                    </button>
                    <button
                      type="button"
                      onClick={() => setAnalysisIncludeSub(false)}
                      className={`px-2 py-1 rounded-md transition-colors ${
                        !analysisIncludeSub
                          ? "bg-white text-slate-900 shadow-2xs"
                          : "text-slate-500"
                      }`}
                    >
                      소속 멤버
                    </button>
                  </div>
                </div>

                <div className="flex items-center justify-between relative">
                  <div className="text-base font-extrabold text-slate-900">
                    {analysisTargetMembers.length}명
                  </div>

                  <div className="relative">
                    <button
                      type="button"
                      onClick={() => setDimensionMenuOpen((p) => !p)}
                      className="px-2.5 py-1 rounded-lg hover:bg-slate-100 text-xs font-bold text-slate-600 flex items-center gap-1"
                    >
                      <span>
                        {ANALYSIS_DIMENSION_LABELS[analysisDimension]}
                      </span>
                      <span className="text-[10px] text-slate-400">⇅</span>
                    </button>

                    {dimensionMenuOpen && (
                      <div className="absolute right-0 top-full mt-1 w-32 bg-white rounded-xl shadow-xl border border-slate-200 py-1.5 z-40 text-xs">
                        {(
                          Object.keys(
                            ANALYSIS_DIMENSION_LABELS
                          ) as AnalysisDimension[]
                        ).map((dimKey) => (
                          <button
                            key={dimKey}
                            type="button"
                            onClick={() => {
                              setAnalysisDimension(dimKey);
                              setDimensionMenuOpen(false);
                            }}
                            className="w-full px-3 py-1.5 hover:bg-slate-50 flex items-center justify-between font-semibold text-slate-700"
                          >
                            <span>{ANALYSIS_DIMENSION_LABELS[dimKey]}</span>
                            {analysisDimension === dimKey && (
                              <span className="text-[#00c458] font-extrabold">
                                ✓
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                </div>

                {analysisBreakdown.length === 0 ? (
                  <div className="py-3 text-xs text-slate-400">
                    분석 대상 구성원이 없습니다.
                  </div>
                ) : (
                  <div className="space-y-2 pt-1">
                    {analysisBreakdown.map((row) => (
                      <div
                        key={row.label}
                        className="flex items-center justify-between text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span
                            style={{ backgroundColor: row.color }}
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                          />
                          <span className="text-slate-700 font-medium truncate">
                            {row.label}
                          </span>
                        </div>
                        <div className="flex items-center gap-2.5 shrink-0 tabular-nums">
                          <MiniDonutRing pct={row.pct} color={row.color} />
                          <span className="w-8 text-right text-slate-500 font-semibold">
                            {row.pct}%
                          </span>
                          <span className="w-7 text-right text-slate-800 font-bold">
                            {row.count}명
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* 5. 월별 구성원 현황 (최근 6개월 추가 · 감소 · 총 인원) */}
              <div className="pt-4 border-t border-slate-100 space-y-2.5">
                <div className="text-[11px] font-bold text-slate-400">
                  월별 구성원 현황
                </div>

                <table className="w-full text-[11px] tabular-nums">
                  <thead>
                    <tr className="bg-slate-50 text-slate-400 font-semibold">
                      <th className="py-1.5 px-2 text-left rounded-l-lg">
                        기간
                      </th>
                      <th className="py-1.5 px-2 text-center">추가</th>
                      <th className="py-1.5 px-2 text-center">감소</th>
                      <th className="py-1.5 px-2 text-right rounded-r-lg">
                        총 인원
                      </th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-50">
                    {monthlyHeadcountRows.map((r) => (
                      <tr key={r.monthLabel} className="text-slate-600">
                        <td className="py-2 px-2 font-medium">
                          {r.monthLabel}
                        </td>
                        <td className="py-2 px-2 text-center font-bold text-blue-600">
                          {r.added > 0 ? `+${r.added}` : "-"}
                        </td>
                        <td className="py-2 px-2 text-center font-bold text-rose-500">
                          {r.removed > 0 ? `-${r.removed}` : "-"}
                        </td>
                        <td className="py-2 px-2 text-right font-semibold text-slate-800">
                          {r.total}명
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 1단계: Flex 스타일 3단 [조직도 이력] 모달 */}
      <HqOrgChartHistoryModal
        isOpen={historyModalOpen}
        companyName={companySettings?.company_name || "우리 회사"}
        foundedDate={companySettings?.founded_date}
        currentNodes={orgNodes}
        currentEffectiveDate={
          companySettings?.extra_settings?.org_chart_effective_date
        }
        currentMemo={companySettings?.extra_settings?.org_chart_memo}
        historyItems={companySettings?.extra_settings?.org_chart_history || []}
        onClose={() => setHistoryModalOpen(false)}
        onOpenEditor={(seed) => {
          setHistoryModalOpen(false);
          setEditorSeedNodes(seed || orgNodes);
          setOrgModalOpen(true);
        }}
        onRestoreSnapshot={async (snap) => {
          await handleSaveOrgSettings({
            nodes: snap.nodes,
            effectiveDate: todayIso,
            memo: `이전 조직도 복원 (${snap.effective_date})`,
            renameMap: {},
          });
        }}
      />

      {/* 2단계: 드래그앤드롭 조직도 편집 모달 */}
      <HqOrgChartSettingsModal
        isOpen={orgModalOpen}
        initialNodes={editorSeedNodes || orgNodes}
        initialEffectiveDate={
          companySettings?.extra_settings?.org_chart_effective_date
        }
        initialMemo={companySettings?.extra_settings?.org_chart_memo}
        members={members}
        saving={savingOrg}
        onClose={() => {
          setOrgModalOpen(false);
          setEditorSeedNodes(null);
        }}
        onSave={handleSaveOrgSettings}
      />

      {/* 구성원 프로필 모달 */}
      <HqMemberProfileModal
        isOpen={Boolean(activeProfileMember)}
        member={activeProfileMember}
        meId={instId}
        isHrManager={isHrManager}
        existingDepartments={registeredOrgNames}
        onClose={() => setProfileTargetId(null)}
        onSaved={refreshMembers}
      />
    </>
  );
}

export default function HqOrgChartPage() {
  return (
    <Suspense
      fallback={
        <div className="p-10 text-center text-xs font-bold text-slate-400">
          조직도를 불러오는 중입니다...
        </div>
      }
    >
      <HqOrgChartWorkspace />
    </Suspense>
  );
}
