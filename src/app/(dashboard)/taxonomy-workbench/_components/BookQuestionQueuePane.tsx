// src/app/(dashboard)/taxonomy-workbench/_components/BookQuestionQueuePane.tsx
"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";
import { isConfidentialExamText } from "@/lib/confidentialExamGuard";
import { isDraftEditionBookName } from "@/lib/questionLatestVersionFilter";
import {
  detectBookGradeLabel,
  difficultyBadgeClass,
  extractCuratedMeta,
  formatLocatorLabel,
  isExtraOrDerivedBookName,
  isLegacyAcademyMainOrWorkbookBookName,
  resolveQuestionCurriculumMeta,
  resolveQuestionThinkingMeta,
  type QueueFilterMode,
  type WorkbenchCategory,
  type WorkbenchItem,
  type WorkbenchThinking,
} from "../workbenchTypes";

interface BookQuestionQueuePaneProps {
  workbooks: string[];
  excludedBookTitleSet: Set<string>;
  isWorkbooksLoading: boolean;
  selectedBook: string;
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

type BundleSourceFilter = "ALL" | "PUBLISHER" | "EXTRA_POOL";

export default function BookQuestionQueuePane({
  workbooks,
  excludedBookTitleSet,
  isWorkbooksLoading,
  selectedBook,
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
        setRecentBooks(
          saved
            .filter(
              (b: any) =>
                typeof b === "string" &&
                !isConfidentialExamText(b) &&
                !isDraftEditionBookName(b) &&
                !isLegacyAcademyMainOrWorkbookBookName(b) &&
                !excludedBookTitleSet.has(b.normalize("NFC").trim())
            )
            .slice(0, 6)
        );
      }
    } catch {}
  }, [selectedBook, excludedBookTitleSet]);

  useEffect(() => {
    const onOutside = (e: MouseEvent) => {
      if (pickerWrapRef.current && !pickerWrapRef.current.contains(e.target as Node)) {
        setPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onOutside);
    return () => document.removeEventListener("mousedown", onOutside);
  }, []);

  const filteredBooks = useMemo(() => {
    const kw = bookSearch.trim().toLowerCase().replace(/\s+/g, "");
    return workbooks.filter((b) => {
      if (!b || isConfidentialExamText(b) || isDraftEditionBookName(b)) return false;
      const clean = b.normalize("NFC").trim();
      // 기존 학원(로지카 학원) 주교재 및 워크북 원천 비노출
      if (
        isLegacyAcademyMainOrWorkbookBookName(clean) ||
        excludedBookTitleSet.has(clean)
      ) {
        return false;
      }
      const isExtraPool = isExtraOrDerivedBookName(clean);
      if (bundleSourceFilter === "PUBLISHER" && isExtraPool) return false;
      if (bundleSourceFilter === "EXTRA_POOL" && !isExtraPool) return false;

      if (gradeFilter !== "ALL" && detectBookGradeLabel(clean) !== gradeFilter) {
        return false;
      }
      if (kw && !clean.toLowerCase().replace(/\s+/g, "").includes(kw)) {
        return false;
      }
      return true;
    });
  }, [workbooks, bookSearch, gradeFilter, bundleSourceFilter, excludedBookTitleSet]);

  const enrichedRows = useMemo(() => {
    return questions.map((q) => {
      const curr = resolveQuestionCurriculumMeta(
        q,
        catByUpper,
        itemByUpper,
        itemsByCatUpper
      );
      const thk = resolveQuestionThinkingMeta(q, thkByUpper);
      const curated = extractCuratedMeta(q.raw_source_tags).curated;
      const needsLeaf = curr.status !== "EXACT_LEAF";
      return { q, curr, thk, curated, needsLeaf };
    });
  }, [questions, catByUpper, itemByUpper, itemsByCatUpper, thkByUpper]);

  const stats = useMemo(() => {
    let curatedCount = 0;
    let needsLeafCount = 0;
    let hasThkCount = 0;
    for (const r of enrichedRows) {
      if (r.curated) curatedCount += 1;
      if (r.needsLeaf) needsLeafCount += 1;
      if (r.thk.hasThinking) hasThkCount += 1;
    }
    return {
      total: enrichedRows.length,
      curatedCount,
      uncuratedCount: enrichedRows.length - curatedCount,
      needsLeafCount,
      hasThkCount,
      noThkCount: enrichedRows.length - hasThkCount,
    };
  }, [enrichedRows]);

  const visibleRows = useMemo(() => {
    const kw = questionKeyword.trim().toLowerCase();
    return enrichedRows.filter((r) => {
      if (queueFilter === "NEEDS_LEAF" && !r.needsLeaf) return false;
      if (queueFilter === "HAS_THK" && !r.thk.hasThinking) return false;
      if (queueFilter === "NO_THK" && r.thk.hasThinking) return false;
      if (queueFilter === "UNCURATED" && r.curated) return false;

      if (!kw) return true;
      const loc = formatLocatorLabel(r.q).toLowerCase();
      const stem = String(r.q.question || "").toLowerCase();
      const cTitle = `${r.curr.leafTitle} ${r.curr.rawCode}`.toLowerCase();
      const tTitle = `${r.thk.leafTitle} ${r.thk.code}`.toLowerCase();
      return (
        loc.includes(kw) ||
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
      {/* 1. 교재 선택 헤더 */}
      <div ref={pickerWrapRef} className="p-3 border-b border-slate-200 relative shrink-0 space-y-2">
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-extrabold text-slate-500 uppercase tracking-wider">
            1. 대상 교재 선택
          </span>
          {isWorkbooksLoading && (
            <span className="text-[11px] font-bold text-amber-600 animate-pulse">
              목록 동기화 중...
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={() => setPickerOpen((o) => !o)}
          className="w-full px-3 py-2 rounded-xl border border-slate-300 hover:border-indigo-400 bg-slate-50 hover:bg-white text-left flex items-center justify-between gap-2 transition-all cursor-pointer shadow-2xs"
        >
          <span
            className={`text-xs font-extrabold truncate ${
              selectedBook ? "text-slate-900" : "text-slate-400"
            }`}
          >
            {selectedBook || "검수할 교재를 선택하세요..."}
          </span>
          <span className="text-slate-400 text-xs shrink-0">
            {pickerOpen ? "▲" : "▼"}
          </span>
        </button>

        {/* 최근 교재 칩 */}
        {!selectedBook && recentBooks.length > 0 && (
          <div className="flex flex-wrap gap-1 pt-0.5">
            {recentBooks.slice(0, 4).map((b) => (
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
                placeholder="교재·묶음 검색 (예: pull up, 원리셈, 추가문제)..."
                className="w-full px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-bold outline-none focus:border-indigo-500"
              />
              <div className="flex items-center justify-between gap-1">
                <div className="flex items-center gap-1">
                  {(
                    [
                      { id: "ALL", label: "전체 노출" },
                      { id: "PUBLISHER", label: "📕 출판 교재" },
                      { id: "EXTRA_POOL", label: "🗂️ 추가·파생·평가" },
                    ] as const
                  ).map(( opt ) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setBundleSourceFilter(opt.id)}
                      className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold cursor-pointer ${
                        bundleSourceFilter === opt.id
                          ? "bg-indigo-600 text-white"
                          : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
                <span className="text-[10px] font-bold text-slate-400">
                  학원 주교재·워크북 제외됨
                </span>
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
                filteredBooks.slice(0, 300).map((b) => (
                  <button
                    key={b}
                    type="button"
                    onClick={() => {
                      onSelectBook(b);
                      setPickerOpen(false);
                    }}
                    className={`w-full px-2.5 py-2 text-left text-xs font-bold rounded-lg flex items-center justify-between gap-2 cursor-pointer transition-colors ${
                      b === selectedBook
                        ? "bg-indigo-600 text-white"
                        : "text-slate-700 hover:bg-slate-100"
                    }`}
                  >
                    <span className="truncate">{b}</span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded shrink-0 ${
                        b === selectedBook
                          ? "bg-white/20 text-white"
                          : "bg-slate-100 text-slate-500"
                      }`}
                    >
                      {detectBookGradeLabel(b)}
                    </span>
                  </button>
                ))
              )}
            </div>
          </div>
        )}

        {/* 확정 진행률 바 */}
        {selectedBook && stats.total > 0 && (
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
                  ? "bg-indigo-600 text-white shadow-2xs"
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
            선택한 필터에 해당하는 문항이 없습니다.
          </div>
        ) : (
          visibleRows.map(({ q, curr, thk, curated }) => {
            const qid = String(q.question_id || "");
            const active = qid === selectedQuestionId;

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
                    : "hover:bg-slate-50 border-l-4 border-l-transparent"
                }`}
              >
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
                  {curated ? (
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
