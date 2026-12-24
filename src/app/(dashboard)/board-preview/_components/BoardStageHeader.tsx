"use client";

import React from "react";
import {
  type PreviewProblem,
  type LandscapeSlide,
  DEFAULT_BOARD_IMG_SCALE,
  SERIES_THEMES,
   type SeriesThemeKey,
} from "../_lib/typesAndThemes";
import { renderBoardMathHtml } from "../_lib/boardMathHtml";
import { PreviewMathHtml } from "./PreviewMathHtml";

export interface BoardStageHeaderProps {
  theme: (typeof SERIES_THEMES)[SeriesThemeKey];
  sourceMeta: Record<string, any> | null;
  pageMajorUnit: string;
  twinsByParent: Record<string, any[]>;
  selectedPage: number;
  setSelectedPage: React.Dispatch<React.SetStateAction<number>>;
  setSlideCursor: React.Dispatch<React.SetStateAction<number>>;
  imgScale: number;
  setImgScale: React.Dispatch<React.SetStateAction<number>>;
  showAnswers: boolean;
  setShowAnswers: React.Dispatch<React.SetStateAction<boolean>>;
  slidePlanSaving: boolean;
  setHiddenDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pageJumpInput: string;
  setPageJumpInput: React.Dispatch<React.SetStateAction<string>>;
  pagePickerOpen: "header" | "footer" | null;
  setPagePickerOpen: React.Dispatch<React.SetStateAction<"header" | "footer" | null>>;
  qMenuOpen: boolean;
  setQMenuOpen: React.Dispatch<React.SetStateAction<boolean>>;
  activeMenuProb: PreviewProblem | null;
  setActiveMenuProb: React.Dispatch<React.SetStateAction<PreviewProblem | null>>;
  setProjectedTwin: React.Dispatch<React.SetStateAction<any | null>>;
  aiTwinBusy: boolean;
  aiTwinType: "TWIN" | "SIMILAR";
  setAiTwinType: React.Dispatch<React.SetStateAction<"TWIN" | "SIMILAR">>;
  aiTwinDiff: "하" | "중" | "상";
  setAiTwinDiff: React.Dispatch<React.SetStateAction<"하" | "중" | "상">>;
  studentDrawerOpen: boolean;
  setStudentDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  pages: number[];
  pageItemCounts: Record<number, number>;
  cutOnlyPages: number[];
  prevAvailablePage: number | null;
  nextAvailablePage: number | null;
  jumpToPageNumber: (raw: string | number) => void;
  pageProblems: PreviewProblem[];
  hasCustomSlidePlan: boolean;
  slides: LandscapeSlide[];
  safeSlideIdx: number;
  mergeAdjacentSlides: (leftSlideIdx: number) => void;
  resetCurrentPageSlidePlan: () => void;
  handleInstantAiGenerate: (baseProb: PreviewProblem) => Promise<void>;
}

