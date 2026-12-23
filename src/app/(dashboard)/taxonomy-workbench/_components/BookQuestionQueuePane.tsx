// src/app/(dashboard)/taxonomy-workbench/_components/BookQuestionQueuePane.tsx
"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { isConfidentialExamText } from "@/lib/confidentialExamGuard";
import {
  detectBookGradeLabel,
  difficultyBadgeClass,
  extractCuratedMeta,
  extractHoldMeta,
  formatLocatorLabel,
  isExcludedWorkbenchEvalText,
  isExtraOrDerivedBookName,
  isLegacyAcademyMainOrWorkbookBookName,
  isWorkbenchDraftBookName,
  resolveQuestionCurriculumMeta,
  resolveQuestionThinkingMeta,
  type QueueFilterMode,
  type WorkbenchCategory,
  type WorkbenchItem,
  type WorkbenchThinking,
} from "../workbenchTypes";

interface BookQuestionQueuePaneProps {
  workbooks: string[];
  orderedDraftBooks: string[];
  draftBookTitleSet: Set<string>;
  excludedBookTitleSet: Set<string>;
  isWorkbooksLoading: boolean;
  selectedBook: string;
  isHoldQueueMode: boolean;
  previousBook: string;
  heldTotalCount: number;
  heldQuestionIdSet: Set<string>;
  onOpenHoldQueue: () => void;
  onExitHoldQueue: () => void;
  onSelectBook: (bookName: string) => void;
  questions: Record<string, any>[];
  isFetchingQuestions: boolean;
  selectedQuestionId: string;
  onSelectQuestion: (q: Record<string, any>) => void;
  queueFilter: QueueFilterMode;
  onChangeQueueFilter: (mode: QueueFilterMode) => void;
  catByUpper: Map<string, WorkbenchCategory>;
  itemByUpper: Map<string, WorkbenchItem>;
  itemsByCatUpper: Map<string, WorkbenchItem[]>;
  thkByUpper: Map<string, WorkbenchThinking>;
}

const GRADE_CHIPS = [
  "ALL",
  "단계형",
  "초1",
  "초2",
  "초3",
  "초4",
  "초5",
  "초6",
  "중1",
  "중2",
  "중3",
  "고등",
  "기타",
];

type BundleSourceFilter = "ALL" | "DRAFT" | "PUBLISHER" | "EXTRA_POOL";

