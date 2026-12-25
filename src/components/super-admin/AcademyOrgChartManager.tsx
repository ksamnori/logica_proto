// src/components/super-admin/AcademyOrgChartManager.tsx
"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  type AcademyOrgChart,
  type AcademyOrgNode,
  type AcademyOrgStaff,
  collectOrgSubtreeIds,
  groupOrgChildren,
  MAX_ORG_NAME_LENGTH,
} from "@/lib/academyOrgChart";
import { hqFetch } from "@/lib/hq/clientApi";

interface OrgChartData {
  tenants: { tenant_id: string; name: string }[];
  tenantId: string | null;
  chart: AcademyOrgChart | null;
  staff: AcademyOrgStaff[];
}

interface Props {
  isSuperAdmin: boolean;
  onDirtyChange: (dirty: boolean) => void;
}

const DISCARD_MESSAGE =
  "저장하지 않은 조직도 변경 내용이 있습니다. 저장하지 않고 이동할까요?";

const newNode = (
  name: string,
  parentId: string | null,
  memberIds: string[] = [],
  leaderId: string | null = null
): AcademyOrgNode => ({
  id: `org-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
  name,
  parent_id: parentId,
  leader_id: leaderId,
  member_ids: memberIds,
});

/** 직급을 기준으로 원장실 아래에 행정실·강사팀·조교팀을 둔 기본 조직도 초안 */
function buildStarterNodes(staff: AcademyOrgStaff[]): AcademyOrgNode[] {
  const visible = staff.filter((s) => !s.hidden_in_messenger);
  const idsOf = (test: (pos: string) => boolean) =>
    visible.filter((s) => test(s.position)).map((s) => s.instructor_id);

  const heads = idsOf((p) => p.includes("원장"));
  const principal = visible.find(
    (s) => s.position.includes("원장") && !s.position.includes("부원장")
  );
  const root = newNode("원장실", null, heads, principal?.instructor_id || null);
  return [
    root,
    newNode("행정실", root.id, idsOf((p) => p.includes("실장"))),
    newNode("강사팀", root.id, idsOf((p) => p.includes("강사"))),
    newNode("조교팀", root.id, idsOf((p) => p.includes("조교"))),
  ];
}

export default function AcademyOrgChartManager({
  isSuperAdmin,
  onDirtyChange,
}: Props) {
  const [data, setData] = useState<OrgChartData | null>(null);
  const [nodes, setNodes] = useState<AcademyOrgNode[]>([]);
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [savedNotice, setSavedNotice] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [staffQuery, setStaffQuery] = useState("");
  const [onlyUnassigned, setOnlyUnassigned] = useState(false);

  const fetchChart = useCallback(async (tenantId?: string) => {
    try {
      const res = await hqFetch<{ data: OrgChartData }>(
        `/api/academy-org-chart${
          tenantId ? `?tenant_id=${encodeURIComponent(tenantId)}` : ""
        }`
      );
      const loaded = res.data.chart?.nodes || [];
      setData(res.data);
      setNodes(loaded);
      setSelectedId(loaded[0]?.id || null);
      setDirty(false);
      setStaffQuery("");
      setOnlyUnassigned(false);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "조직도를 불러오지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void (async () => {
      await fetchChart();
    })();
  }, [fetchChart]);

  useEffect(() => {
    onDirtyChange(dirty);
    if (!dirty) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, onDirtyChange]);

  const childrenMap = useMemo(() => groupOrgChildren(nodes), [nodes]);
  const staffById = useMemo(
    () => new Map((data?.staff || []).map((s) => [s.instructor_id, s])),
    [data]
  );
  const deptNamesByStaff = useMemo(() => {
    const map = new Map<string, string[]>();
    nodes.forEach((n) =>
      n.member_ids.forEach((id) =>
        map.set(id, [...(map.get(id) || []), n.name])
      )
    );
    return map;
  }, [nodes]);

  const flatTree = useMemo(() => {
    const rows: { node: AcademyOrgNode; depth: number }[] = [];
    const walk = (parentId: string | null, depth: number) =>
      (childrenMap.get(parentId) || []).forEach((node) => {
        rows.push({ node, depth });
        walk(node.id, depth + 1);
      });
    walk(null, 0);
    return rows;
  }, [childrenMap]);

  const selected = nodes.find((n) => n.id === selectedId) || null;
  const selectedSubtree = useMemo(
    () =>
      selectedId ? collectOrgSubtreeIds(nodes, selectedId) : new Set<string>(),
    [nodes, selectedId]
  );
  const unassignedCount = (data?.staff || []).filter(
    (s) => !deptNamesByStaff.has(s.instructor_id)
  ).length;

  const change = (next: AcademyOrgNode[]) => {
    setNodes(next);
    setDirty(true);
    setSavedNotice(false);
  };
  const patchNode = (id: string, patch: Partial<AcademyOrgNode>) =>
    change(nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)));

  const addNode = (parentId: string | null) => {
    const node = newNode("새 부서", parentId);
    change([...nodes, node]);
    setSelectedId(node.id);
  };

  const moveNode = (node: AcademyOrgNode, delta: -1 | 1) => {
    const siblings = childrenMap.get(node.parent_id) || [];
    const target = siblings[siblings.indexOf(node) + delta];
    if (!target) return;
    change(
      nodes.map((n) => (n === node ? target : n === target ? node : n))
    );
  };

  const removeNode = (node: AcademyOrgNode) => {
    const ids = collectOrgSubtreeIds(nodes, node.id);
    const subCount = ids.size - 1;
    if (
      !confirm(
        `[${node.name}] 부서를 삭제할까요?${
          subCount > 0 ? `\n하위 부서 ${subCount}개도 함께 삭제됩니다.` : ""
        }\n구성원 계정은 삭제되지 않고 '조직 미배정'으로 바뀝니다.`
      )
    )
      return;
    change(nodes.filter((n) => !ids.has(n.id)));
    setSelectedId(node.parent_id);
  };

  const addMember = (node: AcademyOrgNode, id: string) =>
    patchNode(node.id, { member_ids: [...node.member_ids, id] });

  const removeMember = (node: AcademyOrgNode, id: string) =>
    patchNode(node.id, {
      member_ids: node.member_ids.filter((x) => x !== id),
      leader_id: node.leader_id === id ? null : node.leader_id,
    });

  const moveMemberHere = (node: AcademyOrgNode, id: string) =>
    change(
      nodes.map((n) =>
        n.id === node.id
          ? { ...n, member_ids: [...n.member_ids, id] }
          : {
              ...n,
              member_ids: n.member_ids.filter((x) => x !== id),
              leader_id: n.leader_id === id ? null : n.leader_id,
            }
      )
    );

  const save = async () => {
    if (!data?.tenantId) return;
    if (nodes.some((n) => !n.name.trim())) {
      setError("이름이 비어 있는 부서가 있습니다.");
      return;
    }
    setSaving(true);
    setError("");
    try {
      const res = await hqFetch<{ data: { chart: AcademyOrgChart } }>(
        "/api/academy-org-chart",
        {
          method: "POST",
          body: {
            tenant_id: data.tenantId,
            base_updated_at: data.chart?.updated_at || null,
            nodes,
          },
        }
      );
      setData({ ...data, chart: res.data.chart });
      setNodes(res.data.chart.nodes);
      setDirty(false);
      setSavedNotice(true);
    } catch (e: unknown) {
      setError(e instanceof Error ? e.message : "저장하지 못했습니다.");
    } finally {
      setSaving(false);
    }
  };

  const reload = (tenantId?: string) => {
    if (dirty && !confirm(DISCARD_MESSAGE)) return;
    setLoading(true);
    setError("");
    setSavedNotice(false);
    void fetchChart(tenantId);
  };

  const q = staffQuery.trim().toLowerCase();
  const candidates = selected
    ? (data?.staff || []).filter(
        (s) =>
          !selected.member_ids.includes(s.instructor_id) &&
          (!onlyUnassigned || !deptNamesByStaff.has(s.instructor_id)) &&
          (!q ||
            s.name.toLowerCase().includes(q) ||
            s.position.toLowerCase().includes(q))
      )
    : [];

  const tenantName =
    data?.tenants.find((t) => t.tenant_id === data.tenantId)?.name || "";
  const savedAt = data?.chart?.updated_at;

  const hiddenBadge = (
    <span
      title="IT전략팀·최고관리자·유령 계정은 일반 구성원의 메신저 조직도에 표시되지 않습니다."
      className="px-1.5 py-0.5 rounded bg-slate-200 text-slate-600 text-[10px] font-bold shrink-0"
    >
      메신저 비노출
    </span>
  );
  const smallBtn =
    "px-2 py-1 bg-white border border-slate-300 text-slate-600 rounded text-xs font-bold hover:bg-slate-50 disabled:opacity-30 disabled:cursor-not-allowed shrink-0";

  return (
    <div className="bg-white p-6 rounded-xl shadow-sm border border-slate-200 space-y-4">
      <div className="flex flex-wrap justify-between items-center gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <h2 className="text-xl font-bold text-slate-800">조직도 관리</h2>
          {isSuperAdmin && data && data.tenants.length > 0 ? (
            <select
              aria-label="조직도를 관리할 지점"
              value={data.tenantId || ""}
              disabled={loading || saving}
              onChange={(e) => reload(e.target.value)}
              className="px-3 py-1.5 border border-slate-300 rounded-lg text-sm font-bold text-slate-700 bg-slate-50 focus:outline-none focus:ring-2 focus:ring-[#002864]"
            >
              {data.tenants.map((t) => (
                <option key={t.tenant_id} value={t.tenant_id}>
                  {t.name}
                </option>
              ))}
            </select>
          ) : (
            tenantName && (
              <span className="px-3 py-1.5 border border-blue-200 rounded-lg text-sm font-bold text-[#002864] bg-blue-50">
                🏢 {tenantName} 전용
              </span>
            )
          )}
          {isSuperAdmin && (
            <a
              href="/hq/org-chart"
              className="text-xs font-bold text-slate-500 underline hover:text-[#002864]"
            >
              본사 조직도는 본부 포털에서 관리 →
            </a>
          )}
        </div>
        <div className="flex items-center gap-2">
          <button
            onClick={() => reload(data?.tenantId || undefined)}
            disabled={loading || saving}
            className="bg-slate-100 hover:bg-slate-200 text-slate-700 px-4 py-2 rounded-lg font-bold text-sm disabled:opacity-50"
          >
            {dirty ? "변경 취소" : "새로고침 ↻"}
          </button>
          <button
            onClick={() => void save()}
            disabled={!dirty || saving || loading}
            className="bg-[#002864] hover:bg-blue-900 text-white px-5 py-2 rounded-lg font-bold text-sm disabled:bg-slate-300"
          >
            {saving ? "저장 중..." : "조직도 저장"}
          </button>
        </div>
      </div>

      <p className="text-xs font-bold text-slate-500">
        저장한 조직도는 학원과 본부 메신저의 조직도에 그대로 표시됩니다. 부서를
        모두 지우고 저장하면 기존 방식(부서명 기준 목록)으로 돌아갑니다.
        {savedAt && (
          <span className="ml-2 text-slate-400">
            마지막 저장: {new Date(savedAt).toLocaleString("ko-KR")} (
            {data?.chart?.updated_by})
          </span>
        )}
      </p>

      {error && (
        <div
          role="alert"
          className="p-3 bg-rose-50 border border-rose-200 rounded-lg text-sm font-bold text-rose-700"
        >
          {error}
        </div>
      )}
      {savedNotice && (
        <div
          role="status"
          className="p-3 bg-emerald-50 border border-emerald-200 rounded-lg text-sm font-bold text-emerald-700"
        >
          저장했습니다. 메신저에서는 조직도를 다시 열면 반영됩니다.
        </div>
      )}

      {loading ? (
        <div className="py-20 text-center text-slate-400 font-bold">
          조직도를 불러오는 중입니다...
        </div>
      ) : !data ? null : !data.tenantId ? (
        <div className="py-20 text-center text-slate-500 font-bold">
          관리할 수 있는 학원 지점이 없습니다. 본사 조직도는{" "}
          <a href="/hq/org-chart" className="underline text-[#002864]">
            본부 포털
          </a>
          에서 관리합니다.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {/* 부서 트리 */}
          <section className="border border-slate-200 rounded-lg flex flex-col h-[480px]">
            <div className="p-3 border-b border-slate-200 bg-slate-50 rounded-t-lg flex items-center justify-between gap-2">
              <span className="text-sm font-extrabold text-slate-700">
                부서 {nodes.length}개
                <span
                  className={`ml-2 text-xs ${
                    unassignedCount > 0 ? "text-amber-600" : "text-slate-400"
                  }`}
                >
                  미배정 {unassignedCount}명
                </span>
              </span>
              <button onClick={() => addNode(null)} className={smallBtn}>
                + 최상위 부서
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-1">
              {nodes.length === 0 && (
                <div className="py-14 text-center space-y-3">
                  <p className="text-sm font-bold text-slate-400">
                    아직 만든 조직도가 없습니다.
                  </p>
                  <button
                    onClick={() => {
                      const starter = buildStarterNodes(data.staff);
                      change(starter);
                      setSelectedId(starter[0].id);
                    }}
                    className="px-4 py-2 bg-blue-50 border border-blue-200 text-[#002864] rounded-lg text-sm font-bold hover:bg-blue-100"
                  >
                    직급 기준 기본 조직도로 시작
                  </button>
                </div>
              )}
              {flatTree.map(({ node, depth }) => {
                const siblings = childrenMap.get(node.parent_id) || [];
                const index = siblings.indexOf(node);
                const isSelected = node.id === selectedId;
                const leader = node.leader_id
                  ? staffById.get(node.leader_id)
                  : undefined;
                return (
                  <div
                    key={node.id}
                    style={{ marginLeft: Math.min(depth, 8) * 18 }}
                    className={`flex items-center gap-1 rounded-lg border px-2 py-1.5 ${
                      isSelected
                        ? "border-[#002864] bg-blue-50"
                        : "border-slate-200 bg-white hover:bg-slate-50"
                    }`}
                  >
                    <button
                      onClick={() => setSelectedId(node.id)}
                      aria-pressed={isSelected}
                      className="flex-1 min-w-0 text-left"
                    >
                      <span className="block truncate text-sm font-bold text-slate-800">
                        {node.name || "(이름 없음)"}
                        <span className="ml-1 text-xs text-slate-400">
                          {node.member_ids.length}명
                        </span>
                      </span>
                      {leader && (
                        <span className="block truncate text-[11px] font-bold text-slate-500">
                          조직장 {leader.name}
                        </span>
                      )}
                    </button>
                    {isSelected && (
                      <>
                        <button
                          onClick={() => moveNode(node, -1)}
                          disabled={index <= 0}
                          aria-label="위로 이동"
                          className={smallBtn}
                        >
                          ↑
                        </button>
                        <button
                          onClick={() => moveNode(node, 1)}
                          disabled={index >= siblings.length - 1}
                          aria-label="아래로 이동"
                          className={smallBtn}
                        >
                          ↓
                        </button>
                        <button
                          onClick={() => addNode(node.id)}
                          className={smallBtn}
                        >
                          + 하위
                        </button>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </section>

          {/* 선택한 부서 편집 */}
          <section className="border border-slate-200 rounded-lg h-[480px] overflow-y-auto p-4">
            {!selected ? (
              <div className="py-20 text-center text-sm font-bold text-slate-400">
                왼쪽에서 부서를 선택하거나 새로 추가하세요.
              </div>
            ) : (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <label className="block text-xs font-bold text-slate-500">
                    부서 이름
                    <input
                      type="text"
                      value={selected.name}
                      maxLength={MAX_ORG_NAME_LENGTH}
                      onChange={(e) =>
                        patchNode(selected.id, { name: e.target.value })
                      }
                      className="mt-1 w-full px-3 py-2 rounded border border-slate-300 text-sm font-bold text-slate-800 focus:outline-none focus:border-[#002864]"
                    />
                  </label>
                  <label className="block text-xs font-bold text-slate-500">
                    상위 부서
                    <select
                      value={selected.parent_id || ""}
                      onChange={(e) =>
                        patchNode(selected.id, {
                          parent_id: e.target.value || null,
                        })
                      }
                      className="mt-1 w-full px-3 py-2 rounded border border-slate-300 text-sm font-bold text-slate-800 bg-white focus:outline-none focus:border-[#002864]"
                    >
                      <option value="">(최상위)</option>
                      {flatTree
                        .filter(({ node }) => !selectedSubtree.has(node.id))
                        .map(({ node, depth }) => (
                          <option key={node.id} value={node.id}>
                            {"　".repeat(depth)}
                            {node.name}
                          </option>
                        ))}
                    </select>
                  </label>
                </div>

                <div>
                  <h3 className="text-sm font-extrabold text-slate-700 mb-2">
                    소속 구성원 {selected.member_ids.length}명
                  </h3>
                  {selected.member_ids.length === 0 && (
                    <p className="text-xs font-bold text-slate-400">
                      아래에서 구성원을 추가하세요.
                    </p>
                  )}
                  <ul className="space-y-1">
                    {selected.member_ids.map((id) => {
                      const s = staffById.get(id);
                      if (!s) return null;
                      const isLeader = selected.leader_id === id;
                      return (
                        <li
                          key={id}
                          className="flex items-center gap-2 border border-slate-200 rounded px-2 py-1.5"
                        >
                          <span className="flex-1 min-w-0 truncate text-sm font-bold text-slate-800">
                            {s.name}
                            <span className="ml-1 text-xs text-slate-500">
                              {s.position}
                            </span>
                          </span>
                          {s.hidden_in_messenger && hiddenBadge}
                          <button
                            onClick={() =>
                              patchNode(selected.id, {
                                leader_id: isLeader ? null : id,
                              })
                            }
                            aria-pressed={isLeader}
                            className={
                              isLeader
                                ? "px-2 py-1 bg-[#002864] border border-[#002864] text-white rounded text-xs font-bold shrink-0"
                                : smallBtn
                            }
                          >
                            {isLeader ? "✓ 조직장" : "조직장 지정"}
                          </button>
                          <button
                            onClick={() => removeMember(selected, id)}
                            className={smallBtn}
                          >
                            제외
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                </div>

                <div>
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <h3 className="text-sm font-extrabold text-slate-700">
                      구성원 추가
                    </h3>
                    <label className="flex items-center gap-1 text-xs font-bold text-slate-500">
                      <input
                        type="checkbox"
                        checked={onlyUnassigned}
                        onChange={(e) => setOnlyUnassigned(e.target.checked)}
                      />
                      미배정만 보기
                    </label>
                  </div>
                  <input
                    type="search"
                    value={staffQuery}
                    onChange={(e) => setStaffQuery(e.target.value)}
                    placeholder="이름 · 직급 검색"
                    aria-label="추가할 구성원 검색"
                    className="w-full mb-2 px-3 py-2 rounded border border-slate-300 text-sm focus:outline-none focus:border-[#002864]"
                  />
                  <ul className="space-y-1">
                    {candidates.map((s) => {
                      const depts = deptNamesByStaff.get(s.instructor_id);
                      return (
                        <li
                          key={s.instructor_id}
                          className="flex items-center gap-2 px-2 py-1.5 bg-slate-50 rounded"
                        >
                          <span className="flex-1 min-w-0 truncate text-sm font-bold text-slate-700">
                            {s.name}
                            <span className="ml-1 text-xs text-slate-500">
                              {s.position} ·{" "}
                              {depts ? `현재 ${depts.join(", ")}` : "미배정"}
                            </span>
                          </span>
                          {s.hidden_in_messenger && hiddenBadge}
                          {depts && (
                            <button
                              onClick={() =>
                                moveMemberHere(selected, s.instructor_id)
                              }
                              className={smallBtn}
                            >
                              이동
                            </button>
                          )}
                          <button
                            onClick={() => addMember(selected, s.instructor_id)}
                            className={smallBtn}
                          >
                            {depts ? "겸직" : "추가"}
                          </button>
                        </li>
                      );
                    })}
                    {candidates.length === 0 && (
                      <li className="text-xs font-bold text-slate-400 py-2">
                        추가할 수 있는 구성원이 없습니다.
                      </li>
                    )}
                  </ul>
                </div>

                <button
                  onClick={() => removeNode(selected)}
                  className="w-full py-2 bg-rose-50 border border-rose-200 text-rose-600 rounded-lg text-xs font-bold hover:bg-rose-100"
                >
                  이 부서 삭제
                </button>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}
