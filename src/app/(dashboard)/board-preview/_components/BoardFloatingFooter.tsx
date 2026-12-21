"use client";

import React from "react";
import {
  type InkTool,
  type StrokePath,
  type LandscapeSlide,
} from "../_lib/typesAndThemes";
import { unitToItemKeys } from "../_lib/boardSlideBuilder";

export interface BoardFloatingFooterProps {
  isDark: boolean;
  inkTool: InkTool;
  setInkTool: React.Dispatch<React.SetStateAction<InkTool>>;
  inkColor: string;
  setInkColor: React.Dispatch<React.SetStateAction<string>>;
  currentSlideKey: string;
  setStrokesBySlide: React.Dispatch<React.SetStateAction<Record<string, StrokePath[]>>>;
  hasProblemUnitsOnSlide: boolean;
  hasStackedItemsOnSlide: boolean;
  isEvenSlideSpacing: boolean;
  baseSlideGapPx: number;
  hasAnyCustomGapOnSlide: boolean;
  GAP_STEP: number;
  snapGapStep: (v: number) => number;
  adjustSlideWideGap: (delta: number) => void;
  toggleEvenSlideSpacing: () => void;
  resetCurrentSlideGaps: () => void;
  currentSlide: LandscapeSlide | null;
  slides: LandscapeSlide[];
  safeSlideIdx: number;
  slidePlanSaving: boolean;
  hasCustomSlidePlan: boolean;
  splitSlideBeforeItemKey: (slideIdx: number, splitBeforeKey: string) => void;
  mergeAdjacentSlides: (leftSlideIdx: number) => void;
  resetCurrentPageSlidePlan: () => void;
  selectedPage: number;
  setSelectedPage: React.Dispatch<React.SetStateAction<number>>;
  setSlideCursor: React.Dispatch<React.SetStateAction<number>>;
  pages: number[];
  pageItemCounts: Record<number, number>;
  cutOnlyPages: number[];
  prevAvailablePage: number | null;
  nextAvailablePage: number | null;
  pageJumpInput: string;
  setPageJumpInput: React.Dispatch<React.SetStateAction<string>>;
  pagePickerOpen: "header" | "footer" | null;
  setPagePickerOpen: React.Dispatch<React.SetStateAction<"header" | "footer" | null>>;
  setHiddenDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  jumpToPageNumber: (raw: string | number) => void;
  hasPrevSlideOrPage: boolean;
  hasNextSlideOrPage: boolean;
  goPrevSlideOrPage: () => void;
  goNextSlideOrPage: () => void;
}

