// src/components/hq/org-chart/HqOrgChartHistoryModal.tsx
"use client";

import React, { useEffect, useMemo, useState } from "react";
import { normalizeOrgNodes } from "@/lib/hq/orgTreeHelper";
import type { HqOrgChartHistoryItem, HqOrgChartNode } from "@/lib/hq/types";

interface Props {
  isOpen: boolean;
  companyName: string;
  foundedDate?: string;
  currentNodes: HqOrgChartNode[];
  currentEffectiveDate?: string;
  currentMemo?: string;
  historyItems?: HqOrgChartHistoryItem[];
  onClose: () => void;
  /** 우하단 [조직도 변경하기] 또는 좌상단 [+ 조직도 이력 추가] 클릭 시 구조 편집 모달 오픈 */
  onOpenEditor: (seedNodes?: HqOrgChartNode[]) => void;
  /** 과거 이력 선택 후 즉시 현재 조직도로 복원 적용 */
  onRestoreSnapshot?: (snapshot: HqOrgChartHistoryItem) => Promise<void>;
}

function formatKoreanLongDate(iso?: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일`;
}

function formatDotDateWithWeekday(iso?: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
  return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()} (${
    weekdays[d.getDay()]
  })`;
}

function formatDateTime(iso?: string): string {
  if (!iso) return "-";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ko-KR", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function HqOrgChartHistoryModal({
  isOpen,
  companyName,
  foundedDate,
  currentNodes,
  currentEffectiveDate,
  currentMemo,
  historyItems = [],
  onClose,
  onOpenEditor,
  onRestoreSnapshot,
}: Props) {
  const [selectedId, setSelectedId] = useState<string>("__CURRENT__");
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedIds, setCollapsedIds] = useState<string[]>([]);
  const [restoring, setRestoring] = useState(false);

  const mergedHistory = useMemo<HqOrgChartHistoryItem[]>(() => {
    const baseDate =
      currentEffectiveDate ||
      foundedDate ||
      new Date().toISOString().slice(0, 10);

    const currentEntry: HqOrgChartHistoryItem = {
      id: "__CURRENT__",
      effective_date: baseDate,
      memo:
        currentMemo ||
        `시스템 · 최초 조직 (${baseDate})`,
      changed_at: historyItems[0]?.changed_at || "",
      actor_name: historyItems[0]?.actor_name || "-",
      nodes: normalizeOrgNodes(currentNodes),
    };

    const older = historyItems.filter((h) => h.id !== "__CURRENT__");
    return [currentEntry, ...older];
  }, [
    currentEffectiveDate,
    foundedDate,
    currentMemo,
    currentNodes,
    historyItems,
  ]);

  useEffect(() => {
    if (!isOpen) return;
    setSelectedId("__CURRENT__");
    setSearchOpen(false);
    setSearchQuery("");
    setCollapsedIds([]);
  }, [isOpen]);

  const activeEntry = useMemo(
    () =>
      mergedHistory.find((h) => h.id === selectedId) || mergedHistory[0],
    [mergedHistory, selectedId]
  );

  const previewNodes = useMemo(
    () => normalizeOrgNodes(activeEntry?.nodes),
    [activeEntry]
  );

  const childrenMap = useMemo(() => {
    const validIds = new Set(previewNodes.map((n) => n.id));
    const map = new Map<string | null, HqOrgChartNode[]>();
    previewNodes.forEach((n) => {
      const pid = n.parent_id && validIds.has(n.parent_id) ? n.parent_id : null;
      map.set(pid, [...(map.get(pid) || []), n]);
    });
    return map;
  }, [previewNodes]);

  const visibleOrgCount = useMemo(
    () => previewNodes.filter((n) => !n.is_hidden).length,
    [previewNodes]
  );

  if (!isOpen) return null;

  const q = searchQuery.trim().toLowerCase();

  const matchesSubtree = (node: HqOrgChartNode): boolean => {
    if (!q) return true;
    if (node.name.toLowerCase().includes(q)) return true;
    return (childrenMap.get(node.id) || []).some(matchesSubtree);
  };

  const renderTreeItem = (node: HqOrgChartNode, depth: number): React.ReactNode => {
    if (!matchesSubtree(node)) return null;
    const kids = (childrenMap.get(node.id) || []).filter(matchesSubtree);
    const hasKids = kids.length > 0;
    const isCollapsed = collapsedIds.includes(node.id);

    return (
      <div key={node.id}>
        <div
          style={{ paddingLeft: `${depth * 20 + 8}px` }}
          className="py-1.5 px-2 rounded-lg hover:bg-slate-50 flex items-center gap-2 text-[13px]"
        >
          {hasKids ? (
            <button
              type="button"
              onClick={() =>
                setCollapsedIds((prev) =>
                  isCollapsed
                    ? prev.filter((x) => x !== node.id)
                    : [...prev, node.id]
                )
              }
              className="w-4 h-4 flex items-center justify-center text-slate-400 hover:text-slate-700 text-[10px]"
            >
              {isCollapsed ? "▸" : "▾"}
            </button>
          ) : (
            <span className="w-4 text-center text-slate-300 text-xs">•</span>
          )}

          <span
            className={`font-semibold ${
              node.is_hidden ? "text-slate-500" : "text-slate-800"
            }`}
          >
            {node.name}
          </span>

          {node.is_hidden && (
            <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px] font-bold">
              숨김
            </span>
          )}
        </div>

        {hasKids && !isCollapsed && (
          <div>{kids.map((ch) => renderTreeItem(ch, depth + 1))}</div>
        )}
      </div>
    );
  };

  const rootItems = childrenMap.get(null) || [];
  const hasCompanySystemRow = rootItems.some((n) => n.name === companyName);
  const hasRetiredSystemRow = previewNodes.some(
    (n) => n.name === "퇴직" || n.id === "org-retired"
  );

  return (
    <div
      onClick={onClose}
      className="fixed inset-0 z-50 bg-slate-900/45 backdrop-blur-[1px] flex items-center justify-center p-4"
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-[880px] h-[620px] max-h-[88vh] flex flex-col overflow-hidden"
      >
        {/* 상단 헤더 */}
        <div className="px-6 py-4 border-b border-slate-100 flex items-center justify-between shrink-0">
          <h3 className="text-[15px] font-extrabold text-slate-900">
            조직도 이력
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-400 hover:text-slate-700 flex items-center justify-center text-lg leading-none"
          >
            &times;
          </button>
        </div>

        {/* 3단 본문 */}
        <div className="flex-1 flex min-h-0 divide-x divide-slate-100 overflow-hidden">
          {/* 좌측: 이력 버전 리스트 */}
          <div className="w-[220px] shrink-0 p-3.5 flex flex-col gap-3 overflow-y-auto custom-scroll bg-white">
            <button
              type="button"
              onClick={() => onOpenEditor(currentNodes)}
              className="w-full py-2 px-3 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-extrabold text-slate-700 flex items-center gap-1.5 transition-colors"
            >
              <span>+</span>
              <span>조직도 이력 추가</span>
            </button>

            <div className="space-y-1.5">
              <div className="px-1 text-[11px] font-bold text-slate-400">
                현재 적용 중
              </div>
              {mergedHistory.slice(0, 1).map((item) => {
                const active = activeEntry.id === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setSelectedId(item.id)}
                    className={`w-full p-2.5 rounded-xl text-left transition-colors ${
                      active
                        ? "bg-slate-100 text-slate-900"
                        : "hover:bg-slate-50 text-slate-700"
                    }`}
                  >
                    <div className="text-xs font-extrabold">
                      {formatKoreanLongDate(item.effective_date)}
                    </div>
                    <div className="text-[11px] text-slate-400 truncate mt-0.5">
                      {item.memo || "메모 없음"}
                    </div>
                  </button>
                );
              })}
            </div>

            {mergedHistory.length > 1 && (
              <div className="space-y-1.5 pt-2 border-t border-slate-100">
                <div className="px-1 text-[11px] font-bold text-slate-400">
                  이전 변경 이력 ({mergedHistory.length - 1})
                </div>
                {mergedHistory.slice(1).map((item) => {
                  const active = activeEntry.id === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setSelectedId(item.id)}
                      className={`w-full p-2.5 rounded-xl text-left transition-colors ${
                        active
                          ? "bg-slate-100 text-slate-900"
                          : "hover:bg-slate-50 text-slate-700"
                      }`}
                    >
                      <div className="text-xs font-bold">
                        {formatKoreanLongDate(item.effective_date)}
                      </div>
                      <div className="text-[11px] text-slate-400 truncate mt-0.5">
                        {item.memo || "조직 개편"}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* 중앙: 트리 구조 프리뷰 */}
          <div className="flex-1 flex flex-col min-w-0 overflow-hidden bg-white">
            <div className="px-5 py-3 border-b border-slate-100 flex items-center justify-between gap-2 shrink-0">
              <div className="text-xs font-extrabold text-slate-800">
                조직도{" "}
                <span className="text-slate-400 font-bold">
                  {visibleOrgCount}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                {searchOpen && (
                  <input
                    autoFocus
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="조직명 검색..."
                    className="px-2.5 py-1 rounded-lg border border-slate-200 text-xs outline-none focus:border-[#00c458]"
                  />
                )}
                <button
                  type="button"
                  onClick={() => {
                    setSearchOpen((p) => !p);
                    if (searchOpen) setSearchQuery("");
                  }}
                  className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-500 flex items-center justify-center text-xs"
                  title="조직 검색"
                >
                  🔍
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setCollapsedIds((prev) =>
                      prev.length > 0 ? [] : previewNodes.map((n) => n.id)
                    )
                  }
                  className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-500 flex items-center justify-center text-xs"
                  title="전체 접기/펼치기"
                >
                  ⇅
                </button>
              </div>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll p-4 space-y-0.5">
              {!hasCompanySystemRow && !q && (
                <div className="py-1.5 px-2 flex items-center gap-2 text-[13px]">
                  <span className="w-4 text-center text-slate-300 text-xs">
                    •
                  </span>
                  <span className="font-semibold text-slate-500">
                    {companyName}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px] font-bold">
                    숨김
                  </span>
                </div>
              )}
              {!hasRetiredSystemRow && !q && (
                <div className="py-1.5 px-2 flex items-center gap-2 text-[13px]">
                  <span className="w-4 text-center text-slate-300 text-xs">
                    •
                  </span>
                  <span className="font-semibold text-slate-500">퇴직</span>
                  <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 text-[10px] font-bold">
                    숨김
                  </span>
                </div>
              )}
              {rootItems.map((r) => renderTreeItem(r, 0))}
            </div>
          </div>

          {/* 우측: 선택된 이력 메타 정보 */}
          <div className="w-[240px] shrink-0 p-5 flex flex-col gap-5 bg-white text-xs">
            <div className="font-extrabold text-slate-900">조직도</div>

            <div className="space-y-1">
              <div className="text-[11px] font-semibold text-slate-400">
                적용일
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="font-bold text-slate-800">
                  {formatDotDateWithWeekday(activeEntry.effective_date)}
                </span>
                {activeEntry.id === "__CURRENT__" && (
                  <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-[#00a84b] text-[10px] font-extrabold">
                    현재 적용 중
                  </span>
                )}
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-[11px] font-semibold text-slate-400">
                변경 일시
              </div>
              <div className="font-medium text-slate-700">
                {activeEntry.changed_at
                  ? formatDateTime(activeEntry.changed_at)
                  : "-"}
              </div>
            </div>

            <div className="space-y-1">
              <div className="text-[11px] font-semibold text-slate-400">
                담당자
              </div>
              <div className="font-medium text-slate-700">
                {activeEntry.actor_name || "-"}
              </div>
            </div>

            {activeEntry.memo && (
              <div className="space-y-1">
                <div className="text-[11px] font-semibold text-slate-400">
                  메모
                </div>
                <div className="font-medium text-slate-600 leading-relaxed">
                  {activeEntry.memo}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 하단 푸터 액션바 */}
        <div className="px-5 py-3.5 border-t border-slate-100 flex items-center justify-end gap-2 bg-white shrink-0">
          {activeEntry.id !== "__CURRENT__" && onRestoreSnapshot && (
            <button
              type="button"
              disabled={restoring}
              onClick={async () => {
                if (
                  !confirm(
                    `[${formatKoreanLongDate(
                      activeEntry.effective_date
                    )}] 시점의 조직 구조를 현재 조직도로 복원 적용할까요?`
                  )
                ) {
                  return;
                }
                setRestoring(true);
                try {
                  await onRestoreSnapshot(activeEntry);
                  onClose();
                } finally {
                  setRestoring(false);
                }
              }}
              className="px-3.5 py-2 rounded-xl border border-emerald-200 bg-emerald-50 hover:bg-emerald-100 text-xs font-extrabold text-emerald-700 disabled:opacity-50"
            >
              {restoring ? "복원 중..." : "이 버전으로 복원"}
            </button>
          )}
          <button
            type="button"
            onClick={() => onOpenEditor(activeEntry.nodes)}
            className="px-4 py-2 rounded-xl border border-slate-200 hover:bg-slate-50 text-xs font-extrabold text-slate-800 shadow-2xs transition-colors"
          >
            조직도 변경하기
          </button>
        </div>
      </div>
    </div>
  );
}
