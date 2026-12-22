"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  buildBoardPreviewCatalog,
  compareCatalogItemsCurriculum,
  groupCatalogItemsByGradeAndVolume,
  matchesCatalogQuery,
  type CatalogRoleKey,
  type CatalogSourceItem,
  type CatalogStageKey,
} from "@/lib/boardPreviewBookCatalog";

interface BoardPreviewBookSelectorProps {
  books: Array<Record<string, any>>;
  batches: Array<Record<string, any>>;
  selectedSourceKey: string;
  onSelectSourceKey: (nextKey: string) => void;
}

type StageFilter = "ALL" | CatalogStageKey;
type RoleFilter = "ALL" | CatalogRoleKey;
type ViewMode = "grouped" | "list";
type ListSortMode = "curriculum" | "recent";

const RECENT_STORAGE_KEY = "logica_board_preview_recent_sources_v1";

function stageBadgeClasses(stage: CatalogStageKey, isSelected = false): string {
  if (isSelected) {
    return "bg-white/20 text-white border-white/40";
  }
  switch (stage) {
    case "DRAFT":
      return "bg-emerald-500/20 text-emerald-300 border-emerald-400/35";
    case "REVIEW":
      return "bg-violet-500/25 text-violet-200 border-violet-400/40";
    case "PUBLISHED":
      return "bg-sky-500/20 text-sky-300 border-sky-400/35";
    case "EXTRA_DB":
      return "bg-amber-500/20 text-amber-300 border-amber-400/35";
  }
}

function chipButtonClasses(item: CatalogSourceItem, isSelected: boolean): string {
  if (isSelected) {
    return "bg-sky-500 text-white border-sky-300 shadow-md ring-2 ring-sky-300/60";
  }
  if (item.stage === "DRAFT") {
    return "bg-emerald-950/70 hover:bg-emerald-900/80 text-emerald-200 border-emerald-700/60";
  }
  if (item.stage === "REVIEW") {
    return "bg-violet-950/75 hover:bg-violet-900/80 text-violet-200 border-violet-700/60";
  }
  if (item.stage === "EXTRA_DB") {
    return "bg-amber-950/60 hover:bg-amber-900/75 text-amber-200 border-amber-700/50";
  }
  if (item.isOldEdition) {
    return "bg-slate-800/70 hover:bg-slate-700/80 text-slate-400 border-slate-600/60";
  }
  return "bg-slate-800 hover:bg-slate-700 text-slate-100 border-slate-600/80";
}

function seriesDotColor(seriesKey: string): string {
  if (seriesKey === "elem_pro") return "bg-[#0072BC]";
  if (seriesKey === "elem_max") return "bg-[#645FAA]";
  if (seriesKey === "mid_logica") return "bg-indigo-400";
  if (seriesKey === "pullup") return "bg-amber-400";
  if (seriesKey === "eval_bank") return "bg-rose-400";
  return "bg-slate-400";
}

function seriesCardBorderAccent(seriesKey: string): string {
  if (seriesKey === "elem_pro") return "border-l-[#0072BC]";
  if (seriesKey === "elem_max") return "border-l-[#645FAA]";
  if (seriesKey === "mid_logica") return "border-l-indigo-400";
  if (seriesKey === "pullup") return "border-l-amber-400";
  if (seriesKey === "eval_bank") return "border-l-rose-400";
  return "border-l-slate-500";
}