export function BoardFloatingFooter({
  isDark,
  inkTool,
  setInkTool,
  inkColor,
  setInkColor,
  currentSlideKey,
  setStrokesBySlide,
  hasProblemUnitsOnSlide,
  hasStackedItemsOnSlide,
  isEvenSlideSpacing,
  baseSlideGapPx,
  hasAnyCustomGapOnSlide,
  GAP_STEP,
  snapGapStep,
  adjustSlideWideGap,
  toggleEvenSlideSpacing,
  resetCurrentSlideGaps,
  currentSlide,
  slides,
  safeSlideIdx,
  slidePlanSaving,
  hasCustomSlidePlan,
  splitSlideBeforeItemKey,
  mergeAdjacentSlides,
  resetCurrentPageSlidePlan,
  selectedPage,
  setSelectedPage,
  setSlideCursor,
  pages,
  pageItemCounts,
  cutOnlyPages,
  prevAvailablePage,
  nextAvailablePage,
  pageJumpInput,
  setPageJumpInput,
  pagePickerOpen,
  setPagePickerOpen,
  setHiddenDrawerOpen,
  jumpToPageNumber,
  hasPrevSlideOrPage,
  hasNextSlideOrPage,
  goPrevSlideOrPage,
  goNextSlideOrPage,
}: BoardFloatingFooterProps) {
  return (
    // 칠판 하단 플로팅 판서 & 상하 구간 네비게이션
          <footer className="relative z-30 px-5 py-2 bg-slate-900/90 backdrop-blur-xs text-white flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-1.5">
              {(
                [
                  ["pointer", "👆 조작"],
                  ["pen", "✏️ 펜"],
                  ["highlighter", "🖍️ 형광펜"],
                  ["eraser", "🧽 지우개"],
                ] as Array<[InkTool, string]>
              ).map(([t, lbl]) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setInkTool(t)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold transition ${
                    inkTool === t ? "bg-sky-500 text-slate-950 font-black" : "bg-white/10 hover:bg-white/20"
                  }`}
                >
                  {lbl}
                </button>
              ))}
              {inkTool === "pen" && (
                <div className="flex items-center gap-1 ml-1">
                  {["#ef4444", "#2563eb", "#16a34a", isDark ? "#f8fafc" : "#0f172a"].map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setInkColor(c)}
                      className={`w-5 h-5 rounded-full border-2 ${inkColor === c ? "border-white scale-110" : "border-transparent"}`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
              )}
              <button
                type="button"
                onClick={() => setStrokesBySlide((prev) => ({ ...prev, [currentSlideKey]: [] }))}
                className="ml-1 px-2 py-1 rounded-lg bg-white/10 hover:bg-rose-500/30 text-[11px] font-bold text-slate-300"
              >
                판서 지우기
              </button>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap justify-end">
              {(hasStackedItemsOnSlide || hasProblemUnitsOnSlide) && (
                <>
                  {hasStackedItemsOnSlide && (
                    <button
                      type="button"
                      onClick={toggleEvenSlideSpacing}
                      className={`px-2.5 py-1 rounded-xl border text-[11px] font-black transition ${
                        isEvenSlideSpacing
                          ? "bg-emerald-400 text-slate-950 border-emerald-300 shadow-xs"
                          : "bg-emerald-500/20 hover:bg-emerald-400/90 text-emerald-200 hover:text-slate-950 border-emerald-400/40"
                      }`}
                      title="현재 화면에 상하로 붙어 있는 문제·소문항들을 칠판 세로 높이에 맞춰 균등하게 벌려 판서 공간을 자동 확보합니다."
                    >
                      ⇕ 화면균등
                    </button>
                  )}
                  <div className="inline-flex items-center rounded-xl bg-white/10 border border-white/20 overflow-hidden">
                    <button
                      type="button"
                      disabled={!isEvenSlideSpacing && baseSlideGapPx <= 0}
                      onClick={() => adjustSlideWideGap(-GAP_STEP)}
                      className="px-2 py-1 text-xs font-black hover:bg-white/15 disabled:opacity-30 transition"
                      title="현재 화면의 상하 문제 간격을 일괄 축소합니다 (-20px)"
                    >
                      −
                    </button>
                    <span
                      className="px-2 py-1 text-[11px] font-extrabold text-sky-200 select-none"
                      title="현재 화면에 상하로 배치된 문제·소문항 사이의 기본 판서 여백 (20단위)"
                    >
                      ↕ 간격 {isEvenSlideSpacing ? "균등" : baseSlideGapPx > 0 ? `+${snapGapStep(baseSlideGapPx)}` : "기본"}
                    </span>
                    <button
                      type="button"
                      onClick={() => adjustSlideWideGap(GAP_STEP)}
                      className="px-2 py-1 text-xs font-black hover:bg-white/15 transition"
                      title="현재 화면의 상하 문제 간격을 일괄 확대합니다 (+20px)"
                    >
                      +
                    </button>
                    {hasAnyCustomGapOnSlide && (
                      <button
                        type="button"
                        onClick={resetCurrentSlideGaps}
                        className="px-2 py-1 text-[11px] font-black text-amber-300 hover:bg-white/20 border-l border-white/15 transition"
                        title="현재 화면의 상하 간격 설정을 기본값으로 초기화합니다."
                      >
                        ↺
                      </button>
                    )}
                  </div>
                  <div className="h-4 w-px bg-white/15 mx-0.5" />
                </>
              )}

              {safeSlideIdx > 0 && (
                <button
                  type="button"
                  disabled={slidePlanSaving}
                  onClick={() => mergeAdjacentSlides(safeSlideIdx - 1)}
                  className="px-2.5 py-1 rounded-xl bg-amber-500/20 hover:bg-amber-400 text-amber-200 hover:text-slate-950 border border-amber-400/40 text-[11px] font-black transition disabled:opacity-40"
                  title="현재 구간을 바로 앞 구간과 한 화면으로 합칩니다."
                >
                  🔗 이전과 병합
                </button>
              )}
              {currentSlide && currentSlide.itemKeys.length >= 2 && (
                <button
                  type="button"
                  disabled={slidePlanSaving}
                  onClick={() =>
                    splitSlideBeforeItemKey(
                      safeSlideIdx,
                      currentSlide.itemKeys[currentSlide.itemKeys.length - 1]
                    )
                  }
                  className="px-2.5 py-1 rounded-xl bg-indigo-500/25 hover:bg-indigo-400 text-indigo-200 hover:text-slate-950 border border-indigo-400/40 text-[11px] font-black transition disabled:opacity-40"
                  title="현재 구간의 마지막 카드(또는 마지막 소문항)를 다음 구간으로 분리합니다."
                >
                  ✂️ 구간 쪼개기
                </button>
              )}
              {safeSlideIdx + 1 < slides.length && (
                <button
                  type="button"
                  disabled={slidePlanSaving}
                  onClick={() => mergeAdjacentSlides(safeSlideIdx)}
                  className="px-2.5 py-1 rounded-xl bg-amber-500/20 hover:bg-amber-400 text-amber-200 hover:text-slate-950 border border-amber-400/40 text-[11px] font-black transition disabled:opacity-40"
                  title="현재 구간과 바로 다음 구간을 한 화면으로 합칩니다."
                >
                  🔗 다음과 병합
                </button>
              )}
              {hasCustomSlidePlan && (
                <button
                  type="button"
                  disabled={slidePlanSaving}
                  onClick={resetCurrentPageSlidePlan}
                  className="px-2.5 py-1 rounded-xl bg-white/10 hover:bg-white/25 text-amber-300 text-[11px] font-black transition disabled:opacity-40"
                  title="수동 구간 설정을 초기화하고 자동 배치로 되돌립니다."
                >
                  ↺ 자동
                </button>
              )}

              <div className="h-4 w-px bg-white/15 mx-0.5" />

              <button
                type="button"
                disabled={prevAvailablePage === null}
                onClick={() => {
                  if (prevAvailablePage !== null) {
                    setSelectedPage(prevAvailablePage);
                    setSlideCursor(0);
                  }
                }}
                className="px-2.5 py-1 rounded-xl bg-white/10 hover:bg-white/20 text-[11px] font-bold disabled:opacity-30"
                title={prevAvailablePage !== null ? `${prevAvailablePage}쪽으로 바로 이동` : "첫 번째 쪽입니다"}
              >
                ◀
              </button>
              <button
                type="button"
                disabled={!hasPrevSlideOrPage}
                onClick={goPrevSlideOrPage}
                className="px-3.5 py-1 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-black disabled:opacity-30"
              >
                ▲ 이전 구간
              </button>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setPagePickerOpen((cur) => (cur === "footer" ? null : "footer"))}
                  className="px-3 py-1 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-extrabold text-sky-300 text-center flex items-center justify-center gap-1.5 transition"
                  title="클릭하여 원하는 쪽 번호로 바로 이동합니다"
                >
                  <span>
                    p.{selectedPage} · {currentSlide ? currentSlide.slideIndex : "-"}
                  </span>
                </button>

                {pagePickerOpen === "footer" && (
                  <div className="absolute right-0 bottom-11 w-[380px] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3.5 z-50">
                    <div className="flex items-center justify-between pb-2 mb-2.5 border-b border-slate-100">
                      <span className="text-xs font-black text-slate-800">📖 페이지 지정 이동 ({pages.length}개 쪽)</span>
                      <button
                        type="button"
                        onClick={() => setPagePickerOpen(null)}
                        className="text-slate-400 hover:text-slate-700 text-xs font-bold"
                      >
                        ✕
                      </button>
                    </div>
                    <form
                      className="flex items-center gap-1.5 mb-2.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        jumpToPageNumber(pageJumpInput);
                      }}
                    >
                      <input
                        type="text"
                        inputMode="numeric"
                        autoFocus
                        value={pageJumpInput}
                        onChange={(e) => setPageJumpInput(e.target.value.replace(/[^\d]/g, ""))}
                        placeholder={`쪽 번호 입력 후 Enter (예: ${pages[0] || 1}~${pages[pages.length - 1] || 1})`}
                        className="flex-1 border border-slate-300 focus:border-indigo-500 focus:outline-none rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-800"
                      />
                      <button
                        type="submit"
                        disabled={!pageJumpInput}
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black disabled:opacity-40"
                      >
                        이동
                      </button>
                    </form>
                    <div className="grid grid-cols-5 gap-1.5 max-h-[220px] overflow-y-auto pr-1">
                      {pages.map((pg) => {
                        const active = pg === selectedPage;
                        return (
                          <button
                            key={pg}
                            type="button"
                            onClick={() => jumpToPageNumber(pg)}
                            className={`px-2 py-1.5 rounded-lg text-xs font-black border transition flex flex-col items-center ${
                              active
                                ? "bg-indigo-600 text-white border-indigo-600 shadow-xs"
                                : "bg-slate-50 hover:bg-indigo-50 text-slate-700 border-slate-200 hover:border-indigo-300"
                            }`}
                          >
                            <span>{pg}쪽</span>
                            <span className={`text-[10px] font-bold ${active ? "text-indigo-200" : "text-slate-400"}`}>
                              {pageItemCounts[pg] || 0}항목
                            </span>
                          </button>
                        );
                      })}
                    </div>
                    {cutOnlyPages.length > 0 && (
                      <div className="mt-2.5 pt-2 border-t border-slate-100 flex items-center justify-between gap-2 text-[11px] text-slate-500">
                        <span>제외·숨김된 쪽: {cutOnlyPages.map((p) => `${p}쪽`).join(", ")}</span>
                        <button
                          type="button"
                          onClick={() => {
                            setPagePickerOpen(null);
                            setHiddenDrawerOpen(true);
                          }}
                          className="shrink-0 text-indigo-600 hover:underline font-extrabold"
                        >
                          복구 관리 →
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>

              <button
                type="button"
                disabled={!hasNextSlideOrPage}
                onClick={goNextSlideOrPage}
                className="px-3.5 py-1 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-black disabled:opacity-30"
              >
                다음 구간 ▼
              </button>
              <button
                type="button"
                disabled={nextAvailablePage === null}
                onClick={() => {
                  if (nextAvailablePage !== null) {
                    setSelectedPage(nextAvailablePage);
                    setSlideCursor(0);
                  }
                }}
                className="px-2.5 py-1 rounded-xl bg-white/10 hover:bg-white/20 text-[11px] font-bold disabled:opacity-30"
                title={nextAvailablePage !== null ? `${nextAvailablePage}쪽으로 바로 이동` : "마지막 쪽입니다"}
              >
                ▶
              </button>
            </div>
          </footer>
  );
}
