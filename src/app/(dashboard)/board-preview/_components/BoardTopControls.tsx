"use client";

import React from "react";
import Link from "next/link";
import BoardPreviewBookSelector from "@/components/board-preview/BoardPreviewBookSelector";
import {
  type SplitMode,
  type SeriesThemeKey,
  type ConceptViewMode,
  type NpCategoryKey,
  type NpVisibilityMap,
  type PreviewProblem,
  type PreviewNonProblem,
  NP_VISIBILITY_META,
  NP_VISIBILITY_STORAGE_KEY,
  NP_TYPE_LABEL,
  SERIES_THEMES,
  classifyNonProblemCategory,
} from "../_lib/typesAndThemes";

export interface BoardTopControlsProps {
  books: any[];
  batches: any[];
  selectedSourceKey: string;
  setSelectedSourceKey: React.Dispatch<React.SetStateAction<string>>;
  sourceMeta: Record<string, any> | null;
  loading: boolean;
  errorMsg: string;
  selectedPage: number;
  setSelectedPage: React.Dispatch<React.SetStateAction<number>>;
  setSlideCursor: React.Dispatch<React.SetStateAction<number>>;
  splitMode: SplitMode;
  setSplitMode: React.Dispatch<React.SetStateAction<SplitMode>>;
  imgScale: number;
  setImgScale: React.Dispatch<React.SetStateAction<number>>;
  themeKey: SeriesThemeKey;
  setThemeKey: React.Dispatch<React.SetStateAction<SeriesThemeKey>>;
  conceptViewMode: ConceptViewMode;
  setConceptViewMode: React.Dispatch<React.SetStateAction<ConceptViewMode>>;
  npVisibility: NpVisibilityMap;
  setNpVisibility: React.Dispatch<React.SetStateAction<NpVisibilityMap>>;
  cutProblems: PreviewProblem[];
  slidePlansByPage: Record<string, string[][]>;
  slidePlanSaving: boolean;
  qCutDrawerOpen: boolean;
  setQCutDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  hiddenDrawerOpen: boolean;
  setHiddenDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  actionBusy: boolean;
  pageJumpInput: string;
  setPageJumpInput: React.Dispatch<React.SetStateAction<string>>;
  loadSourceData: (key: string, preserveSelection?: boolean) => Promise<void>;
  toggleNpCategory: (key: NpCategoryKey) => void;
  npCategoryCounts: Record<NpCategoryKey, number>;
  qProblems: PreviewProblem[];
  individuallyHiddenNps: PreviewNonProblem[];
  pages: number[];
  pageItemCounts: Record<number, number>;
  prevAvailablePage: number | null;
  nextAvailablePage: number | null;
  jumpToPageNumber: (raw: string | number) => void;
  pageToggleMutedCoreNps: PreviewNonProblem[];
  hasCustomSlidePlan: boolean;
  resetCurrentPageSlidePlan: () => void;
  toggleNonProblemHidden: (np: PreviewNonProblem, nextHidden: boolean) => Promise<void>;
  setProblemsExcluded: (targetProbs: PreviewProblem[], excluded: boolean, askConfirm?: boolean) => Promise<void>;
}