export function BoardStageHeader({
  theme,
  sourceMeta,
  pageMajorUnit,
  twinsByParent,
  selectedPage,
  setSelectedPage,
  setSlideCursor,
  imgScale,
  setImgScale,
  showAnswers,
  setShowAnswers,
  slidePlanSaving,
  setHiddenDrawerOpen,
  pageJumpInput,
  setPageJumpInput,
  pagePickerOpen,
  setPagePickerOpen,
  qMenuOpen,
  setQMenuOpen,
  activeMenuProb,
  setActiveMenuProb,
  setProjectedTwin,
  aiTwinBusy,
  aiTwinType,
  setAiTwinType,
  aiTwinDiff,
  setAiTwinDiff,
  studentDrawerOpen,
  setStudentDrawerOpen,
  pages,
  pageItemCounts,
  cutOnlyPages,
  prevAvailablePage,
  nextAvailablePage,
  jumpToPageNumber,
  pageProblems,
  hasCustomSlidePlan,
  slides,
  safeSlideIdx,
  mergeAdjacentSlides,
  resetCurrentPageSlidePlan,
  handleInstantAiGenerate,
}: BoardStageHeaderProps) {
  return (
    // 칠판 상단 헤더 바 (20% 확대 + Q+ / - % + / 교재명 / 우측 ◀ p.XX 1 2 3 ▶)
          <header className={`relative z-30 min-h-[62px] px-5 py-2.5 flex items-center justify-between gap-3.5 shrink-0 shadow-md ${theme.headerBg} ${theme.headerText}`}>
            <div className="flex min-w-0 flex-1 items-center gap-3">
              {/* 좌상단 Q+ 버튼 -> 해당 페이지의 문제 번호 리스트 -> 쌍둥이/유사 선택 */}
              <div className="relative shrink-0">
                <button
                  type="button"
                  onClick={() => setQMenuOpen((o) => !o)}
                  className={`h-9 px-4 rounded-full text-[15.5px] leading-none font-black tracking-tight flex items-center justify-center shadow-md ring-1 transition active:scale-95 ${
                    qMenuOpen
                      ? "bg-indigo-950 text-white ring-indigo-300"
                      : "bg-white/95 hover:bg-white text-slate-900 ring-white/50"
                  }`}
                  title="현재 쪽 문항의 쌍둥이·유사 문제 불러오기 및 AI 문제 생성"
                >
                  <span>Q+</span>
                </button>

                {qMenuOpen && (
                  <div className="absolute left-0 top-[48px] w-[420px] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3 z-50">
                    <div className="flex items-center justify-between pb-2 mb-2 border-b border-slate-100">
                      <span className="text-xs font-black text-slate-700">
                        📌 {selectedPage}쪽 수록 문제 ({pageProblems.length}문항) — 번호 선택 시 쌍둥이·유사 호출
                      </span>
                      <button type="button" className="text-slate-400 hover:text-slate-600 text-xs font-bold" onClick={() => setQMenuOpen(false)}>
                        ✕
                      </button>
                    </div>
                    <div className="flex flex-wrap gap-1.5 mb-2.5">
                      {pageProblems.map((pr) => {
                        const lbl = `${pr.question_number}${pr.sub_num ? `(${pr.sub_num})` : ""}`;
                        const active = activeMenuProb?.question_id === pr.question_id;
                        const twinCnt = (twinsByParent[pr.question_id] || []).length;
                        return (
                          <button
                            key={pr.question_id}
                            type="button"
                            onClick={() => setActiveMenuProb(pr)}
                            className={`px-2.5 py-1 rounded-lg text-xs font-extrabold border transition ${
                              active
                                ? "bg-indigo-600 text-white border-indigo-600"
                                : "bg-slate-50 text-slate-700 border-slate-200 hover:border-indigo-300"
                            }`}
                          >
                            {lbl}
                            <span className={`ml-1 text-[10px] ${active ? "text-indigo-200" : "text-slate-400"}`}>
                              [{pr.difficulty || "중"}]
                            </span>
                            {twinCnt > 0 && (
                              <span className="ml-1 px-1 rounded bg-emerald-500 text-white text-[9px]">{twinCnt}</span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {activeMenuProb ? (
                      <div className="rounded-xl bg-slate-50 border border-slate-200 p-2.5 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-1 text-[11px]">
                          <span className="font-black text-indigo-700">
                            {sourceMeta?.title} · p.{activeMenuProb.final_printed_page} · #{activeMenuProb.question_number}
                            {activeMenuProb.sub_num ? `(${activeMenuProb.sub_num})` : ""}
                          </span>
                          <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">
                            난이도: {activeMenuProb.difficulty || "중"}
                          </span>
                        </div>
                        {(activeMenuProb.taxonomy_name || activeMenuProb.thk_taxonomy_name) && (
                          <div className="text-[11px] text-slate-500">
                            계통/분류: {activeMenuProb.taxonomy_name || activeMenuProb.taxonomy_id || "-"}
                            {activeMenuProb.thk_taxonomy_name ? ` · 사고력: ${activeMenuProb.thk_taxonomy_name}` : ""}
                          </div>
                        )}

                        {(twinsByParent[activeMenuProb.question_id] || []).length > 0 ? (
                          <div className="space-y-1">
                            <div className="text-[11px] font-bold text-slate-600">준비된 쌍둥이 · 유사 문항</div>
                            {(twinsByParent[activeMenuProb.question_id] || []).map((tw: any, idx: number) => (
                              <button
                                key={tw.question_id}
                                type="button"
                                onClick={() => {
                                  setProjectedTwin({
                                    ...tw,
                                    source_label: `${tw.book_name || "문제은행"} · 난이도 ${tw.difficulty || "중"}`,
                                  });
                                  setQMenuOpen(false);
                                }}
                                className="w-full text-left px-2.5 py-1.5 rounded-lg bg-white border border-slate-200 hover:border-indigo-400 text-xs flex items-center justify-between"
                              >
                                <span className="font-bold text-slate-700">
                                  {String(tw.derivation_type || "").toUpperCase().includes("TWIN") || tw.derivation_type === "쌍둥이"
                                    ? "👯 쌍둥이"
                                    : "🔄 유사"}{" "}
                                  #{idx + 1}
                                </span>
                                <span className="text-[11px] text-slate-500">난이도 {tw.difficulty || "중"} · 즉시 띄우기 →</span>
                              </button>
                            ))}
                          </div>
                        ) : (
                          <div className="text-[11px] text-slate-400">미리 준비된 파생 문항이 없습니다. 아래에서 AI로 즉시 생성할 수 있습니다.</div>
                        )}

                        <div className="pt-2 border-t border-slate-200 flex flex-wrap items-center gap-1.5">
                          <select
                            className="border rounded px-2 py-1 text-xs font-bold bg-white"
                            value={aiTwinType}
                            onChange={(e) => setAiTwinType(e.target.value as "TWIN" | "SIMILAR")}
                          >
                            <option value="TWIN">👯 쌍둥이 문제</option>
                            <option value="SIMILAR">🔄 유사 문제</option>
                          </select>
                          <select
                            className="border rounded px-2 py-1 text-xs font-bold bg-white"
                            value={aiTwinDiff}
                            onChange={(e) => setAiTwinDiff(e.target.value as "하" | "중" | "상")}
                          >
                            <option value="하">난이도 하</option>
                            <option value="중">난이도 중</option>
                            <option value="상">난이도 상</option>
                          </select>
                          <button
                            type="button"
                            disabled={aiTwinBusy}
                            onClick={() => handleInstantAiGenerate(activeMenuProb)}
                            className="flex-1 px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black disabled:opacity-50"
                          >
                            {aiTwinBusy ? "⚡ AI 생성 중..." : "⚡ AI 즉시 생성하여 띄우기"}
                          </button>
                        </div>
                      </div>
                    ) : (
                      <div className="text-[11px] text-slate-400 py-2 text-center">위에서 문제 번호를 선택하세요.</div>
                    )}
                  </div>
                )}
              </div>

              {/* 그림 배율 조절 (- % +) — 기본 80% (0.8), 5% 단위 조절 */}
              {(() => {
                const zoomPct = Math.round(imgScale * 100);
                const applyZoomPct = (nextPct: number) => {
                  const clamped = Math.max(30, Math.min(200, Math.round(nextPct / 5) * 5));
                  setImgScale(Math.round(clamped) / 100);
                };
                return (
                  <div className="flex shrink-0 items-center gap-1.5 rounded-full bg-white/95 px-2 py-1 text-slate-800 shadow-md ring-1 ring-white/40">
                    <button
                      type="button"
                      disabled={zoomPct <= 30}
                      onClick={(e) => applyZoomPct(zoomPct - (e.shiftKey ? 20 : 5))}
                      className="flex h-[30px] w-[30px] items-center justify-center rounded-full bg-slate-100 text-[18px] leading-none font-black text-slate-700 transition hover:bg-slate-200 active:scale-95 disabled:opacity-35"
                      title="문제 이미지 크기 5% 축소 (Shift+클릭 시 20% 축소)"
                    >
                      −
                    </button>
                    <button
                      type="button"
                      onClick={() => setImgScale(DEFAULT_BOARD_IMG_SCALE)}
                      className={`min-w-[56px] rounded-full px-2.5 py-1 text-center text-[15px] leading-none font-black tabular-nums transition ${
                        zoomPct === 80
                          ? "bg-slate-900 text-white"
                          : "bg-amber-400 text-slate-950 hover:bg-amber-300"
                      }`}
                      title="클릭하면 기본 크기(80%)로 초기화합니다"
                    >
                      {zoomPct}%
                    </button>
                    <button
                      type="button"
                      disabled={zoomPct >= 200}
                      onClick={(e) => applyZoomPct(zoomPct + (e.shiftKey ? 20 : 5))}
                      className="flex h-[30px] w-[30px] items-center justify-center rounded-full bg-slate-100 text-[18px] leading-none font-black text-slate-700 transition hover:bg-slate-200 active:scale-95 disabled:opacity-35"
                      title="문제 이미지 크기 5% 확대 (Shift+클릭 시 20% 확대)"
                    >
                      +
                    </button>
                  </div>
                );
              })()}

              <div className="flex min-w-0 items-center gap-3 pl-1">
                <span className="truncate text-[20px] font-extrabold tracking-tight opacity-95">
                  {sourceMeta?.title || "교재 선택"} {pageMajorUnit ? `· ${pageMajorUnit}` : ""}
                </span>
              </div>
            </div>

            {/* 우상단: 페이지 이동 (◀ | p.XX | 1 2 3 숫자 버블 | ▶) + 정답·채점 메뉴 */}
            <div className="flex shrink-0 items-center gap-2.5">
              <div className="flex items-center gap-1.5 rounded-full bg-white/95 px-2.5 py-1.5 text-slate-800 shadow-md ring-1 ring-white/40">
                <button
                  type="button"
                  disabled={prevAvailablePage === null}
                  onClick={() => {
                    if (prevAvailablePage !== null) {
                      setSelectedPage(prevAvailablePage);
                      setSlideCursor(0);
                    }
                  }}
                  className="flex h-8 w-8 items-center justify-center rounded-full text-[15px] leading-none font-extrabold text-slate-700 transition hover:bg-slate-100 disabled:opacity-30"
                  title={prevAvailablePage !== null ? `${prevAvailablePage}쪽으로 바로 이동` : "첫 번째 쪽입니다"}
                >
                  ◀
                </button>

                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setPagePickerOpen((cur) => (cur === "header" ? null : "header"))}
                    className={`flex h-8 items-center justify-center rounded-full px-4 text-[16px] leading-none font-black tabular-nums transition ${theme.pagePillBg}`}
                    title="클릭하여 원하는 쪽으로 바로 이동합니다"
                  >
                    <span>p.{selectedPage}</span>
                  </button>

                  {pagePickerOpen === "header" && (
                    <div className="absolute right-0 top-[48px] w-[380px] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3.5 z-50">
                      <div className="flex items-center justify-between pb-2 mb-2.5 border-b border-slate-100">
                        <span className="text-xs font-black text-slate-800">📖 페이지 바로 이동 ({pages.length}개 쪽)</span>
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
                          placeholder={`이동할 쪽 번호 입력 (예: ${pages[0] || 1}~${pages[pages.length - 1] || 1})`}
                          className="flex-1 border border-slate-300 focus:border-indigo-500 focus:outline-none rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-800"
                        />
                        <button
                          type="submit"
                          disabled={!pageJumpInput}
                          className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black disabled:opacity-40"
                        >
                          바로 이동
                        </button>
                      </form>
                      <div className="grid grid-cols-5 gap-1.5 max-h-[230px] overflow-y-auto pr-1">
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
                          <span>전부 제외·숨김된 쪽: {cutOnlyPages.map((p) => `${p}쪽`).join(", ")}</span>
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

                {slides.length > 0 && (
                  <div className="flex items-center gap-1 rounded-full bg-slate-100 p-0.5">
                    {slides.map((sl, idx) => (
                      <React.Fragment key={sl.slideIndex}>
                        {idx > 0 && (
                          <button
                            type="button"
                            disabled={slidePlanSaving}
                            onClick={() => mergeAdjacentSlides(idx - 1)}
                            className="px-1 py-0.5 rounded-full hover:bg-amber-300 text-slate-400 hover:text-slate-950 text-[10px] font-black transition disabled:opacity-40"
                            title={`${idx}번 구간과 ${idx + 1}번 구간을 한 화면으로 병합합니다`}
                          >
                            🔗
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setSlideCursor(idx)}
                          className={`flex h-8 w-8 items-center justify-center rounded-full text-[15px] leading-none font-black tabular-nums transition ${
                            idx === safeSlideIdx
                              ? `${theme.activeBubbleBg} shadow-2xs`
                              : "text-slate-600 hover:bg-white hover:text-slate-900"
                          }`}
                          title={`${sl.slideIndex}번 구간 (${sl.slideIndex}/${sl.totalInPage})`}
                        >
                          {sl.slideIndex}
                        </button>
                      </React.Fragment>
                    ))}
                    {hasCustomSlidePlan && (
                      <button
                        type="button"
                        disabled={slidePlanSaving}
                        onClick={resetCurrentPageSlidePlan}
                        className="ml-0.5 flex h-7 w-7 items-center justify-center rounded-full bg-amber-400 hover:bg-amber-300 text-slate-950 text-[13px] font-black transition disabled:opacity-50"
                        title="이 쪽의 수동 구간 분할·병합을 초기화하고 자동 배치로 되돌립니다."
                      >
                        ↺
                      </button>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  disabled={nextAvailablePage === null}
                  onClick={() => {
                    if (nextAvailablePage !== null) {
                      setSelectedPage(nextAvailablePage);
                      setSlideCursor(0);
                    }
                  }}
                  className="flex h-8 w-8 items-center justify-center rounded-full text-[15px] leading-none font-extrabold text-slate-700 transition hover:bg-slate-100 disabled:opacity-30"
                  title={nextAvailablePage !== null ? `${nextAvailablePage}쪽으로 바로 이동` : "마지막 쪽입니다"}
                >
                  ▶
                </button>
              </div>

              <button
                type="button"
                onClick={() => setShowAnswers((v) => !v)}
                className={`px-3.5 py-2 rounded-xl text-[14px] leading-none font-black border transition ${
                  showAnswers ? "bg-amber-400 text-slate-950 border-amber-300" : "bg-white/15 border-white/25 hover:bg-white/25"
                }`}
              >
                {showAnswers ? "🙈 정답 숨기기" : "👁️ 정답·풀이"}
              </button>
              <button
                type="button"
                onClick={() => setStudentDrawerOpen((v) => !v)}
                className={`px-3.5 py-2 rounded-xl text-[14px] leading-none font-black border transition ${
                  studentDrawerOpen ? "bg-emerald-400 text-slate-950 border-emerald-300" : "bg-white/15 border-white/25 hover:bg-white/25"
                }`}
              >
                👥 학생 채점
              </button>
            </div>
          </header>
  );
}