export default function BoardPreviewBookSelector({
  books,
  batches,
  selectedSourceKey,
  onSelectSourceKey,
}: BoardPreviewBookSelectorProps) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [stageFilter, setStageFilter] = useState<StageFilter>("ALL");
  const [seriesFilter, setSeriesFilter] = useState<string>("ALL");
  const [gradeFilter, setGradeFilter] = useState<string>("ALL");
  const [roleFilter, setRoleFilter] = useState<RoleFilter>("ALL");
  const [includeOldEditions, setIncludeOldEditions] = useState<boolean>(true);
  const [viewMode, setViewMode] = useState<ViewMode>("grouped");
  const [listSort, setListSort] = useState<ListSortMode>("curriculum");
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [recentKeys, setRecentKeys] = useState<string[]>([]);

  const rootRef = useRef<HTMLDivElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const catalog = useMemo(() => buildBoardPreviewCatalog(books, batches), [books, batches]);

  const catalogByKey = useMemo(() => {
    const map = new Map<string, CatalogSourceItem>();
    for (const it of catalog) map.set(it.sourceKey, it);
    return map;
  }, [catalog]);

  const selectedItem = selectedSourceKey ? catalogByKey.get(selectedSourceKey) || null : null;

  // 최근 열람 교재 복원
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const raw = window.localStorage.getItem(RECENT_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          setRecentKeys(parsed.filter((k) => typeof k === "string").slice(0, 6));
        }
      }
    } catch {
      /* ignore */
    }
  }, []);

  // 선택된 교재를 최근 목록에 자동 기록
  useEffect(() => {
    if (!selectedSourceKey || !catalogByKey.has(selectedSourceKey)) return;
    setRecentKeys((prev) => {
      if (prev[0] === selectedSourceKey) return prev;
      const next = [selectedSourceKey, ...prev.filter((k) => k !== selectedSourceKey)].slice(0, 6);
      if (typeof window !== "undefined") {
        try {
          window.localStorage.setItem(RECENT_STORAGE_KEY, JSON.stringify(next));
        } catch {
          /* ignore */
        }
      }
      return next;
    });
  }, [selectedSourceKey, catalogByKey]);

  // 바깥 클릭 및 ESC 닫기
  useEffect(() => {
    if (!open) return;
    const onMouseDown = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onMouseDown);
    document.addEventListener("keydown", onKeyDown);
    const timer = window.setTimeout(() => searchInputRef.current?.focus(), 20);
    return () => {
      document.removeEventListener("mousedown", onMouseDown);
      document.removeEventListener("keydown", onKeyDown);
      window.clearTimeout(timer);
    };
  }, [open]);

  // 시리즈 목록 및 카운트 (현재 판본/학년/유형/검색 필터 반영)
  const seriesOptions = useMemo(() => {
    const map = new Map<string, { key: string; label: string; order: number; total: number; matched: number }>();
    for (const it of catalog) {
      let entry = map.get(it.seriesKey);
      if (!entry) {
        entry = { key: it.seriesKey, label: it.seriesLabel, order: it.seriesOrder, total: 0, matched: 0 };
        map.set(it.seriesKey, entry);
      }
      entry.total += 1;

      const passOther =
        (stageFilter === "ALL" || it.stage === stageFilter) &&
        (gradeFilter === "ALL" || it.gradeFilterKey === gradeFilter) &&
        (roleFilter === "ALL" || it.roleKey === roleFilter) &&
        (includeOldEditions || !it.isOldEdition) &&
        matchesCatalogQuery(it, query);
      if (passOther) entry.matched += 1;
    }
    return Array.from(map.values()).sort(
      (a, b) => a.order - b.order || a.label.localeCompare(b.label, "ko")
    );
  }, [catalog, stageFilter, gradeFilter, roleFilter, includeOldEditions, query]);

  // 판본 상태별 카운트 (다른 필터 반영)
  const stageCounts = useMemo(() => {
    const counts: Record<StageFilter, number> = {
      ALL: 0,
      DRAFT: 0,
      REVIEW: 0,
      PUBLISHED: 0,
      EXTRA_DB: 0,
    };
    for (const it of catalog) {
      const passOther =
        (seriesFilter === "ALL" || it.seriesKey === seriesFilter) &&
        (gradeFilter === "ALL" || it.gradeFilterKey === gradeFilter) &&
        (roleFilter === "ALL" || it.roleKey === roleFilter) &&
        (includeOldEditions || !it.isOldEdition) &&
        matchesCatalogQuery(it, query);
      if (!passOther) continue;
      counts.ALL += 1;
      counts[it.stage] += 1;
    }
    return counts;
  }, [catalog, seriesFilter, gradeFilter, roleFilter, includeOldEditions, query]);

  // 학년/단계 칩 목록 (실제 존재하는 학년 위주로 커리큘럼 순 표시)
  const gradeOptions = useMemo(() => {
    const orderMap: Record<string, { label: string; order: number }> = {
      E1: { label: "초1", order: 1 },
      E2: { label: "초2", order: 2 },
      E3: { label: "초3", order: 3 },
      E4: { label: "초4", order: 4 },
      E5: { label: "초5", order: 5 },
      E6: { label: "초6", order: 6 },
      MID: { label: "중등", order: 7 },
      HIGH: { label: "고등", order: 8 },
      STEP: { label: "단계형(A~C)", order: 9 },
      ETC: { label: "기타", order: 10 },
    };
    const seen = new Map<string, { key: string; label: string; order: number; count: number }>();
    for (const it of catalog) {
      const meta = orderMap[it.gradeFilterKey] || { label: it.gradeFilterLabel, order: 99 };
      let entry = seen.get(it.gradeFilterKey);
      if (!entry) {
        entry = { key: it.gradeFilterKey, label: meta.label, order: meta.order, count: 0 };
        seen.set(it.gradeFilterKey, entry);
      }
      const passOther =
        (stageFilter === "ALL" || it.stage === stageFilter) &&
        (seriesFilter === "ALL" || it.seriesKey === seriesFilter) &&
        (roleFilter === "ALL" || it.roleKey === roleFilter) &&
        (includeOldEditions || !it.isOldEdition) &&
        matchesCatalogQuery(it, query);
      if (passOther) entry.count += 1;
    }
    return Array.from(seen.values()).sort((a, b) => a.order - b.order);
  }, [catalog, stageFilter, seriesFilter, roleFilter, includeOldEditions, query]);

  const filteredItems = useMemo(() => {
    return catalog.filter((it) => {
      if (stageFilter !== "ALL" && it.stage !== stageFilter) return false;
      if (seriesFilter !== "ALL" && it.seriesKey !== seriesFilter) return false;
      if (gradeFilter !== "ALL" && it.gradeFilterKey !== gradeFilter) return false;
      if (roleFilter !== "ALL" && it.roleKey !== roleFilter) return false;
      if (!includeOldEditions && it.isOldEdition) return false;
      if (!matchesCatalogQuery(it, query)) return false;
      return true;
    });
  }, [catalog, stageFilter, seriesFilter, gradeFilter, roleFilter, includeOldEditions, query]);

  const groupedSections = useMemo(
    () => groupCatalogItemsByGradeAndVolume(filteredItems),
    [filteredItems]
  );

  const sortedListItems = useMemo(() => {
    const arr = [...filteredItems];
    if (listSort === "recent") {
      arr.sort((a, b) => a.createdOrder - b.createdOrder);
    } else {
      arr.sort(compareCatalogItemsCurriculum);
    }
    return arr;
  }, [filteredItems, listSort]);

  // 현재 선택된 권(Volume)의 형제 단원·본책/워크북 빠른 이동 바
  const currentVolumeSiblings = useMemo(() => {
    if (!selectedItem) return null;
    const siblings = catalog
      .filter((it) => it.volumeGroupKey === selectedItem.volumeGroupKey)
      .sort(compareCatalogItemsCurriculum);
    if (siblings.length <= 1) return null;
    return {
      volumeTitle: selectedItem.volumeGroupTitle,
      main: siblings.filter((x) => x.roleKey === "main"),
      workbook: siblings.filter((x) => x.roleKey === "workbook"),
      extra: siblings.filter((x) => x.roleKey === "extra"),
    };
  }, [catalog, selectedItem]);

  const recentItems = useMemo(
    () =>
      recentKeys
        .map((k) => catalogByKey.get(k))
        .filter((x): x is CatalogSourceItem => Boolean(x)),
    [recentKeys, catalogByKey]
  );

  const hasActiveFilter =
    stageFilter !== "ALL" ||
    seriesFilter !== "ALL" ||
    gradeFilter !== "ALL" ||
    roleFilter !== "ALL" ||
    !includeOldEditions ||
    query.trim().length > 0;

  const resetFilters = () => {
    setStageFilter("ALL");
    setSeriesFilter("ALL");
    setGradeFilter("ALL");
    setRoleFilter("ALL");
    setIncludeOldEditions(true);
    setQuery("");
  };

  const handleChoose = (sourceKey: string) => {
    onSelectSourceKey(sourceKey);
    setOpen(false);
  };

  const toggleSectionCollapse = (sectionKey: string) => {
    setCollapsedSections((prev) => ({ ...prev, [sectionKey]: !prev[sectionKey] }));
  };

  const renderChip = (item: CatalogSourceItem) => {
    const isSel = item.sourceKey === selectedSourceKey;
    const stageShort =
      item.stage === "DRAFT"
        ? "초안"
        : item.stage === "REVIEW"
          ? `검수${item.problemsTotal ? `·${item.problemsTotal}` : ""}`
          : item.stage === "EXTRA_DB"
            ? ""
            : "";

    return (
      <button
        key={item.sourceKey}
        type="button"
        onClick={() => handleChoose(item.sourceKey)}
        title={`[${item.stageBadge}] ${item.displayTitle}`}
        className={`inline-flex items-center gap-1 px-2 py-1 rounded-md border text-[11px] font-bold transition-all cursor-pointer ${chipButtonClasses(
          item,
          isSel
        )}`}
      >
        <span>{item.shortChipLabel}</span>
        {stageShort && (
          <span
            className={`text-[10px] px-1 py-0.2 rounded font-extrabold ${
              isSel
                ? "bg-white/25 text-white"
                : item.stage === "REVIEW"
                  ? "bg-violet-500/30 text-violet-200"
                  : "bg-emerald-500/25 text-emerald-300"
            }`}
          >
            {stageShort}
          </span>
        )}
      </button>
    );
  };

  return (
    <div ref={rootRef} className="relative">
      {/* 상단 바 트리거 버튼 */}
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        className={`bg-slate-900 hover:bg-slate-800 border ${
          open ? "border-sky-400 ring-2 ring-sky-400/25" : "border-slate-600"
        } rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-100 min-w-[260px] max-w-[390px] flex items-center justify-between gap-2 transition-all cursor-pointer`}
        title={
          selectedItem
            ? `[${selectedItem.stageBadge}] ${selectedItem.displayTitle} (클릭하여 분류별 교재 선택)`
            : "분류별 교재·원고 배치 선택"
        }
      >
        <span className="flex items-center gap-1.5 min-w-0">
          {selectedItem && (
            <span
              className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded border font-extrabold ${stageBadgeClasses(
                selectedItem.stage
              )}`}
            >
              {selectedItem.stageBadge}
            </span>
          )}
          <span className="truncate text-left">
            {selectedItem ? selectedItem.displayTitle : catalog.length === 0 ? "교재 목록 로딩 중..." : "교재를 선택하세요"}
          </span>
        </span>
        <span className="flex items-center gap-1.5 shrink-0">
          <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700 font-extrabold">
            {catalog.length}
          </span>
          <span className="text-slate-400 text-[11px]">{open ? "▲" : "▼"}</span>
        </span>
      </button>

      {/* 다차원 분류 팝오버 */}
      {open && (
        <div className="absolute left-0 top-full mt-2 w-[min(900px,calc(100vw-2rem))] bg-slate-900 border border-slate-600 rounded-2xl shadow-2xl z-[90] overflow-hidden flex flex-col text-slate-100">
          {/* 상단: 검색창 + 보기모드 전환 + 닫기 */}
          <div className="px-3.5 py-2.5 bg-slate-800/95 border-b border-slate-700 flex flex-wrap items-center gap-2">
            <div className="relative flex-1 min-w-[220px]">
              <span className="absolute inset-y-0 left-0 flex items-center pl-2.5 text-slate-400 text-xs">
                🔍
              </span>
              <input
                ref={searchInputRef}
                type="text"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="교재명 · 학년-학기(예: 4-3) · 단원 · 단계 검색 (예: pro 4-3 워, pull b2)"
                className="w-full bg-slate-950 border border-slate-600 focus:border-sky-400 rounded-lg pl-8 pr-7 py-1.5 text-xs font-bold text-slate-100 placeholder:text-slate-500 outline-none"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="absolute inset-y-0 right-0 flex items-center pr-2.5 text-slate-400 hover:text-rose-400 text-xs font-bold"
                >
                  ✕
                </button>
              )}
            </div>

            <div className="flex items-center bg-slate-950 rounded-lg p-0.5 border border-slate-700">
              <button
                type="button"
                onClick={() => setViewMode("grouped")}
                className={`px-2.5 py-1 rounded-md text-[11px] font-extrabold transition-colors cursor-pointer ${
                  viewMode === "grouped"
                    ? "bg-sky-600 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
                title="같은 권(예: 초등로지카 PRO 4-3)의 본교재·워크북 1~5단원 및 통합본을 한 카드로 묶어서 표시합니다."
              >
                📂 권·단원 묶음
              </button>
              <button
                type="button"
                onClick={() => setViewMode("list")}
                className={`px-2.5 py-1 rounded-md text-[11px] font-extrabold transition-colors cursor-pointer ${
                  viewMode === "list"
                    ? "bg-sky-600 text-white"
                    : "text-slate-400 hover:text-slate-200"
                }`}
                title="개별 교재 제목 전체를 한 줄씩 나열합니다."
              >
                📋 개별 목록
              </button>
            </div>

            {viewMode === "list" && (
              <div className="flex items-center bg-slate-950 rounded-lg p-0.5 border border-slate-700">
                <button
                  type="button"
                  onClick={() => setListSort("curriculum")}
                  className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer ${
                    listSort === "curriculum"
                      ? "bg-slate-700 text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  학년·단원순
                </button>
                <button
                  type="button"
                  onClick={() => setListSort("recent")}
                  className={`px-2 py-1 rounded-md text-[11px] font-bold cursor-pointer ${
                    listSort === "recent"
                      ? "bg-slate-700 text-white"
                      : "text-slate-400 hover:text-slate-200"
                  }`}
                >
                  최근순
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => setOpen(false)}
              className="px-2 py-1 rounded-lg bg-slate-900 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-300 cursor-pointer"
              title="닫기 (ESC)"
            >
              ✕
            </button>
          </div>

          {/* 최근 열람 교재 & 현재 선택된 권의 단원 빠른 이동 */}
          {(recentItems.length > 0 || currentVolumeSiblings) && (
            <div className="px-3.5 py-2 bg-slate-900/90 border-b border-slate-800 space-y-1.5">
              {recentItems.length > 0 && (
                <div className="flex items-center gap-1.5 overflow-x-auto custom-scroll pb-0.5">
                  <span className="text-[11px] font-extrabold text-slate-400 shrink-0">🕒 최근:</span>
                  {recentItems.map((ri) => {
                    const isSel = ri.sourceKey === selectedSourceKey;
                    return (
                      <button
                        key={ri.sourceKey}
                        type="button"
                        onClick={() => handleChoose(ri.sourceKey)}
                        className={`shrink-0 max-w-[230px] truncate px-2 py-0.5 rounded-full text-[11px] font-bold border transition-colors cursor-pointer ${
                          isSel
                            ? "bg-sky-500/25 border-sky-400 text-sky-200"
                            : "bg-slate-800/90 hover:bg-slate-700 border-slate-700 text-slate-300"
                        }`}
                        title={`[${ri.stageBadge}] ${ri.displayTitle}`}
                      >
                        <span className="opacity-75 mr-1">[{ri.stageBadge}]</span>
                        {ri.rawTitle}
                      </button>
                    );
                  })}
                </div>
              )}

              {currentVolumeSiblings && (
                <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                  <span className="text-[11px] font-extrabold text-sky-300 shrink-0">
                    📌 현재 권 ({currentVolumeSiblings.volumeTitle}):
                  </span>
                  {currentVolumeSiblings.main.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1 bg-slate-800/70 px-1.5 py-0.5 rounded-md border border-slate-700/80">
                      <span className="text-[10px] font-extrabold text-sky-300 mr-0.5">본책</span>
                      {currentVolumeSiblings.main.map(renderChip)}
                    </span>
                  )}
                  {currentVolumeSiblings.workbook.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1 bg-slate-800/70 px-1.5 py-0.5 rounded-md border border-slate-700/80">
                      <span className="text-[10px] font-extrabold text-indigo-300 mr-0.5">워크북</span>
                      {currentVolumeSiblings.workbook.map(renderChip)}
                    </span>
                  )}
                  {currentVolumeSiblings.extra.length > 0 && (
                    <span className="inline-flex flex-wrap items-center gap-1 bg-slate-800/70 px-1.5 py-0.5 rounded-md border border-slate-700/80">
                      <span className="text-[10px] font-extrabold text-amber-300 mr-0.5">추가</span>
                      {currentVolumeSiblings.extra.map(renderChip)}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {/* 1단 탭: 판본/상태 분류 */}
          <div className="px-3.5 py-2 bg-slate-800/60 border-b border-slate-700/80 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              {(
                [
                  { id: "ALL", label: "전체", icon: "📚" },
                  { id: "DRAFT", label: "개정 초안", icon: "📝" },
                  { id: "REVIEW", label: "검수대기 배치", icon: "📥" },
                  { id: "PUBLISHED", label: "출간 교재", icon: "📗" },
                  { id: "EXTRA_DB", label: "추가·테스트", icon: "🗂️" },
                ] as const
              ).map((tab) => {
                const active = stageFilter === tab.id;
                const cnt = stageCounts[tab.id];
                return (
                  <button
                    key={tab.id}
                    type="button"
                    onClick={() => setStageFilter(tab.id)}
                    className={`px-2.5 py-1 rounded-lg text-xs font-extrabold border transition-all flex items-center gap-1.5 cursor-pointer ${
                      active
                        ? "bg-sky-600 text-white border-sky-400 shadow-sm"
                        : "bg-slate-900/90 hover:bg-slate-800 text-slate-300 border-slate-700"
                    }`}
                  >
                    <span>{tab.icon}</span>
                    <span>{tab.label}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.2 rounded-full ${
                        active ? "bg-white/25 text-white" : "bg-slate-800 text-slate-400"
                      }`}
                    >
                      {cnt}
                    </span>
                  </button>
                );
              })}
            </div>

            <div className="flex items-center gap-2 text-[11px] font-bold text-slate-400">
              <label className="inline-flex items-center gap-1 cursor-pointer select-none hover:text-slate-200">
                <input
                  type="checkbox"
                  checked={includeOldEditions}
                  onChange={(e) => setIncludeOldEditions(e.target.checked)}
                  className="w-3.5 h-3.5 accent-sky-500 rounded cursor-pointer"
                />
                <span>구판 포함</span>
              </label>
              {hasActiveFilter && (
                <button
                  type="button"
                  onClick={resetFilters}
                  className="px-2 py-0.5 rounded bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-400/30 font-extrabold cursor-pointer"
                >
                  필터 초기화
                </button>
              )}
            </div>
          </div>

          {/* 본문 2열 레이아웃: 좌측 시리즈 폴더 레일 + 우측 학년/유형 필터 및 교재 목록 */}
          <div className="flex flex-col sm:flex-row min-h-[320px] max-h-[60vh]">
            {/* 좌측: 시리즈 / 과정 분류 사이드바 */}
            <div className="sm:w-[195px] shrink-0 bg-slate-950/70 border-b sm:border-b-0 sm:border-r border-slate-800 p-2 overflow-y-auto custom-scroll flex sm:flex-col gap-1">
              <div className="hidden sm:block px-2 py-1 text-[10px] font-extrabold uppercase tracking-wider text-slate-500">
                시리즈 · 과정 분류
              </div>
              <button
                type="button"
                onClick={() => setSeriesFilter("ALL")}
                className={`px-2.5 py-1.5 rounded-lg text-xs font-extrabold flex items-center justify-between gap-2 transition-colors shrink-0 cursor-pointer ${
                  seriesFilter === "ALL"
                    ? "bg-sky-600/25 text-sky-200 border border-sky-500/40"
                    : "hover:bg-slate-800/80 text-slate-300 border border-transparent"
                }`}
              >
                <span className="truncate">전체 시리즈</span>
                <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-300">
                  {stageCounts.ALL}
                </span>
              </button>

              {seriesOptions.map((sr) => {
                const active = seriesFilter === sr.key;
                return (
                  <button
                    key={sr.key}
                    type="button"
                    onClick={() => setSeriesFilter(sr.key)}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-bold flex items-center justify-between gap-2 transition-colors shrink-0 cursor-pointer ${
                      active
                        ? "bg-sky-600/25 text-sky-200 border border-sky-500/40"
                        : sr.matched === 0
                          ? "opacity-45 hover:opacity-80 hover:bg-slate-800/50 text-slate-400 border border-transparent"
                          : "hover:bg-slate-800/80 text-slate-200 border border-transparent"
                    }`}
                  >
                    <span className="flex items-center gap-1.5 min-w-0">
                      <span className={`w-2 h-2 rounded-full shrink-0 ${seriesDotColor(sr.key)}`} />
                      <span className="truncate">{sr.label}</span>
                    </span>
                    <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-400 shrink-0">
                      {sr.matched}
                    </span>
                  </button>
                );
              })}
            </div>

            {/* 우측: 학년·단계 칩 + 교재유형 칩 + 결과 리스트 */}
            <div className="flex-1 min-w-0 flex flex-col">
              {/* 학년/단계 + 본교재/워크북 필터 바 */}
              <div className="px-3 py-2 bg-slate-900 border-b border-slate-800 flex flex-wrap items-center justify-between gap-2 shrink-0">
                <div className="flex flex-wrap items-center gap-1">
                  <span className="text-[10px] font-extrabold text-slate-500 mr-0.5">학년/단계:</span>
                  <button
                    type="button"
                    onClick={() => setGradeFilter("ALL")}
                    className={`px-2 py-0.5 rounded text-[11px] font-extrabold transition-colors cursor-pointer ${
                      gradeFilter === "ALL"
                        ? "bg-sky-500 text-white"
                        : "bg-slate-800 hover:bg-slate-700 text-slate-300"
                    }`}
                  >
                    전체
                  </button>
                  {gradeOptions.map((g) => (
                    <button
                      key={g.key}
                      type="button"
                      onClick={() => setGradeFilter(g.key)}
                      className={`px-2 py-0.5 rounded text-[11px] font-bold transition-colors cursor-pointer ${
                        gradeFilter === g.key
                          ? "bg-sky-500 text-white"
                          : g.count === 0
                            ? "bg-slate-800/40 text-slate-500 hover:text-slate-300"
                            : "bg-slate-800 hover:bg-slate-700 text-slate-200"
                      }`}
                    >
                      {g.label}
                      <span className="ml-1 text-[10px] opacity-75">{g.count}</span>
                    </button>
                  ))}
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  <span className="text-[10px] font-extrabold text-slate-500 mr-0.5">유형:</span>
                  {(
                    [
                      { id: "ALL", label: "전체" },
                      { id: "main", label: "📘 본교재" },
                      { id: "workbook", label: "📓 워크북" },
                      { id: "extra", label: "➕ 추가·평가" },
                    ] as const
                  ).map((rf) => (
                    <button
                      key={rf.id}
                      type="button"
                      onClick={() => setRoleFilter(rf.id)}
                      className={`px-2 py-0.5 rounded text-[11px] font-bold transition-colors cursor-pointer ${
                        roleFilter === rf.id
                          ? "bg-indigo-500 text-white"
                          : "bg-slate-800 hover:bg-slate-700 text-slate-300"
                      }`}
                    >
                      {rf.label}
                    </button>
                  ))}
                </div>
              </div>

              {/* 결과 본문 */}
              <div className="flex-1 overflow-y-auto custom-scroll p-3 space-y-3">
                {filteredItems.length === 0 ? (
                  <div className="py-12 text-center space-y-2">
                    <div className="text-sm font-bold text-slate-400">
                      선택한 분류 조건에 해당하는 교재가 없습니다.
                    </div>
                    {hasActiveFilter && (
                      <button
                        type="button"
                        onClick={resetFilters}
                        className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-xs font-extrabold text-white cursor-pointer"
                      >
                        전체 필터 초기화 ({catalog.length}건 보기)
                      </button>
                    )}
                  </div>
                ) : viewMode === "grouped" ? (
                  groupedSections.map((sec) => {
                    const isCollapsed = Boolean(collapsedSections[sec.sectionKey]);
                    return (
                      <div
                        key={sec.sectionKey}
                        className="rounded-xl border border-slate-800 bg-slate-950/40 overflow-hidden"
                      >
                        <button
                          type="button"
                          onClick={() => toggleSectionCollapse(sec.sectionKey)}
                          className="w-full px-3 py-1.5 bg-slate-800/75 hover:bg-slate-800 flex items-center justify-between text-left cursor-pointer"
                        >
                          <span className="text-xs font-extrabold text-slate-200 flex items-center gap-2">
                            <span className="text-slate-400 text-[10px]">{isCollapsed ? "▶" : "▼"}</span>
                            <span>{sec.sectionLabel}</span>
                          </span>
                          <span className="text-[11px] font-bold text-slate-400">
                            {sec.volumes.length}개 권 · {sec.itemCount}건
                          </span>
                        </button>

                        {!isCollapsed && (
                          <div className="p-2 space-y-1.5">
                            {sec.volumes.map((vol) => {
                              const hasSelectedInVol =
                                vol.mainItems.some((x) => x.sourceKey === selectedSourceKey) ||
                                vol.workbookItems.some((x) => x.sourceKey === selectedSourceKey) ||
                                vol.extraItems.some((x) => x.sourceKey === selectedSourceKey);

                              return (
                                <div
                                  key={vol.volumeKey}
                                  className={`rounded-lg border border-l-4 ${seriesCardBorderAccent(
                                    vol.seriesKey
                                  )} ${
                                    hasSelectedInVol
                                      ? "border-sky-500/70 bg-sky-950/25"
                                      : "border-slate-800 bg-slate-900/80"
                                  } px-3 py-2 flex flex-col gap-1.5`}
                                >
                                  <div className="flex items-center justify-between gap-2">
                                    <div className="flex items-center gap-2 min-w-0">
                                      <span className="text-xs font-black text-white truncate">
                                        {vol.volumeTitle}
                                      </span>
                                      <span className="text-[10px] px-1.5 py-0.2 rounded bg-slate-800 text-slate-400 border border-slate-700 shrink-0">
                                        {vol.seriesLabel}
                                      </span>
                                    </div>
                                    <span className="text-[10px] font-bold text-slate-500 shrink-0">
                                      {vol.totalCount}건
                                    </span>
                                  </div>

                                  {vol.mainItems.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="w-14 shrink-0 text-[11px] font-extrabold text-sky-300">
                                        📘 본교재
                                      </span>
                                      <div className="flex flex-wrap items-center gap-1 flex-1">
                                        {vol.mainItems.map(renderChip)}
                                      </div>
                                    </div>
                                  )}

                                  {vol.workbookItems.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="w-14 shrink-0 text-[11px] font-extrabold text-indigo-300">
                                        📓 워크북
                                      </span>
                                      <div className="flex flex-wrap items-center gap-1 flex-1">
                                        {vol.workbookItems.map(renderChip)}
                                      </div>
                                    </div>
                                  )}

                                  {vol.extraItems.length > 0 && (
                                    <div className="flex flex-wrap items-center gap-1.5">
                                      <span className="w-14 shrink-0 text-[11px] font-extrabold text-amber-300">
                                        ➕ 추가
                                      </span>
                                      <div className="flex flex-wrap items-center gap-1 flex-1">
                                        {vol.extraItems.map(renderChip)}
                                      </div>
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    );
                  })
                ) : (
                  <div className="divide-y divide-slate-800 rounded-xl border border-slate-800 bg-slate-950/50 overflow-hidden">
                    {sortedListItems.map((it) => {
                      const isSel = it.sourceKey === selectedSourceKey;
                      return (
                        <button
                          key={it.sourceKey}
                          type="button"
                          onClick={() => handleChoose(it.sourceKey)}
                          className={`w-full px-3 py-2 text-left flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                            isSel
                              ? "bg-sky-600/25 text-white"
                              : "hover:bg-slate-800/80 text-slate-200"
                          }`}
                        >
                          <div className="flex items-center gap-2 min-w-0">
                            <span
                              className={`shrink-0 text-[10px] px-1.5 py-0.5 rounded border font-extrabold ${stageBadgeClasses(
                                it.stage,
                                isSel
                              )}`}
                            >
                              {it.stageBadge}
                            </span>
                            <span className="truncate text-xs font-bold">{it.displayTitle}</span>
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0 text-[10px] font-bold">
                            <span className="px-1.5 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                              {it.gradeFilterLabel}
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded border ${
                                it.roleKey === "workbook"
                                  ? "bg-indigo-950/80 text-indigo-300 border-indigo-800"
                                  : it.roleKey === "extra"
                                    ? "bg-amber-950/80 text-amber-300 border-amber-800"
                                    : "bg-sky-950/80 text-sky-300 border-sky-800"
                              }`}
                            >
                              {it.roleLabel}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* 하단 상태 표시줄 */}
              <div className="px-3.5 py-1.5 bg-slate-950/90 border-t border-slate-800 flex flex-wrap items-center justify-between gap-2 text-[11px] font-bold text-slate-400 shrink-0">
                <span>
                  조건 일치 <strong className="text-sky-300">{filteredItems.length}</strong>건 / 전체{" "}
                  {catalog.length}건
                </span>
                <span className="flex items-center gap-2 text-[10px]">
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2 h-2 rounded-sm bg-emerald-500/50 border border-emerald-400" /> 초안
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2 h-2 rounded-sm bg-violet-500/50 border border-violet-400" /> 검수대기
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2 h-2 rounded-sm bg-slate-700 border border-slate-500" /> 출간 통합본
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="w-2 h-2 rounded-sm bg-amber-500/50 border border-amber-400" /> 추가·테스트
                  </span>
                </span>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