export default function BookQuestionQueuePane({
  workbooks,
  orderedDraftBooks,
  draftBookTitleSet,
  excludedBookTitleSet,
  isWorkbooksLoading,
  selectedBook,
  isHoldQueueMode,
  previousBook,
  heldTotalCount,
  heldQuestionIdSet,
  onOpenHoldQueue,
  onExitHoldQueue,
  onSelectBook,
  questions,
  isFetchingQuestions,
  selectedQuestionId,
  onSelectQuestion,
  queueFilter,
  onChangeQueueFilter,
  catByUpper,
  itemByUpper,
  itemsByCatUpper,
  thkByUpper,
}: BookQuestionQueuePaneProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [bookSearch, setBookSearch] = useState("");
  const [gradeFilter, setGradeFilter] = useState("ALL");
  const [bundleSourceFilter, setBundleSourceFilter] = useState<BundleSourceFilter>("ALL");
  const [questionKeyword, setQuestionKeyword] = useState("");
  const [recentBooks, setRecentBooks] = useState<string[]>([]);
  const pickerWrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    try {
      const saved = JSON.parse(
        localStorage.getItem("logica_taxonomy_recent_books") || "[]"
      );
      if (Array.isArray(saved)) {
        const validRecent = saved
          .filter((b: any) => {
            if (typeof b !== "string") return false;
            const clean = b.normalize("NFC").trim();
            if (!clean) return false;
            if (isConfidentialExamText(clean) || isExcludedWorkbenchEvalText(clean)) {
              return false;
            }
            if (isWorkbenchDraftBookName(clean, draftBookTitleSet)) return true;
            if (
              isLegacyAcademyMainOrWorkbookBookName(clean, draftBookTitleSet) ||
              excludedBookTitleSet.has(clean)
            ) {
              return false;
            }
            return true;
          })
          .slice(0, 6);
        setRecentBooks(validRecent);
        if (validRecent.length !== saved.length) {
          localStorage.setItem(
            "logica_taxonomy_recent_books",
            JSON.stringify(validRecent)
          );
        }
      }
    } catch {}
  }, [selectedBook, excludedBookTitleSet, draftBookTitleSet]);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (pickerWrapRef.current && !pickerWrapRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, []);

  const draftCount = useMemo(() => {
    let cnt = 0;
    for (const b of workbooks) {
      const clean = String(b || "").normalize("NFC").trim();
      if (
        clean &&
        !isConfidentialExamText(clean) &&
        !isExcludedWorkbenchEvalText(clean) &&
        isWorkbenchDraftBookName(clean, draftBookTitleSet)
      ) {
        cnt += 1;
      }
    }
    return cnt;
  }, [workbooks, draftBookTitleSet]);

  const filteredBooks = useMemo(() => {
    const kw = bookSearch.trim().toLowerCase().replace(/\s+/g, "");
    const draftRankMap = new Map<string, number>();
    orderedDraftBooks.forEach((t, idx) => draftRankMap.set(t, idx));

    const matched = workbooks.filter((b) => {
      if (!b || isConfidentialExamText(b) || isExcludedWorkbenchEvalText(b)) {
        return false;
      }
      const clean = b.normalize("NFC").trim();
      const isDraft = isWorkbenchDraftBookName(clean, draftBookTitleSet);

      // 기존 학원 주교재·워크북 및 중간/분기평가 원천 비노출 (단, 전자칠판 가로 재배치용 개정 초안은 노출!)
      if (
        !isDraft &&
        (isLegacyAcademyMainOrWorkbookBookName(clean, draftBookTitleSet) ||
          excludedBookTitleSet.has(clean))
      ) {
        return false;
      }

      const isExtraPool = !isDraft && isExtraOrDerivedBookName(clean);
      if (bundleSourceFilter === "DRAFT" && !isDraft) return false;
      if (bundleSourceFilter === "PUBLISHER" && (isExtraPool || isDraft)) return false;
      if (bundleSourceFilter === "EXTRA_POOL" && !isExtraPool) return false;

      if (gradeFilter !== "ALL" && detectBookGradeLabel(clean) !== gradeFilter) {
        return false;
      }
      if (kw && !clean.toLowerCase().replace(/\s+/g, "").includes(kw)) {
        return false;
      }
      return true;
    });

    return [...matched].sort((a, b) => {
      const ca = a.normalize("NFC").trim();
      const cb = b.normalize("NFC").trim();
      const aDraft = isWorkbenchDraftBookName(ca, draftBookTitleSet) ? 0 : 1;
      const bDraft = isWorkbenchDraftBookName(cb, draftBookTitleSet) ? 0 : 1;
      if (aDraft !== bDraft) return aDraft - bDraft;
      if (aDraft === 0) {
        const ra = draftRankMap.get(ca) ?? 9999;
        const rb = draftRankMap.get(cb) ?? 9999;
        if (ra !== rb) return ra - rb;
      }
      return ca.localeCompare(cb, "ko", { numeric: true });
    });
  }, [
    workbooks,
    orderedDraftBooks,
    draftBookTitleSet,
    bookSearch,
    gradeFilter,
    bundleSourceFilter,
    excludedBookTitleSet,
  ]);

  const enrichedRows = useMemo(() => {
    return questions.map((q) => {
      const qid = String(q.question_id || "").trim();
      const curr = resolveQuestionCurriculumMeta(
        q,
        catByUpper,
        itemByUpper,
        itemsByCatUpper
      );
      const thk = resolveQuestionThinkingMeta(q, thkByUpper);
      const curated = extractCuratedMeta(q.raw_source_tags).curated;
      const held =
        heldQuestionIdSet.has(qid) || extractHoldMeta(q.raw_source_tags).held;
      const needsLeaf = curr.status !== "EXACT_LEAF";
      return { q, curr, thk, curated, held, needsLeaf };
    });
  }, [
    questions,
    catByUpper,
    itemByUpper,
    itemsByCatUpper,
    thkByUpper,
    heldQuestionIdSet,
  ]);

  const stats = useMemo(() => {
    let curatedCount = 0;
    let heldCount = 0;
    let needsLeafCount = 0;
    let hasThkCount = 0;
    for (const r of enrichedRows) {
      if (r.curated) curatedCount += 1;
      if (r.held) heldCount += 1;
      if (r.needsLeaf) needsLeafCount += 1;
      if (r.thk.hasThinking) hasThkCount += 1;
    }
    return {
      total: enrichedRows.length,
      curatedCount,
      heldCount,
      uncuratedCount: enrichedRows.length - curatedCount,
      needsLeafCount,
      hasThkCount,
      noThkCount: enrichedRows.length - hasThkCount,
    };
  }, [enrichedRows]);

  const visibleRows = useMemo(() => {
    const kw = questionKeyword.trim().toLowerCase();
    return enrichedRows.filter((r) => {
      if (queueFilter === "HELD" && !r.held) return false;
      if (queueFilter === "NEEDS_LEAF" && !r.needsLeaf) return false;
      if (queueFilter === "HAS_THK" && !r.thk.hasThinking) return false;
      if (queueFilter === "NO_THK" && r.thk.hasThinking) return false;
      if (queueFilter === "UNCURATED" && r.curated) return false;

      if (!kw) return true;
      const loc = formatLocatorLabel(r.q).toLowerCase();
      const bk = String(r.q.book_name || r.q.source_book_name || "").toLowerCase();
      const stem = String(r.q.question || "").toLowerCase();
      const cTitle = `${r.curr.leafTitle} ${r.curr.rawCode}`.toLowerCase();
      const tTitle = `${r.thk.leafTitle} ${r.thk.code}`.toLowerCase();
      return (
        loc.includes(kw) ||
        bk.includes(kw) ||
        stem.includes(kw) ||
        cTitle.includes(kw) ||
        tTitle.includes(kw)
      );
    });
  }, [enrichedRows, queueFilter, questionKeyword]);

  const progressPct =
    stats.total > 0 ? Math.round((stats.curatedCount / stats.total) * 100) : 0;

  return (
    <aside className="w-[300px] shrink-0 bg-white border-r border-slate-200 flex flex-col h-full overflow-hidden">
      {/* 1. 교재 선택 헤더 & 전 교재 재분류 보류함 진입 장치 */}
      <div ref={pickerWrapRef} className="p-3 border-b border-slate-200 relative shrink-0 space-y-2">
        <div className="flex items-center justify-between gap-1.5">
          <span className="text-[11px] font-extrabold text-slate-500 uppercase tracking-wider">
            1. 대상 교재 선택
          </span>
          {isWorkbooksLoading ? (
            <span className="text-[11px] font-bold text-amber-600 animate-pulse">
              목록 동기화 중...
            </span>
          ) : (
            <button
              type="button"
              onClick={() => (isHoldQueueMode ? onExitHoldQueue() : onOpenHoldQueue())}
              className={`px-2 py-0.5 rounded-lg border text-[11px] font-extrabold transition-colors cursor-pointer ${
                isHoldQueueMode
                  ? "bg-amber-500 text-white border-amber-600 shadow-2xs"
                  : heldTotalCount > 0
                    ? "bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300"
                    : "bg-slate-100 hover:bg-slate-200 text-slate-600 border-slate-200"
              }`}
              title="보류(재분류 후보)로 담아둔 모든 문항을 한곳에 모아서 집중 재분류합니다"
            >
              📌 보류함 ({heldTotalCount})
            </button>
          )}
        </div>

        {isHoldQueueMode && (
          <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-300 space-y-1.5">
            <div className="flex items-center justify-between gap-1.5">
              <span className="text-xs font-black text-amber-950">
                📌 재분류 후보 보류함 ({stats.heldCount}문항)
              </span>
              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={onOpenHoldQueue}
                  className="px-2 py-0.5 rounded bg-white hover:bg-amber-100 border border-amber-300 text-amber-900 text-[10px] font-extrabold cursor-pointer"
                  title="보류함 목록 새로고침"
                >
                  🔄
                </button>
                <button
                  type="button"
                  onClick={onExitHoldQueue}
                  className="px-2 py-0.5 rounded bg-white hover:bg-slate-100 border border-slate-300 text-slate-700 text-[10px] font-extrabold cursor-pointer"
                >
                  {previousBook ? "← 이전 교재" : "닫기 ✕"}
                </button>
              </div>
            </div>
            <p className="text-[10px] font-bold text-amber-800 leading-snug">
              전 교재에서 보류한 재분류 후보 모음입니다. 새 분류로 이동하거나 확정하면 보류가 자동 해제됩니다.
            </p>
          </div>
        )}

        <button
          type="button"
          onClick={() => setPickerOpen((o) => !o)}
          className="w-full px-3 py-2 rounded-xl border border-slate-300 hover:border-indigo-400 bg-slate-50 hover:bg-white text-left flex items-center justify-between gap-2 transition-all cursor-pointer shadow-2xs"
        >
          <div className="flex items-center gap-1.5 min-w-0">
            {!isHoldQueueMode &&
              selectedBook &&
              isWorkbenchDraftBookName(selectedBook, draftBookTitleSet) && (
                <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-800 border border-emerald-300 text-[10px] font-black shrink-0">
                  개정초안
                </span>
              )}
            <span
              className={`text-xs font-extrabold truncate ${
                selectedBook && !isHoldQueueMode ? "text-slate-900" : "text-slate-500"
              }`}
            >
              {isHoldQueueMode
                ? "다른 일반 교재로 전환..."
                : selectedBook || "검수할 교재를 선택하세요..."}
            </span>
          </div>
          <span className="text-slate-400 text-xs shrink-0">
            {pickerOpen ? "▲" : "▼"}
          </span>
        </button>

        {/* 최근 작업 중인 개정 초안 또는 최근 열람 교재 빠른 진입 칩 */}
        {!selectedBook && (orderedDraftBooks.length > 0 || recentBooks.length > 0) && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {orderedDraftBooks.slice(0, 3).map((b) => (
              <button
                key={`draft-${b}`}
                type="button"
                onClick={() => {
                  onSelectBook(b);
                  setPickerOpen(false);
                }}
                className="px-2 py-0.5 rounded-md bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-[11px] font-extrabold truncate max-w-full cursor-pointer"
                title={`전자칠판 가로 재배치 개정 초안: ${b}`}
              >
                🖥️ {b}
              </button>
            ))}
            {recentBooks
              .filter((b) => !orderedDraftBooks.slice(0, 3).includes(b))
              .slice(0, Math.max(1, 4 - Math.min(3, orderedDraftBooks.length)))
              .map((b) => (
                <button
                  key={b}
                  type="button"
                  onClick={() => {
                    onSelectBook(b);
                    setPickerOpen(false);
                  }}
                  className="px-2 py-0.5 rounded-md bg-slate-100 hover:bg-indigo-50 hover:text-indigo-700 text-slate-600 text-[11px] font-bold truncate max-w-full cursor-pointer"
                >
                  🕘 {b}
                </button>
              ))}
          </div>
        )}

        {/* 드롭다운 팝오버 */}
        {pickerOpen && (
          <div className="absolute left-3 right-3 top-[74px] z-50 w-[390px] bg-white rounded-2xl border border-slate-200 shadow-2xl p-3 space-y-2.5">
            <div className="space-y-1.5">
              <input
                type="text"
                autoFocus
                value={bookSearch}
                onChange={(e) => setBookSearch(e.target.value)}
                placeholder="교재·개정초안 검색 (예: 개정 초안, pull up, 원리셈, 추가문제)..."
                className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-bold outline-none focus:border-indigo-500"
              />
              <div className="flex flex-wrap items-center justify-between gap-1">
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { id: "ALL", label: "전체 노출" },
                      { id: "DRAFT", label: `🖥️ 개정초안 (${draftCount})` },
                      { id: "PUBLISHER", label: "📕 출판 교재" },
                      { id: "EXTRA_POOL", label: "🗂️ 추가·파생 풀" },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setBundleSourceFilter(opt.id)}
                      className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold cursor-pointer ${
                        bundleSourceFilter === opt.id
                          ? opt.id === "DRAFT"
                            ? "bg-emerald-600 text-white"
                            : "bg-indigo-600 text-white"
                          : opt.id === "DRAFT"
                            ? "bg-emerald-50 text-emerald-800 border border-emerald-200 hover:bg-emerald-100"
                            : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap gap-1">
              {GRADE_CHIPS.map((g) => (
                <button
                  key={g}
                  type="button"
                  onClick={() => setGradeFilter(g)}
                  className={`px-2 py-0.5 rounded-md text-[11px] font-bold cursor-pointer ${
                    gradeFilter === g
                      ? "bg-slate-900 text-white"
                      : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                  }`}
                >
                  {g === "ALL" ? "전체" : g}
                </button>
              ))}
            </div>

            {recentBooks.length > 0 && !bookSearch && (
              <div className="border-t border-slate-100 pt-2">
                <div className="text-[10px] font-bold text-slate-400 mb-1">
                  최근 작업 교재
                </div>
                <div className="flex flex-wrap gap-1">
                  {recentBooks.map((b) => (
                    <button
                      key={b}
                      type="button"
                      onClick={() => {
                        onSelectBook(b);
                        setPickerOpen(false);
                      }}
                      className="px-2 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-[11px] font-bold truncate max-w-[175px] cursor-pointer"
                    >
                      {b}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div className="max-h-[300px] overflow-y-auto divide-y divide-slate-100 border-t border-slate-100 pt-1 custom-scroll">
              {filteredBooks.length === 0 ? (
                <div className="py-8 text-center text-xs font-bold text-slate-400">
                  조건에 맞는 교재가 없습니다.
                </div>
              ) : (
                filteredBooks.slice(0, 300).map((b) => {
                  const isDraftItem = isWorkbenchDraftBookName(b, draftBookTitleSet);
                  const isSel = b === selectedBook;
                  return (
                    <button
                      key={b}
                      type="button"
                      onClick={() => {
                        onSelectBook(b);
                        setPickerOpen(false);
                      }}
                      className={`w-full px-2.5 py-2 text-left text-xs font-bold rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                        isSel
                          ? "bg-indigo-600 text-white"
                          : isDraftItem
                            ? "text-slate-900 bg-emerald-50/40 hover:bg-emerald-50"
                            : "text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      <div className="flex items-center gap-1.5 min-w-0">
                        {isDraftItem && (
                          <span
                            className={`px-1.5 py-0.5 rounded text-[10px] font-black shrink-0 ${
                              isSel
                                ? "bg-white/20 text-white"
                                : "bg-emerald-100 text-emerald-800 border border-emerald-200"
                            }`}
                          >
                            개정초안
                          </span>
                        )}
                        <span className="truncate">{b}</span>
                      </div>
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${
                          isSel
                            ? "bg-white/20 text-white"
                            : "bg-slate-100 text-slate-500"
                        }`}
                      >
                        {detectBookGradeLabel(b)}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        )}

        {/* 확정 진행률 바 */}
        {selectedBook && !isHoldQueueMode && stats.total > 0 && (
          <div className="pt-1 space-y-1">
            <div className="flex items-center justify-between text-[11px] font-bold">
              <span className="text-slate-600">
                분류 확정{" "}
                <strong className="text-emerald-700 font-black">
                  {stats.curatedCount}
                </strong>{" "}
                / {stats.total}문항
              </span>
              <span className="text-emerald-700 font-extrabold">{progressPct}%</span>
            </div>
            <div className="w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
              <div
                className="h-full bg-emerald-500 transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
          </div>
        )}
      </div>

      {/* 2. 상태 필터 칩 & 교재 내 검색 */}
      <div className="p-2.5 border-b border-slate-200 bg-slate-50/70 space-y-2 shrink-0">
        <div className="flex flex-wrap gap-1">
          {(
            [
              { id: "ALL", label: `전체 (${stats.total})` },
              {
                id: "HELD",
                label: `📌 보류중 (${stats.heldCount})`,
              },
              {
                id: "NEEDS_LEAF",
                label: `⚠️ 말단미달 (${stats.needsLeafCount})`,
              },
              {
                id: "UNCURATED",
                label: `⏳ 미확정 (${stats.uncuratedCount})`,
              },
              { id: "HAS_THK", label: `🧠 사고력 (${stats.hasThkCount})` },
              { id: "NO_THK", label: `📘 교과전용 (${stats.noThkCount})` },
            ] as const
          ).map((f) => (
            <button
              key={f.id}
              type="button"
              onClick={() => onChangeQueueFilter(f.id)}
              className={`px-2 py-1 rounded-lg text-[11px] font-extrabold transition-all cursor-pointer ${
                queueFilter === f.id
                  ? f.id === "HELD"
                    ? "bg-amber-500 text-white shadow-2xs"
                    : "bg-indigo-600 text-white shadow-2xs"
                  : f.id === "HELD" && stats.heldCount > 0
                    ? "bg-amber-50 text-amber-900 border border-amber-300 hover:bg-amber-100"
                    : "bg-white text-slate-600 border border-slate-200 hover:bg-slate-100"
              }`}
            >
              {f.label}
            </button>
          ))}
        </div>

        <input
          type="text"
          value={questionKeyword}
          onChange={(e) => setQuestionKeyword(e.target.value)}
          placeholder="쪽·번호·발문·분류명 필터..."
          className="w-full px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-medium outline-none focus:border-indigo-400"
        />
      </div>

      {/* 3. 문항 리스트 */}
      <div className="flex-1 overflow-y-auto divide-y divide-slate-100 custom-scroll">
        {isFetchingQuestions ? (
          <div className="p-8 text-center space-y-2">
            <div className="w-6 h-6 mx-auto border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
            <p className="text-xs font-bold text-slate-500">
              교재 문항을 불러오는 중입니다...
            </p>
          </div>
        ) : !selectedBook ? (
          <div className="p-8 text-center text-xs font-bold text-slate-400 leading-relaxed">
            상단에서 교재를 선택하면
            <br />
            문항별 교과(D8)·사고력(THK) 분류 상태가 표시됩니다.
          </div>
        ) : visibleRows.length === 0 ? (
          <div className="p-8 text-center text-xs font-bold text-slate-400">
            {isHoldQueueMode
              ? "현재 재분류 후보로 보류 중인 문항이 없습니다."
              : "선택한 필터에 해당하는 문항이 없습니다."}
          </div>
        ) : (
          visibleRows.map(({ q, curr, thk, curated, held }) => {
            const qid = String(q.question_id || "");
            const active = qid === selectedQuestionId;
            const originBook = String(q.book_name || q.source_book_name || "").trim();

            const currBadgeStyle =
              curr.status === "EXACT_LEAF"
                ? "bg-indigo-50 text-indigo-700 border-indigo-200"
                : curr.status === "CATEGORY_ONLY"
                  ? "bg-amber-50 text-amber-800 border-amber-300"
                  : "bg-rose-50 text-rose-700 border-rose-300";

            return (
              <button
                key={qid}
                id={`wb-q-${qid}`}
                type="button"
                onClick={() => onSelectQuestion(q)}
                className={`w-full px-3 py-2.5 text-left transition-all cursor-pointer flex flex-col gap-1.5 ${
                  active
                    ? "bg-indigo-50/90 border-l-4 border-l-indigo-600"
                    : held
                      ? "bg-amber-50/40 hover:bg-amber-50/70 border-l-4 border-l-amber-400"
                      : "hover:bg-slate-50 border-l-4 border-l-transparent"
                }`}
              >
                {isHoldQueueMode && originBook && (
                  <div
                    className="text-[10px] font-extrabold text-indigo-700 truncate"
                    title={originBook}
                  >
                    📖 {originBook}
                  </div>
                )}

                <div className="flex items-center justify-between gap-1.5">
                  <div className="flex items-center gap-1.5 min-w-0">
                    <span
                      className={`text-xs font-black truncate ${
                        active ? "text-indigo-900" : "text-slate-800"
                      }`}
                    >
                      {formatLocatorLabel(q)}
                    </span>
                    {q.difficulty && q.difficulty !== "미지정" && (
                      <span
                        className={`px-1.5 py-0.2 rounded border text-[10px] font-bold shrink-0 ${difficultyBadgeClass(
                          q.difficulty
                        )}`}
                      >
                        {q.difficulty}
                      </span>
                    )}
                  </div>
                  {held ? (
                    <span
                      className="px-1.5 py-0.5 rounded-full bg-amber-500 text-white text-[10px] font-extrabold shrink-0"
                      title="재분류 후보로 보류 중"
                    >
                      📌 보류
                    </span>
                  ) : curated ? (
                    <span
                      className="px-1.5 py-0.5 rounded-full bg-emerald-100 text-emerald-800 text-[10px] font-extrabold shrink-0"
                      title="분류 확정 완료"
                    >
                      ✓ 확정
                    </span>
                  ) : (
                    <span className="w-2 h-2 rounded-full bg-slate-300 shrink-0" />
                  )}
                </div>

                {/* 교과 분류 미니 배지 */}
                <div
                  className={`px-2 py-0.5 rounded-md border text-[11px] font-bold truncate ${currBadgeStyle}`}
                  title={curr.breadcrumb}
                >
                  📚{" "}
                  {curr.status === "CATEGORY_ONLY"
                    ? `[D7만] ${curr.leafTitle}`
                    : curr.leafTitle}
                </div>

                {/* 사고력 분류 미니 배지 */}
                <div
                  className={`px-2 py-0.5 rounded-md border text-[11px] font-bold truncate ${
                    thk.hasThinking
                      ? "bg-amber-50/80 text-amber-900 border-amber-200"
                      : "bg-slate-50 text-slate-400 border-slate-200/70"
                  }`}
                  title={thk.breadcrumb}
                >
                  🧠 {thk.hasThinking ? thk.leafTitle : "교과 전용 (THK 없음)"}
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
}