export function BoardTopControls({
  books,
  batches,
  selectedSourceKey,
  setSelectedSourceKey,
  sourceMeta,
  loading,
  errorMsg,
  selectedPage,
  setSelectedPage,
  setSlideCursor,
  splitMode,
  setSplitMode,
  imgScale,
  setImgScale,
  themeKey,
  setThemeKey,
  conceptViewMode,
  setConceptViewMode,
  npVisibility,
  setNpVisibility,
  cutProblems,
  slidePlansByPage,
  slidePlanSaving,
  qCutDrawerOpen,
  setQCutDrawerOpen,
  hiddenDrawerOpen,
  setHiddenDrawerOpen,
  actionBusy,
  pageJumpInput,
  setPageJumpInput,
  loadSourceData,
  toggleNpCategory,
  npCategoryCounts,
  qProblems,
  individuallyHiddenNps,
  pages,
  pageItemCounts,
  prevAvailablePage,
  nextAvailablePage,
  jumpToPageNumber,
  pageToggleMutedCoreNps,
  hasCustomSlidePlan,
  resetCurrentPageSlidePlan,
  toggleNonProblemHidden,
  setProblemsExcluded,
}: BoardTopControlsProps) {
  return (
    <>
        {/* 상단 컨트롤 바 */}
        <div className="relative z-[60] rounded-xl bg-slate-800/95 border border-slate-700 px-3.5 py-2.5 flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <span className="text-base font-black text-white">🖥️ 전자칠판 상하분할 가로 프리뷰</span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-400/20 text-amber-300 font-bold border border-amber-400/30">
              A4 상·중·하 분할 풀폭
            </span>
          </div>

          <BoardPreviewBookSelector
            books={books}
            batches={batches}
            selectedSourceKey={selectedSourceKey}
            onSelectSourceKey={(nextKey) => setSelectedSourceKey(nextKey)}
          />

          <button
            type="button"
            disabled={loading || !selectedSourceKey}
            onClick={() => loadSourceData(selectedSourceKey, true)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-200 disabled:opacity-40"
            title="DB의 최신 수정 내역(이미지·텍스트)을 현재 페이지 위치를 유지한 채 새로 불러옵니다."
          >
            🔄 새로고침
          </button>

          {/* 쪽 선택 + 쪽 번호 직접 입력 이동 */}
          <div className="flex items-center gap-1 bg-slate-900 rounded-lg border border-slate-700 px-1.5 py-1">
            <button
              type="button"
              className="px-2 py-0.5 text-xs font-bold rounded hover:bg-slate-800 disabled:opacity-30"
              disabled={prevAvailablePage === null}
              onClick={() => {
                if (prevAvailablePage !== null) {
                  setSelectedPage(prevAvailablePage);
                  setSlideCursor(0);
                }
              }}
            >
              ◀ 이전 쪽
            </button>
            <select
              className="bg-transparent text-xs font-extrabold text-sky-300 px-1.5 py-0.5"
              value={pages.includes(selectedPage) ? selectedPage : pages[0] || 0}
              onChange={(e) => {
                setSelectedPage(Number(e.target.value));
                setSlideCursor(0);
              }}
            >
              {pages.map((pg) => (
                <option key={pg} value={pg} className="bg-slate-900 text-white">
                  교재 {pg}쪽 ({pageItemCounts[pg] || 0}){slidePlansByPage[String(pg)]?.length ? " ★수동구간" : ""}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="px-2 py-0.5 text-xs font-bold rounded hover:bg-slate-800 disabled:opacity-30"
              disabled={nextAvailablePage === null}
              onClick={() => {
                if (nextAvailablePage !== null) {
                  setSelectedPage(nextAvailablePage);
                  setSlideCursor(0);
                }
              }}
            >
              다음 쪽 ▶
            </button>
            <div className="h-3.5 w-px bg-slate-700 mx-0.5" />
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                jumpToPageNumber(pageJumpInput);
              }}
            >
              <input
                type="text"
                inputMode="numeric"
                value={pageJumpInput}
                onChange={(e) => setPageJumpInput(e.target.value.replace(/[^\d]/g, ""))}
                placeholder="쪽 입력"
                className="w-14 bg-slate-800 border border-slate-600 focus:border-sky-400 focus:outline-none rounded px-1.5 py-0.5 text-xs font-extrabold text-center text-white placeholder:text-slate-500"
              />
              <button
                type="submit"
                disabled={!pageJumpInput || pages.length === 0}
                className="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-black disabled:opacity-35"
                title="입력한 쪽 번호로 즉시 이동합니다 (해당 쪽이 비어 있으면 가장 가까운 수록 쪽으로 이동)"
              >
                이동
              </button>
            </form>
          </div>

          {/* A4 상하 분할 방식 */}
          <div className="flex items-center gap-1 bg-slate-900 rounded-lg border border-slate-700 p-1 text-[11px] font-bold">
            {(
              [
                ["auto_band", "자동 상하분할"],
                ["band_2", "상·하 2분할"],
                ["band_3", "상·중·하 3분할"],
                ["focus_1", "1문제 풀폭"],
              ] as Array<[SplitMode, string]>
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setSplitMode(k);
                  setSlideCursor(0);
                }}
                className={`px-2 py-0.5 rounded ${splitMode === k ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"}`}
              >
                {lbl}
              </button>
            ))}
            {hasCustomSlidePlan && (
              <button
                type="button"
                disabled={slidePlanSaving}
                onClick={resetCurrentPageSlidePlan}
                className="ml-1 px-2 py-0.5 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-black transition disabled:opacity-50"
                title="이 쪽에 수동으로 설정한 구간 분할·병합을 해제하고 자동 분할 방식으로 되돌립니다."
              >
                📌 수동 구간 · ↺ 자동 복원
              </button>
            )}
          </div>
          <div className="flex items-center gap-1 bg-slate-900 rounded-lg border border-slate-700 p-1 text-[11px] font-bold">
            {(
              [
                [0.74, "그림 작게"],
                [0.92, "그림 기본(80%)"],
                [1.15, "그림 크게(100%)"],
                [1.38, "그림 최대"],
                [2.4, "가로 최대(3/4)"],
              ] as Array<[number, string]>
            ).map(([sc, lbl]) => (
              <button
                key={sc}
                type="button"
                onClick={() => setImgScale(sc)}
                className={`px-2 py-0.5 rounded ${imgScale === sc ? "bg-sky-600 text-white" : "text-slate-400 hover:text-white"}`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {/* 시리즈 테마 */}
          <select
            className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs font-bold text-slate-200"
            value={themeKey}
            onChange={(e) => setThemeKey(e.target.value as SeriesThemeKey)}
          >
            {Object.entries(SERIES_THEMES).map(([k, v]) => (
              <option key={k} value={k}>
                🎨 {v.name}
              </option>
            ))}
          </select>

          {/* 비문항 표시 모드 */}
          <button
            type="button"
            onClick={() => setConceptViewMode((m) => (m === "card_image" ? "reflow_text" : "card_image"))}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-bold text-sky-300 hover:border-sky-500"
          >
            {conceptViewMode === "card_image" ? "📘 비문항: 원본 카드" : "📘 비문항: 칠판 조판"}
          </button>

          <div className="flex-1" />

          <Link
            href="/manuscript-review"
            className="px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs font-bold text-white"
          >
            ← 원고 검수
          </Link>
        </div>

        {/* 비문항 유형별 On/Off 스위치 바 + 애매한 Q 문항 커트 & 숨김 복구 도구 */}
        <div className="relative rounded-xl bg-slate-800/85 border border-slate-700/90 px-3.5 py-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11.5px] font-black text-sky-300 mr-1">📘 비문항 표시 ON/OFF:</span>
          {NP_VISIBILITY_META.map(({ key, label, desc }) => {
            const on = Boolean(npVisibility[key]);
            const cnt = npCategoryCounts[key] || 0;
            return (
              <button
                key={key}
                type="button"
                onClick={() => toggleNpCategory(key)}
                title={`${desc} (${on ? "현재 표시 중 — 클릭 시 숨김" : "현재 숨김 — 클릭 시 표시"})`}
                className={`px-2.5 py-1 rounded-full text-[11.5px] font-extrabold border transition flex items-center gap-1 ${
                  on
                    ? "bg-sky-600/90 border-sky-400 text-white shadow-2xs"
                    : "bg-slate-900/90 border-slate-700 text-slate-400 hover:text-slate-200 hover:border-slate-500"
                }`}
              >
                <span>{on ? "●" : "○"}</span>
                <span>{label}</span>
                <span className={`text-[10.5px] px-1.5 rounded-full ${on ? "bg-white/20 text-white" : "bg-slate-800 text-slate-500"}`}>
                  {cnt}
                </span>
              </button>
            );
          })}

          <div className="flex-1" />

          {/* 애매한 Q 문항 빠른 확인·커트 팝오버 */}
          {qProblems.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setQCutDrawerOpen((v) => !v);
                  setHiddenDrawerOpen(false);
                }}
                className="px-3 py-1 rounded-full bg-rose-600 hover:bg-rose-500 text-white text-[11.5px] font-black shadow-xs flex items-center gap-1.5"
                title="문항 번호 없이 'Q'로 들어간 문항들을 한눈에 확인하고 불필요한 항목을 즉시 커트합니다."
              >
                <span>✂️ Q 문항 점검·커트 ({qProblems.length})</span>
              </button>

              {qCutDrawerOpen && (
                <div className="absolute right-0 top-9 w-[500px] max-w-[92vw] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3.5 z-50 space-y-2.5">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <div>
                      <div className="text-xs font-black text-rose-700">✂️ &lsquo;Q&rsquo; 문항 빠른 점검 · 커트 ({qProblems.length}건)</div>
                      <div className="text-[11px] text-slate-500">개념 상자 캡션이나 제목이 Q로 잘못 들어간 경우 클릭 한 번으로 커트하세요.</div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {sourceMeta?.edition_status !== "PUBLISHED" && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void setProblemsExcluded(qProblems, true, true)}
                          className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-black disabled:opacity-50"
                        >
                          ✂️ 전체 일괄 커트
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setQCutDrawerOpen(false)}
                        className="px-2 py-1 text-xs font-bold text-slate-400 hover:text-slate-700"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                  <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
                    {qProblems.map((qp) => (
                      <div
                        key={qp.question_id}
                        className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPage(qp.page_number);
                            setSlideCursor(0);
                            setQCutDrawerOpen(false);
                          }}
                          className="flex-1 min-w-0 text-left hover:text-indigo-700"
                        >
                          <div className="text-[11px] font-black text-slate-700">
                            p.{qp.page_number} · {qp.corner_name || qp.sub_unit || "본문"} · Q{qp.sub_num ? `(${qp.sub_num})` : ""}
                          </div>
                          <div className="text-xs text-slate-600 truncate mt-0.5">{qp.question || "(텍스트 없음)"}</div>
                        </button>
                        {sourceMeta?.edition_status !== "PUBLISHED" && (
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => void setProblemsExcluded([qp], true, false)}
                            className="shrink-0 px-2.5 py-1 rounded-lg bg-rose-100 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 text-xs font-black transition disabled:opacity-50"
                          >
                            ✂️ 커트
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 커트된 문항 & 개별 숨긴 비문항 복구 관리 팝오버 */}
          {(cutProblems.length > 0 || individuallyHiddenNps.length > 0) && (
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setHiddenDrawerOpen((v) => !v);
                  setQCutDrawerOpen(false);
                }}
                className="px-3 py-1 rounded-full bg-slate-700 hover:bg-slate-600 border border-slate-500 text-slate-100 text-[11.5px] font-extrabold flex items-center gap-1"
              >
                <span>🗂️ 커트·숨김 관리 ({cutProblems.length + individuallyHiddenNps.length})</span>
              </button>

              {hiddenDrawerOpen && (
                <div className="absolute right-0 top-9 w-[500px] max-w-[92vw] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3.5 z-50 space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <span className="text-xs font-black text-slate-800">
                      🗂️ 커트된 문항 ({cutProblems.length}) · 개별 숨긴 비문항 ({individuallyHiddenNps.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => setHiddenDrawerOpen(false)}
                      className="px-2 py-1 text-xs font-bold text-slate-400 hover:text-slate-700"
                    >
                      ✕
                    </button>
                  </div>
                  <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
                    {cutProblems.map((cp) => (
                      <div
                        key={`cut-${cp.question_id}`}
                        className="rounded-xl border border-rose-100 bg-rose-50/50 px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[11px] font-black text-rose-800">
                            [커트 문항] p.{cp.page_number} · {cp.question_number}
                            {cp.sub_num ? `(${cp.sub_num})` : ""}
                          </div>
                          <div className="text-xs text-slate-600 truncate">{cp.question || "(텍스트 없음)"}</div>
                        </div>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void setProblemsExcluded([cp], false, false)}
                          className="shrink-0 px-2.5 py-1 rounded-lg bg-white hover:bg-emerald-600 text-emerald-700 hover:text-white border border-emerald-300 text-xs font-black transition disabled:opacity-50"
                        >
                          ↩️ 복구
                        </button>
                      </div>
                    ))}
                    {individuallyHiddenNps.map((hn) => (
                      <div
                        key={`hnp-${hn.non_problem_id}`}
                        className="rounded-xl border border-sky-100 bg-sky-50/50 px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[11px] font-black text-sky-800">
                            [숨긴 비문항 · {NP_TYPE_LABEL[hn.block_type] || hn.block_type}] p.{hn.page_number} {hn.title ? `· ${hn.title}` : ""}
                          </div>
                          <div className="text-xs text-slate-600 truncate">{hn.content}</div>
                        </div>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void toggleNonProblemHidden(hn, false)}
                          className="shrink-0 px-2.5 py-1 rounded-lg bg-white hover:bg-sky-600 text-sky-700 hover:text-white border border-sky-300 text-xs font-black transition disabled:opacity-50"
                        >
                          ↩️ 다시 표시
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {sourceMeta?.apply_in_progress && (
          <div className="rounded-xl bg-amber-950/75 border border-amber-600/80 px-4 py-2.5 text-xs font-extrabold text-amber-200 flex items-center justify-between gap-2">
            <span>⏳ 현재 이 초안 교재에 원고 반영(문항·비문항 DB 적재)이 진행 중입니다. 반영이 끝나는 대로 자동 새로고침됩니다.</span>
            <button
              type="button"
              onClick={() => void loadSourceData(selectedSourceKey, true)}
              className="px-2.5 py-1 rounded-lg bg-amber-500/25 hover:bg-amber-500/40 border border-amber-400/50 text-amber-100 font-black cursor-pointer"
            >
              지금 새로고침
            </button>
          </div>
        )}

        {pageToggleMutedCoreNps.length > 0 && (
          <div className="rounded-xl bg-sky-950/75 border border-sky-600/70 px-4 py-2 text-xs font-extrabold text-sky-200 flex flex-wrap items-center justify-between gap-2">
            <span>
              💡 현재 {selectedPage}쪽에 개념 노트/도전 힌트 {pageToggleMutedCoreNps.length}건이 적재되어 있으나 상단 [📘 비문항 표시 ON/OFF] 스위치에서 숨김(○) 상태입니다.
            </span>
            <button
              type="button"
              onClick={() =>
                setNpVisibility((prev) => ({
                  ...prev,
                  CONCEPT_NOTE: true,
                  CHALLENGE_HINT: true,
                }))
              }
              className="px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-black cursor-pointer"
            >
              ● 즉시 표시하기
            </button>
          </div>
        )}

        {errorMsg && (
          <div className="rounded-xl bg-rose-950/70 border border-rose-700 px-4 py-3 text-sm font-bold text-rose-200">
            ❌ {errorMsg}
          </div>
        )}
    </>
  );
}
