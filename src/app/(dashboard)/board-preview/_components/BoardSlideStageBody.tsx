"use client";

import React from "react";
import {
  type ConceptViewMode,
  type SeriesThemeKey,
  type PreviewProblem,
  type PreviewNonProblem,
  type LandscapeSlide,
  type MovingImgState,
  type LastImgTransferNotice,
  type QuickNumEditState,
  SERIES_THEMES,
  NP_TYPE_LABEL,
  hasHideSubNumTag,
  ConceptCheckboxBadgeSvg,
} from "../_lib/typesAndThemes";
import { renderBoardMathHtml } from "../_lib/boardMathHtml";
import {
  splitLeadingHangMarker,
  shouldPlaceQuestion2BetweenImages,
  shouldPlaceDualImagesHorizontally,
  getDualImagesGapPx,
  unitToItemKeys,
} from "../_lib/boardSlideBuilder";
import { SmartCropImg } from "./SmartCropImg";
import { PreviewMathHtml } from "./PreviewMathHtml";

export interface BoardSlideStageBodyProps {
  theme: (typeof SERIES_THEMES)[SeriesThemeKey];
  isDark: boolean;
  sourceMeta: Record<string, any> | null;
  problems: PreviewProblem[];
  loading: boolean;
  selectedPage: number;
  setSelectedPage: React.Dispatch<React.SetStateAction<number>>;
  setSlideCursor: React.Dispatch<React.SetStateAction<number>>;
  imgScale: number;
  conceptViewMode: ConceptViewMode;
  showAnswers: boolean;
  cutProblems: PreviewProblem[];
  setHiddenDrawerOpen: React.Dispatch<React.SetStateAction<boolean>>;
  actionBusy: boolean;
  mergingNpId: string;
  setMergingNpId: React.Dispatch<React.SetStateAction<string>>;
  mergeTargetQid: string;
  setMergeTargetQid: React.Dispatch<React.SetStateAction<string>>;
  mergeFormat: "example_line" | "plain_q2" | "image_2";
  setMergeFormat: React.Dispatch<React.SetStateAction<"example_line" | "plain_q2" | "image_2">>;
  movingImgState: MovingImgState | null;
  lastImgTransferNotice: LastImgTransferNotice | null;
  setLastImgTransferNotice: React.Dispatch<React.SetStateAction<LastImgTransferNotice | null>>;
  quickNumEditState: QuickNumEditState | null;
  individuallyHiddenNps: PreviewNonProblem[];
  pages: number[];
  prevAvailablePage: number | null;
  nextAvailablePage: number | null;
  jumpToPageNumber: (raw: string | number) => void;
  pageProblems: PreviewProblem[];
  pageNonProblems: PreviewNonProblem[];
  currentSlide: LandscapeSlide | null;
  isEvenSlideSpacing: boolean;
  renderBottomSolvingSpaceControl: (
    lastItemKey: string,
    stagingId: number | null | undefined,
    includeBaseSlideGap: boolean,
    compact?: boolean
  ) => React.ReactNode;
  renderStackedDivider: (
    itemKey: string,
    stagingId: number | null | undefined,
    splitTitle: string,
    compact?: boolean
  ) => React.ReactNode;
  openProblemEditor: (prob: PreviewProblem) => void;
  openNonProblemEditor: (np: PreviewNonProblem) => void;
  mergeWithNextNonProblem: (np1: PreviewNonProblem, np2: PreviewNonProblem) => Promise<void>;
  canSplitProblemIntoTwoSubproblems: (prob: PreviewProblem) => boolean;
  splitProblemIntoTwoSubproblems: (prob: PreviewProblem) => Promise<void>;
  toggleNonProblemHidden: (np: PreviewNonProblem, nextHidden: boolean) => Promise<void>;
  openMergeNpSelector: (np: PreviewNonProblem) => void;
  executeMergeNonProblemIntoProblem: (np: PreviewNonProblem) => Promise<void>;
  openImageMoveBar: (
    sourceProb: PreviewProblem,
    preferredOwnUrl?: string,
    explicitSlot?: "img1" | "img2",
    inModal?: boolean,
    preferredMode?: "move" | "swap" | "copy",
    fromSharedArea?: boolean
  ) => void;
  openQuickNumEditor: (
    prob: PreviewProblem,
    scope?: "header" | "sub",
    groupProbs?: PreviewProblem[]
  ) => void;
  handleToggleQuestion2BetweenImages: (prob: PreviewProblem) => Promise<void>;
  handleToggleDualImagesHorizontal: (prob: PreviewProblem) => Promise<void>;
  handleSwapDualImages: (prob: PreviewProblem) => Promise<void>;
  handleCycleDualImagesGap: (prob: PreviewProblem) => Promise<void>;
  handleToggleHideQuestionNumber: (anchorProb: PreviewProblem, target: "badge" | "sub") => Promise<void>;
  handleToggleCheckboxBadge: (anchorProb: PreviewProblem, wholePage?: boolean) => Promise<void>;
  renderQuickNumEditorBar: (anchorProb: PreviewProblem, scope?: "header" | "sub") => React.ReactNode;
  renderImageTransferBar: (anchorProb: PreviewProblem, forModal?: boolean) => React.ReactNode;
  setProblemsExcluded: (targetProbs: PreviewProblem[], excluded: boolean, askConfirm?: boolean) => Promise<void>;
}

export function BoardSlideStageBody({
  theme,
  isDark,
  sourceMeta,
  problems,
  loading,
  selectedPage,
  setSelectedPage,
  setSlideCursor,
  imgScale,
  conceptViewMode,
  showAnswers,
  cutProblems,
  setHiddenDrawerOpen,
  actionBusy,
  mergingNpId,
  setMergingNpId,
  mergeTargetQid,
  setMergeTargetQid,
  mergeFormat,
  setMergeFormat,
  movingImgState,
  lastImgTransferNotice,
  setLastImgTransferNotice,
  quickNumEditState,
  individuallyHiddenNps,
  pages,
  prevAvailablePage,
  nextAvailablePage,
  jumpToPageNumber,
  pageProblems,
  pageNonProblems,
  currentSlide,
  isEvenSlideSpacing,
  renderBottomSolvingSpaceControl,
  renderStackedDivider,
  openProblemEditor,
  openNonProblemEditor,
  mergeWithNextNonProblem,
  canSplitProblemIntoTwoSubproblems,
  splitProblemIntoTwoSubproblems,
  toggleNonProblemHidden,
  openMergeNpSelector,
  executeMergeNonProblemIntoProblem,
  openImageMoveBar,
  openQuickNumEditor,
  handleToggleQuestion2BetweenImages,
  handleToggleDualImagesHorizontal,
  handleSwapDualImages,
  handleCycleDualImagesGap,
  handleToggleHideQuestionNumber,
  handleToggleCheckboxBadge,
  renderQuickNumEditorBar,
  renderImageTransferBar,
  setProblemsExcluded,
}: BoardSlideStageBodyProps) {
  return (
          <div
            className="relative flex-1 min-h-0 py-5 overflow-y-auto custom-scroll"
            style={{ paddingLeft: "calc(1.75rem + 3%)", paddingRight: "calc(1.75rem + 3%)" }}
          >
            {loading && (
              <div className="h-full flex items-center justify-center text-base font-bold text-slate-400">
                교재 페이지를 상·중·하 가로 화면으로 분할하고 있습니다...
              </div>
            )}

            {!loading && !currentSlide && (
              <div className="h-full flex flex-col items-center justify-center text-slate-400 gap-3">
                <div className="text-lg font-black">표시할 문항이 없습니다.</div>
                {pages.length > 0 ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => jumpToPageNumber(nextAvailablePage ?? prevAvailablePage ?? pages[0])}
                      className="px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-xs"
                    >
                      📖 가까운 수록 페이지({nextAvailablePage ?? prevAvailablePage ?? pages[0]}쪽)로 이동
                    </button>
                    {(cutProblems.length > 0 || individuallyHiddenNps.length > 0) && (
                      <button
                        type="button"
                        onClick={() => setHiddenDrawerOpen(true)}
                        className="px-3.5 py-2 rounded-xl bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 text-xs font-extrabold"
                      >
                        🗂️ 커트·숨김 관리 ({cutProblems.length + individuallyHiddenNps.length})
                      </button>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-2">
                    <div className="text-xs">상단에서 DB 적재 교재 또는 검수 대기 배치를 선택해 주세요.</div>
                    {(cutProblems.length > 0 || individuallyHiddenNps.length > 0) && (
                      <button
                        type="button"
                        onClick={() => setHiddenDrawerOpen(true)}
                        className="px-3.5 py-1.5 rounded-xl bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 text-xs font-extrabold"
                      >
                        🗂️ 제외·숨김된 항목 복구하기 ({cutProblems.length + individuallyHiddenNps.length})
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {!loading && currentSlide && (
              <div className="min-h-full flex flex-col gap-5">
                {currentSlide.units.map((unit, uIdx) => {
                  const unitFirstItemKey = unitToItemKeys(unit)[0] || "";
                  const unitFirstStagingId =
                    unit.kind === "PROB_GROUP" ? unit.members[0]?.prob?.staging_id : null;
                  const unitSplitDivider =
                    uIdx > 0 && unitFirstItemKey
                      ? renderStackedDivider(
                          unitFirstItemKey,
                          unitFirstStagingId,
                          "위 카드까지는 현재 구간에 남기고, 이 카드부터 다음 구간(새 화면)으로 분리합니다.",
                          false
                        )
                      : null;

                  // 1) 비문항(question_db_n: 개념 노트 / 풀이 팁 등) 풀폭 카드
                  if (unit.kind === "NON_PROB_BLOCK") {
                    const np = unit.np;
                    const typeLbl = NP_TYPE_LABEL[np.block_type] || np.block_type;
                    const cardImg = np.card_image_url || np.image_url;
                    const useImageCard = conceptViewMode === "card_image" && Boolean(cardImg);
                    const visibleCardNpsOnPage = pageNonProblems
                      .filter((x) => !x.is_hidden && String(x.block_type || "").toUpperCase() !== "LEARNING_GOAL")
                      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
                    const curNpIdx = visibleCardNpsOnPage.findIndex((x) => x.non_problem_id === np.non_problem_id);
                    const candidateNextNp =
                      curNpIdx >= 0 && curNpIdx + 1 < visibleCardNpsOnPage.length
                        ? visibleCardNpsOnPage[curNpIdx + 1]
                        : null;
                    const nextAdjacentNp =
                      candidateNextNp &&
                      !pageProblems.some(
                        (pr) =>
                          (pr.sort_order || 0) > (np.sort_order || 0) &&
                          (pr.sort_order || 0) < (candidateNextNp.sort_order || 0)
                      )
                        ? candidateNextNp
                        : null;

                    return (
                      <React.Fragment key={unit.id}>
                        {unitSplitDivider}
                        <div
                          className={`flex-1 rounded-2xl border-2 px-7 py-5 flex flex-col shadow-xs ${theme.conceptBg} ${theme.conceptBorder}`}
                        >
                        {unit.goalRibbon && (
                          <div
                            className={`w-full max-w-[75%] mb-4 pb-3.5 border-b flex items-baseline gap-3.5 ${
                              isDark ? "border-slate-700/80" : "border-sky-200/80"
                            }`}
                          >
                            {unit.goalBadgeQnum && (
                              <span
                                className={`shrink-0 inline-flex items-center justify-center min-w-[2.5rem] px-3.5 py-1 rounded-xl text-[19.5px] leading-[1.2] font-extrabold shadow-xs relative -top-[1px] ${theme.badgeBg} ${theme.badgeText}`}
                              >
                                {unit.goalBadgeQnum}
                              </span>
                            )}
                            <PreviewMathHtml
                              className={`flex-1 min-w-0 text-[24px] leading-[1.7] font-extrabold tracking-tight break-keep ${theme.inquiryText}`}
                              html={renderBoardMathHtml(unit.goalRibbon, isDark)}
                            />
                          </div>
                        )}
                        <div className="flex items-center justify-between gap-2 mb-4">
                          <div className="flex items-center gap-2.5">
                            <span className={`px-4 py-1 rounded-full text-base font-black shadow-xs ${theme.conceptTagBg}`}>
                              📘 {typeLbl}
                            </span>
                            {np.title && np.title !== typeLbl && (
                              <span className={`text-lg font-black ${theme.bodyText}`}>{np.title}</span>
                            )}
                          </div>
                          <div className="flex items-center gap-2">
                            <span className="text-xs font-bold text-sky-600/80">question_db_n</span>
                            {nextAdjacentNp && (
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => void mergeWithNextNonProblem(np, nextAdjacentNp)}
                                className="px-2.5 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 border border-emerald-300 text-xs font-extrabold text-emerald-800 shadow-2xs disabled:opacity-50"
                                title="하나의 개념/삽화가 위아래 두 개의 개념 노트로 잘못 쪼개졌을 때, 아래 개념 노트와 텍스트를 합치고 원본 PDF 통합 영역을 300dpi로 다시 잘라 하나로 병합합니다."
                              >
                                🔗 아래 개념과 합치기
                              </button>
                            )}
                            {pageProblems.length > 0 && (
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => openMergeNpSelector(np)}
                                className={`px-2.5 py-1 rounded-lg border text-xs font-extrabold shadow-2xs disabled:opacity-50 ${
                                  mergingNpId === np.non_problem_id
                                    ? "bg-indigo-600 text-white border-indigo-600"
                                    : "bg-indigo-50 hover:bg-indigo-100 border-indigo-200 text-indigo-800"
                                }`}
                                title="문제의 일부([예] 예시 등)가 개념 노트로 잘못 빠졌을 때, 원하는 문항의 하단 발문으로 즉시 편입하고 이 개념 노트는 숨깁니다."
                              >
                                ⤴️ 문항에 편입
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => void toggleNonProblemHidden(np, true)}
                              className="px-2.5 py-1 rounded-lg bg-white/90 hover:bg-rose-50 border border-slate-200 hover:border-rose-300 text-xs font-extrabold text-slate-600 hover:text-rose-700 shadow-2xs disabled:opacity-50"
                              title="이 비문항만 전자칠판에서 개별 숨김(OFF) 처리합니다 (상단 '커트·숨김 관리'에서 복구 가능)."
                            >
                              🚫 숨김
                            </button>
                            <button
                              type="button"
                              onClick={() => openNonProblemEditor(np)}
                              className="px-2.5 py-1 rounded-lg bg-white/90 hover:bg-white border border-sky-200 text-xs font-extrabold text-sky-800 shadow-2xs"
                            >
                              ✏️ 바로 수정
                            </button>
                          </div>
                        </div>

                        {mergingNpId === np.non_problem_id && (
                          <div className="mb-4 rounded-xl bg-white border-2 border-indigo-300 p-3.5 shadow-sm space-y-2.5">
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <span className="text-xs font-black text-indigo-900">
                                ⤴️ 잘못 분리된 개념 노트/가이드를 문항의 일부로 편입 (편입 후 이 개념 노트는 자동 숨김)
                              </span>
                              <button
                                type="button"
                                onClick={() => setMergingNpId("")}
                                className="text-xs font-bold text-slate-400 hover:text-slate-600"
                              >
                                취소
                              </button>
                            </div>
                            <div className="flex flex-wrap items-center gap-2">
                              <label className="text-xs font-extrabold text-slate-600">대상 문항:</label>
                              <select
                                value={mergeTargetQid}
                                onChange={(e) => setMergeTargetQid(e.target.value)}
                                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-bold text-slate-800"
                              >
                                {pageProblems.map((pr) => (
                                  <option key={pr.question_id} value={pr.question_id}>
                                    {pr.question_number}
                                    {pr.sub_num ? `(${pr.sub_num})` : ""}번 —{" "}
                                    {String(pr.question || "").replace(/\s+/g, " ").slice(0, 38)}
                                  </option>
                                ))}
                              </select>
                              <label className="text-xs font-extrabold text-slate-600 ml-1">편입 형태:</label>
                              <select
                                value={mergeFormat}
                                onChange={(e) =>
                                  setMergeFormat(e.target.value as "example_line" | "plain_q2" | "image_2")
                                }
                                className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-bold text-slate-800"
                              >
                                <option value="example_line">🔵 [예] 예시줄 + 점선 필기선으로 하단 발문 추가</option>
                                <option value="plain_q2">📝 일반 하단 발문(question_2) 텍스트로 추가</option>
                                {Boolean(cardImg) && (
                                  <option value="image_2">🖼️ 문항 보조 이미지(image_2_url)로 추가</option>
                                )}
                              </select>
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => void executeMergeNonProblemIntoProblem(np)}
                                className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-2xs disabled:opacity-50"
                              >
                                {actionBusy ? "편입 중..." : "✅ 선택한 문항에 편입 실행"}
                              </button>
                            </div>
                          </div>
                        )}

                        {useImageCard ? (
                          <div className="w-full flex-1 flex items-center justify-start">
                            <div className="min-w-[70%] w-fit max-w-full flex justify-center">
                              <div className="inline-block max-w-full bg-white rounded-xl p-4 border border-sky-100 overflow-hidden">
                                <SmartCropImg src={String(cardImg)} scale={imgScale} alt={typeLbl} />
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div className="w-full flex-1 flex flex-col justify-between gap-4">
                            <div className="w-full max-w-[75%]">
                              <PreviewMathHtml
                                className={`text-[24px] leading-[1.72] font-bold tracking-tight break-keep ${theme.bodyText}`}
                                html={renderBoardMathHtml(np.content, isDark)}
                              />
                            </div>
                            {cardImg && np.block_type !== "CONCEPT_NOTE" && (
                              <div className="mt-2 w-full flex justify-start">
                                <div className="min-w-[70%] w-fit max-w-full flex justify-center">
                                  <SmartCropImg
                                    src={String(cardImg)}
                                    scale={imgScale}
                                    className="rounded-xl border bg-white p-2"
                                  />
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                        </div>
                      </React.Fragment>
                    );
                  }

                  // 2) 문항(단일 문항 또는 다중 소문항 묶음) — A4 상/중/하 구간 그대로 100% 풀폭 배치!
                  const isCheckProb = unit.qnum.includes("확인") || unit.qnum.includes("도전");
                  const isMultiSub = unit.members.length >= 2;
                  const hasSubCards = isMultiSub || Boolean(unit.members[0]?.subPrompt);
                  const firstProb = unit.members[0]?.prob;

                  return (
                    <React.Fragment key={unit.id}>
                      {unitSplitDivider}
                      <div
                        className={`flex-1 rounded-2xl border px-7 py-6 shadow-xs flex flex-col justify-between ${theme.cardBg} ${theme.cardBorder}`}
                      >
                      <div className={isEvenSlideSpacing && isMultiSub ? "flex-1 flex flex-col space-y-4" : "space-y-4"}>
                        {lastImgTransferNotice && (
                          <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-emerald-50 border border-emerald-300 px-3.5 py-2 text-xs font-extrabold text-emerald-900">
                            <span>{lastImgTransferNotice.message}</span>
                            <div className="flex items-center gap-2">
                              {lastImgTransferNotice.targetPage !== selectedPage && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    const pg = lastImgTransferNotice.targetPage;
                                    setLastImgTransferNotice(null);
                                    setSelectedPage(pg);
                                    setSlideCursor(0);
                                  }}
                                  className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white font-black shadow-2xs"
                                >
                                  👉 p.{lastImgTransferNotice.targetPage}로 이동해서 확인
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setLastImgTransferNotice(null)}
                                className="text-emerald-700 hover:text-emerald-950 font-bold"
                              >
                                닫기 ✕
                              </button>
                            </div>
                          </div>
                        )}
                        {/* 번호형 상위 소주제 캡슐('1) 요일 구하기', '2) 날짜의 합' 등)만 문항 번호 위에 표시 */}
                        {unit.subTopicRibbon && (() => {
                          const subTopicMatch = unit.subTopicRibbon.match(/^\s*(\d{1,2})\)\s+(.+)$/);
                          if (!subTopicMatch) return null;
                          return (
                            <div className="pb-0.5">
                              <div
                                className={`inline-flex items-center rounded-full shadow-xs overflow-hidden border ${
                                  isDark
                                    ? "bg-slate-700/95 border-slate-500/70 text-slate-100"
                                    : "bg-[#8ca7b5] border-[#7996a5] text-white"
                                }`}
                              >
                                <span
                                  className={`pl-4 pr-3 py-1.5 text-[18px] font-black leading-none rounded-r-full border-r-[2.5px] ${
                                    isDark
                                      ? "border-slate-300/80 bg-slate-800/80"
                                      : "border-white/95 bg-[#7d99a8]"
                                  }`}
                                >
                                  {subTopicMatch[1]}
                                </span>
                                <span className="px-4 py-1 text-[18px] font-extrabold tracking-tight leading-snug">
                                  {subTopicMatch[2]}
                                </span>
                              </div>
                            </div>
                          );
                        })()}

                        {/* 상단: 번호 배지 + 원본 교재 스타일 파란 대표 탐구문(첫 줄) + 검은색 공통 발문(둘째 줄) — 좌측부터 화면폭 3/4까지만 출력 */}
                        <div className="flex items-start justify-between gap-4">
                          <div
                            className={`flex w-full max-w-[75%] min-w-0 ${
                              unit.inquiryLead || unit.commonStem ? "items-baseline" : "items-start"
                            } gap-3.5`}
                          >
                          {!unit.hideBadge &&
                            (unit.checkboxBadge ? (
                              sourceMeta?.edition_status !== "PUBLISHED" && firstProb ? (
                                <button
                                  type="button"
                                  onClick={() =>
                                    openQuickNumEditor(
                                      firstProb,
                                      "header",
                                      unit.members.map((m) => m.prob)
                                    )
                                  }
                                  title={`개념 확인 체크박스 표시 중 (내부 번호: ${unit.qnum}${
                                    !hasSubCards && firstProb?.sub_num ? `(${firstProb.sub_num})` : ""
                                  }) · 클릭하여 번호 수정`}
                                  className="shrink-0 inline-flex items-center justify-center w-[2.5rem] relative top-[4px] cursor-pointer transition hover:scale-110"
                                >
                                  <ConceptCheckboxBadgeSvg
                                    boxColor={theme.checkboxBoxColor}
                                    checkColor={theme.checkboxCheckColor}
                                    fillColor={theme.checkboxFillColor}
                                    size={28}
                                  />
                                </button>
                              ) : (
                                <span className="shrink-0 inline-flex items-center justify-center w-[2.5rem] relative top-[4px]">
                                  <ConceptCheckboxBadgeSvg
                                    boxColor={theme.checkboxBoxColor}
                                    checkColor={theme.checkboxCheckColor}
                                    fillColor={theme.checkboxFillColor}
                                    size={28}
                                  />
                                </span>
                              )
                            ) : sourceMeta?.edition_status !== "PUBLISHED" && firstProb ? (
                              <button
                                type="button"
                                onClick={() =>
                                  openQuickNumEditor(
                                    firstProb,
                                    "header",
                                    unit.members.map((m) => m.prob)
                                  )
                                }
                                title="클릭하여 문항 번호·서브 번호를 수정하거나 Q 아래 서브 (1), (2)…로 묶습니다."
                                className={`shrink-0 inline-flex items-center justify-center min-w-[2.5rem] px-3.5 py-1 rounded-xl text-[19.5px] leading-[1.2] font-extrabold shadow-xs relative -top-[1px] cursor-pointer transition hover:ring-2 hover:ring-amber-400 hover:scale-[1.03] ${
                                  isCheckProb ? theme.checkBadgeBg : `${theme.badgeBg} ${theme.badgeText}`
                                }`}
                              >
                                {unit.qnum}
                                {!hasSubCards && firstProb?.sub_num ? `(${firstProb.sub_num})` : ""}
                              </button>
                            ) : (
                              <span
                                className={`shrink-0 inline-flex items-center justify-center min-w-[2.5rem] px-3.5 py-1 rounded-xl text-[19.5px] leading-[1.2] font-extrabold shadow-xs relative -top-[1px] ${
                                  isCheckProb ? theme.checkBadgeBg : `${theme.badgeBg} ${theme.badgeText}`
                                }`}
                              >
                                {unit.qnum}
                                {!hasSubCards && firstProb?.sub_num ? `(${firstProb.sub_num})` : ""}
                              </span>
                            ))}

                          <div className="flex-1 min-w-0 space-y-2.5">
                            {unit.inquiryLead && (
                              <PreviewMathHtml
                                className={`text-[24px] leading-[1.7] font-extrabold tracking-tight break-keep ${theme.inquiryText}`}
                                html={renderBoardMathHtml(unit.inquiryLead, isDark)}
                              />
                            )}

                            {unit.commonStem && (
                              <PreviewMathHtml
                                className={`text-[24.5px] leading-[1.72] font-bold tracking-tight break-keep ${theme.bodyText}`}
                                html={renderBoardMathHtml(unit.commonStem, isDark)}
                              />
                            )}
                          </div>
                          </div>

                          <div className="shrink-0 self-start mt-1 flex items-center gap-1.5">
                            <span className="text-xs px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 font-bold">
                              난이도 {firstProb?.difficulty || "중"}
                            </span>
                            {firstProb && (isMultiSub || Boolean(unit.members[0]?.subPrompt)) && (
                              <>
                                {sourceMeta?.edition_status !== "PUBLISHED" && (
                                  <>
                                    <button
                                      type="button"
                                      disabled={actionBusy}
                                      onClick={(e) => void handleToggleCheckboxBadge(firstProb, e.shiftKey)}
                                      className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                        unit.checkboxBadge
                                          ? "bg-teal-600 hover:bg-teal-700 text-white border-teal-600 shadow-2xs"
                                          : "bg-white hover:bg-slate-100 text-slate-600 border-slate-200"
                                      }`}
                                      title={
                                        unit.checkboxBadge
                                          ? `현재 번호(${unit.qnum})가 개념 확인 체크박스로 표시 중입니다. 클릭하면 번호로 되돌립니다 (Shift+클릭: 이 쪽 전체 전환).`
                                          : "내부 문항 번호는 유지한 채 번호 배지를 개념 확인 체크박스 모양으로 치환합니다 (Shift+클릭: 이 쪽 전체 치환)."
                                      }
                                    >
                                      {unit.checkboxBadge ? `☑️ 체크박스(${unit.qnum})` : "☑️ 체크박스"}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={actionBusy}
                                      onClick={() => void handleToggleHideQuestionNumber(firstProb, "badge")}
                                      className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                        unit.hideBadge
                                          ? "bg-rose-600 hover:bg-rose-700 text-white border-rose-600 shadow-2xs"
                                          : "bg-white hover:bg-slate-100 text-slate-600 border-slate-200"
                                      }`}
                                      title={
                                        unit.hideBadge
                                          ? `현재 칠판에서 문항 번호(${unit.qnum})가 숨겨져 있습니다. 클릭하면 다시 표시합니다.`
                                          : "내부 문항 번호는 유지한 채 칠판 화면에서만 번호 배지를 숨깁니다."
                                      }
                                    >
                                      {unit.hideBadge ? `🚫 번호숨김(${unit.qnum})` : "🙈 번호숨김"}
                                    </button>
                                    <button
                                      type="button"
                                      disabled={actionBusy}
                                      onClick={() =>
                                        openQuickNumEditor(
                                          firstProb,
                                          "header",
                                          unit.members.map((m) => m.prob)
                                        )
                                      }
                                      className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                        quickNumEditState?.targetQid === firstProb.question_id &&
                                        quickNumEditState?.scope === "header"
                                          ? "bg-amber-500 text-white border-amber-600"
                                          : "bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300"
                                      }`}
                                      title="문항 번호 수정 또는 이 페이지 문항들을 Q(1), (2)…로 한 번에 묶습니다."
                                    >
                                      # 번호·묶기
                                    </button>
                                  </>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openProblemEditor(firstProb)}
                                  className="text-xs px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-extrabold transition"
                                  title="공통 발문(색칠·[각도] 기호·미니그림) 및 첫 소문항을 바로 수정합니다."
                                >
                                  ✏️ 공통발문 수정
                                </button>
                              </>
                            )}
                            {firstProb && !isMultiSub && !unit.members[0]?.subPrompt && (
                              <>
                                {(firstProb.image_url || firstProb.image_2_url) && problems.length > 1 && (
                                  <button
                                    type="button"
                                    disabled={actionBusy}
                                    onClick={() => openImageMoveBar(firstProb, unit.members[0].ownImages[0])}
                                    className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                      movingImgState?.sourceQid === firstProb.question_id && !movingImgState?.inModal
                                        ? "bg-sky-600 text-white border-sky-600"
                                        : "bg-sky-50 hover:bg-sky-100 text-sky-800 border-sky-200"
                                    }`}
                                    title="이 문항의 그림을 같은 쪽 또는 다른 쪽의 문항/소문항 번호에 붙이거나(복제) 이동·맞교환합니다."
                                  >
                                    📋 그림 붙이기·이동
                                  </button>
                                )}
                                {sourceMeta?.edition_status !== "PUBLISHED" &&
                                  unit.members[0].ownImages.length >= 2 &&
                                  Boolean(firstProb.image_url && firstProb.image_2_url) && (() => {
                                    const isHoriz = shouldPlaceDualImagesHorizontally(firstProb);
                                    const gapPx = getDualImagesGapPx(firstProb);
                                    const gapLbl = gapPx < 44 ? "좁게" : gapPx < 110 ? "보통" : "선잇기";
                                    return (
                                      <>
                                        <button
                                          type="button"
                                          disabled={actionBusy}
                                          onClick={() => void handleToggleDualImagesHorizontal(firstProb)}
                                          className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                            isHoriz
                                              ? "bg-violet-600 hover:bg-violet-700 text-white border-violet-600 shadow-2xs"
                                              : "bg-violet-50 hover:bg-violet-100 text-violet-800 border-violet-200"
                                          }`}
                                          title="두 이미지를 가로로 나란히(선잇기·비교용) ↔ 세로 적층으로 즉시 전환합니다."
                                        >
                                          {isHoriz ? "↔ 가로배치중" : "↔ 가로 나란히"}
                                        </button>
                                        {isHoriz && (
                                          <>
                                            <button
                                              type="button"
                                              disabled={actionBusy}
                                              onClick={() => void handleSwapDualImages(firstProb)}
                                              className="text-xs px-2 py-1 rounded-lg bg-white hover:bg-violet-50 text-violet-700 border border-violet-200 font-extrabold transition disabled:opacity-50"
                                              title="좌·우 두 이미지의 순서를 맞바꿉니다."
                                            >
                                              ⇄ 좌우바꿈
                                            </button>
                                            <button
                                              type="button"
                                              disabled={actionBusy}
                                              onClick={() => void handleCycleDualImagesGap(firstProb)}
                                              className="text-xs px-2 py-1 rounded-lg bg-white hover:bg-violet-50 text-violet-700 border border-violet-200 font-extrabold transition disabled:opacity-50"
                                              title="가로로 놓인 두 이미지 사이의 간격을 조절합니다 (좁게 → 보통 → 선잇기용 넓게)."
                                            >
                                              ⇔ 간격:{gapLbl}
                                            </button>
                                          </>
                                        )}
                                      </>
                                    );
                                  })()}
                                {sourceMeta?.edition_status !== "PUBLISHED" &&
                                  canSplitProblemIntoTwoSubproblems(firstProb) && (
                                    <button
                                      type="button"
                                      disabled={actionBusy}
                                      onClick={() => void splitProblemIntoTwoSubproblems(firstProb)}
                                      className="text-xs px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-300 font-extrabold transition disabled:opacity-50"
                                      title="한 카드에 묶인 (1), (2) 두 도식 또는 본문을 소문항 2개로 분리합니다."
                                    >
                                      🔀 소문항 2개로 분리
                                    </button>
                                  )}
                                {sourceMeta?.edition_status !== "PUBLISHED" && (
                                  <button
                                    type="button"
                                    disabled={actionBusy}
                                    onClick={() =>
                                      void setProblemsExcluded(
                                        [firstProb],
                                        true,
                                        String(firstProb.question_number || "").toUpperCase() !== "Q"
                                      )
                                    }
                                    className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                      String(firstProb.question_number || "").toUpperCase() === "Q"
                                        ? "bg-rose-600 hover:bg-rose-700 text-white border-rose-600 shadow-xs"
                                        : "bg-white hover:bg-rose-50 text-slate-500 hover:text-rose-700 border-slate-200 hover:border-rose-300"
                                    }`}
                                    title={
                                      String(firstProb.question_number || "").toUpperCase() === "Q"
                                        ? "애매하게 Q로 들어간 비문항성 항목을 즉시 커트(교재 수록 제외)합니다."
                                        : "이 문항을 현재 초안 교재에서 제외(커트)합니다."
                                    }
                                  >
                                    {String(firstProb.question_number || "").toUpperCase() === "Q" ? "✂️ Q 커트" : "✂️ 제외"}
                                  </button>
                                )}
                                  {sourceMeta?.edition_status !== "PUBLISHED" && (
                                    <>
                                      <button
                                        type="button"
                                        disabled={actionBusy}
                                        onClick={(e) => void handleToggleCheckboxBadge(firstProb, e.shiftKey)}
                                        className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                          unit.checkboxBadge
                                            ? "bg-teal-600 hover:bg-teal-700 text-white border-teal-600 shadow-2xs"
                                            : "bg-white hover:bg-slate-100 text-slate-600 border-slate-200"
                                        }`}
                                        title={
                                          unit.checkboxBadge
                                            ? `현재 번호(${unit.qnum}${
                                                firstProb.sub_num ? `(${firstProb.sub_num})` : ""
                                              })가 개념 확인 체크박스로 표시 중입니다. 클릭하면 번호로 되돌립니다 (Shift+클릭: 이 쪽 전체 전환).`
                                            : "내부 문항 번호는 유지한 채 번호 배지를 개념 확인 체크박스 모양으로 치환합니다 (Shift+클릭: 이 쪽 전체 치환)."
                                        }
                                      >
                                        {unit.checkboxBadge
                                          ? `☑️ 체크박스(${unit.qnum}${firstProb.sub_num ? `(${firstProb.sub_num})` : ""})`
                                          : "☑️ 체크박스"}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={actionBusy}
                                        onClick={() => void handleToggleHideQuestionNumber(firstProb, "badge")}
                                        className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                          unit.hideBadge
                                            ? "bg-rose-600 hover:bg-rose-700 text-white border-rose-600 shadow-2xs"
                                            : "bg-white hover:bg-slate-100 text-slate-600 border-slate-200"
                                        }`}
                                        title={
                                          unit.hideBadge
                                            ? `현재 칠판에서 문항 번호(${unit.qnum}${firstProb.sub_num ? `(${firstProb.sub_num})` : ""})가 숨겨져 있습니다. 클릭하면 다시 표시합니다.`
                                            : "내부 문항 번호는 유지한 채 칠판 화면에서만 번호 배지를 숨깁니다."
                                        }
                                      >
                                        {unit.hideBadge
                                          ? `🚫 번호숨김(${unit.qnum}${firstProb.sub_num ? `(${firstProb.sub_num})` : ""})`
                                          : "🙈 번호숨김"}
                                      </button>
                                      <button
                                        type="button"
                                        disabled={actionBusy}
                                        onClick={() => openQuickNumEditor(firstProb, "header", [firstProb])}
                                        className={`text-xs px-2.5 py-1 rounded-lg border font-extrabold transition disabled:opacity-50 ${
                                          quickNumEditState?.targetQid === firstProb.question_id &&
                                          quickNumEditState?.scope === "header"
                                            ? "bg-amber-500 text-white border-amber-600"
                                            : "bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300"
                                        }`}
                                        title="문항 번호·서브 번호 수정 또는 이 페이지 문항들을 Q 아래 (1), (2)…로 한 번에 묶습니다."
                                      >
                                        # 번호·묶기
                                      </button>
                                    </>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => openProblemEditor(firstProb)}
                                    className="text-xs px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-extrabold transition"
                                    title="이 화면에서 바로 글자 색칠·텍스트·그림을 수정합니다."
                                  >
                                    ✏️ 바로 수정
                                  </button>
                                </>
                              )}
                            </div>
                          </div>

                          {firstProb && renderQuickNumEditorBar(firstProb, "header")}

                        {/* 공통 발문 그림: 좌측 70% 영역 기준 중앙(35% 중심), 폭 70% 초과 시 좌측 끝(0%)부터 최대 100%까지 자동 배치 */}
                        {unit.sharedImages.length > 0 && (
                          <div className="pt-1 w-full flex flex-col items-start gap-3">
                            {unit.sharedImages.map((imgSrc) => (
                              <div key={imgSrc} className="w-full flex justify-start">
                                <div className="min-w-[70%] w-fit max-w-full flex justify-center">
                                  <div className="relative group/img inline-block max-w-full">
                                    <SmartCropImg
                                      src={imgSrc}
                                      scale={imgScale}
                                      className="rounded-xl bg-white p-2.5 border border-slate-200/90"
                                    />
                                    {firstProb && problems.length > 1 && (
                                      <button
                                        type="button"
                                        disabled={actionBusy}
                                        onClick={() =>
                                          openImageMoveBar(
                                            firstProb,
                                            imgSrc,
                                            firstProb.image_2_url === imgSrc && firstProb.image_url !== imgSrc
                                              ? "img2"
                                              : "img1",
                                            false,
                                            "copy",
                                            true
                                          )
                                        }
                                        className="opacity-0 group-hover/img:opacity-100 focus:opacity-100 transition absolute top-2 left-2 z-10 px-2.5 py-1 rounded-lg bg-sky-600/95 hover:bg-sky-700 text-white text-[11px] font-black shadow-sm"
                                        title="이 공통 이미지를 다른 쪽이나 다른 문항 번호에도 메인/공통 이미지로 붙입니다."
                                      >
                                        📋 다른 번호에 붙이기
                                      </button>
                                    )}
                                  </div>
                                </div>
                              </div>
                            ))}
                            {firstProb && movingImgState?.fromSharedArea && (
                              <div className="w-full max-w-[75%]">{renderImageTransferBar(firstProb, false)}</div>
                            )}
                          </div>
                        )}

                        {!isMultiSub && !unit.members[0]?.subPrompt && firstProb && (() => {
                          const singleOwnImgs = unit.members[0].ownImages;
                          const singleQ2 = String(firstProb.question_2 || "").trim();
                          const singleQ2Between =
                            singleOwnImgs.length >= 2 &&
                            Boolean(singleQ2) &&
                            shouldPlaceQuestion2BetweenImages(firstProb, singleQ2);
                          const singleDualHoriz =
                            !singleQ2Between &&
                            singleOwnImgs.length === 2 &&
                            shouldPlaceDualImagesHorizontally(firstProb);
                          const singleDualGapPx = getDualImagesGapPx(firstProb);
                          const singleQ2Hang = singleQ2 ? splitLeadingHangMarker(singleQ2) : null;

                          const renderSingleImgItem = (u: string) => (
                            <div key={u} className="w-full flex justify-start">
                              <div className="min-w-[70%] w-fit max-w-full flex justify-center">
                                <div className="relative group/img inline-block max-w-full">
                                  <SmartCropImg
                                    src={u}
                                    scale={imgScale}
                                    className="rounded-xl bg-white p-3 border border-slate-200/90"
                                  />
                                  {problems.length > 1 && (
                                    <button
                                      type="button"
                                      disabled={actionBusy}
                                      onClick={() =>
                                        openImageMoveBar(
                                          firstProb,
                                          u,
                                          firstProb.image_2_url === u && firstProb.image_url !== u
                                            ? "img2"
                                            : "img1",
                                          false,
                                          "copy"
                                        )
                                      }
                                      className="opacity-0 group-hover/img:opacity-100 focus:opacity-100 transition absolute top-2 left-2 z-10 px-2.5 py-1 rounded-lg bg-sky-600/95 hover:bg-sky-700 text-white text-[11px] font-black shadow-sm"
                                      title="이 이미지를 다른 쪽이나 다른 문항 번호에 메인/보조 이미지로 붙이거나 이동합니다."
                                    >
                                      📋 다른 번호에 붙이기
                                    </button>
                                  )}
                                </div>
                              </div>
                            </div>
                          );

                          const renderSingleQ2Block = () =>
                            singleQ2 ? (
                              <div
                                className={`w-full max-w-[75%] flex items-start justify-between gap-2 ${
                                  unit.hideBadge
                                    ? ""
                                    : singleQ2Hang?.kind === "paren"
                                      ? "pl-[1.8125rem]"
                                      : "pl-[3.35rem]"
                                }`}
                              >
                                <div className="min-w-0 flex-1">
                                  {singleQ2Hang ? (
                                    <div
                                      className={`flex items-baseline text-[23px] leading-[1.68] font-bold ${theme.bodyText}`}
                                    >
                                      <span
                                        className={`shrink-0 select-none ${
                                          singleQ2Hang.kind === "paren" ? "w-[2.25rem]" : "w-[1.75rem]"
                                        }`}
                                      >
                                        {singleQ2Hang.marker}
                                      </span>
                                      <PreviewMathHtml
                                        className="min-w-0 flex-1 whitespace-pre-line break-keep"
                                        html={renderBoardMathHtml(singleQ2Hang.rest, isDark)}
                                      />
                                    </div>
                                  ) : (
                                    <PreviewMathHtml
                                      className={`text-[23px] leading-[1.68] font-bold whitespace-pre-line break-keep ${theme.bodyText}`}
                                      html={renderBoardMathHtml(singleQ2, isDark)}
                                    />
                                  )}
                                </div>
                                {singleOwnImgs.length >= 2 && sourceMeta?.edition_status !== "PUBLISHED" && (
                                  <button
                                    type="button"
                                    disabled={actionBusy}
                                    onClick={() => void handleToggleQuestion2BetweenImages(firstProb)}
                                    className="shrink-0 px-2 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 text-[11px] font-extrabold transition disabled:opacity-50"
                                    title="두 이미지 사이 ↔ 두 이미지 아래로 이 발문의 위치를 즉시 전환합니다."
                                  >
                                    {singleQ2Between ? "↕ 두 그림 아래로" : "↕ 두 그림 사이로"}
                                  </button>
                                )}
                              </div>
                            ) : null;

                          return (
                            <div className="w-full space-y-3">
                              {singleQ2Between ? (
                                <>
                                  <div className="pt-1 w-full flex flex-col items-start gap-3">
                                    {renderSingleImgItem(singleOwnImgs[0])}
                                  </div>
                                  {renderSingleQ2Block()}
                                  <div className="pt-1 w-full flex flex-col items-start gap-3">
                                    {singleOwnImgs.slice(1).map((u) => renderSingleImgItem(u))}
                                  </div>
                                </>
                              ) : (
                                <>
                                  {singleOwnImgs.length > 0 &&
                                    (singleDualHoriz ? (
                                      <div className="pt-1 w-full flex justify-start">
                                        <div
                                          className="min-w-[70%] w-fit max-w-full flex flex-row flex-nowrap items-center justify-center rounded-xl bg-white p-3 border border-slate-200/90"
                                          style={{ gap: `${singleDualGapPx}px` }}
                                        >
                                          {singleOwnImgs.map((u) => (
                                            <div
                                              key={u}
                                              className="relative group/img min-w-0 shrink flex items-center justify-center"
                                            >
                                              <SmartCropImg src={u} scale={imgScale} className="max-w-full" />
                                              {problems.length > 1 && (
                                                <button
                                                  type="button"
                                                  disabled={actionBusy}
                                                  onClick={() =>
                                                    openImageMoveBar(
                                                      firstProb,
                                                      u,
                                                      firstProb.image_2_url === u && firstProb.image_url !== u
                                                        ? "img2"
                                                        : "img1",
                                                      false,
                                                      "copy"
                                                    )
                                                  }
                                                  className="opacity-0 group-hover/img:opacity-100 focus:opacity-100 transition absolute top-1 left-1 z-10 px-2 py-0.5 rounded-lg bg-sky-600/95 hover:bg-sky-700 text-white text-[11px] font-black shadow-sm"
                                                  title="이 이미지를 다른 쪽이나 다른 문항 번호에 메인/보조 이미지로 붙이거나 이동합니다."
                                                >
                                                  📋 다른 번호에 붙이기
                                                </button>
                                              )}
                                            </div>
                                          ))}
                                        </div>
                                      </div>
                                    ) : (
                                      <div className="pt-1 w-full flex flex-col items-start gap-3">
                                        {singleOwnImgs.map((u) => renderSingleImgItem(u))}
                                      </div>
                                    ))}
                                  {renderSingleQ2Block()}
                                </>
                              )}

                              {Array.isArray(firstProb.options) && firstProb.options.length > 0 && (
                                <div
                                  className={`w-full max-w-[75%] ${
                                    unit.hideBadge ? "" : "pl-[3.35rem]"
                                  } grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-2`}
                                >
                                  {firstProb.options.map((opt: any, oIdx: number) => (
                                    <PreviewMathHtml
                                      key={oIdx}
                                      className={`px-4 py-2 rounded-xl border text-[21px] font-bold ${
                                        isDark ? "border-slate-700 bg-slate-800" : "border-slate-200 bg-slate-50"
                                      } ${theme.bodyText}`}
                                      html={`${"①②③④⑤"[oIdx] || `${oIdx + 1}.`} ${renderBoardMathHtml(
                                        typeof opt === "string" ? opt : opt?.text || JSON.stringify(opt),
                                        isDark
                                      )}`}
                                    />
                                  ))}
                                </div>
                              )}
                            </div>
                          );
                        })()}

                        {firstProb &&
                          !isMultiSub &&
                          !unit.members[0]?.subPrompt &&
                          !movingImgState?.fromSharedArea &&
                          renderImageTransferBar(firstProb, false)}

                        {/* 하단 공통 추가 발문(commonQuestion2): '(2) ...' 소문항 번호 시작이면 소문항 기준선(29px)에 내어쓰기, 일반 지시문이면 상단 본문 기준선(3.35rem)에 정렬 */}
                        {(isMultiSub || Boolean(unit.members[0]?.subPrompt)) &&
                          unit.commonQuestion2 &&
                          (() => {
                            const cq2Hang = splitLeadingHangMarker(unit.commonQuestion2);
                            const isParenCq2 = cq2Hang?.kind === "paren";
                            return (
                              <div
                                className={`w-full max-w-[75%] pt-1 ${
                                  unit.hideBadge ? "" : isParenCq2 ? "pl-[1.8125rem]" : "pl-[3.35rem]"
                                }`}
                              >
                                {cq2Hang ? (
                                  <div
                                    className={`flex items-baseline text-[24px] leading-[1.72] font-bold tracking-tight ${theme.bodyText}`}
                                  >
                                    <span
                                      className={`shrink-0 select-none ${
                                        cq2Hang.kind === "paren" ? "w-[2.25rem]" : "w-[1.75rem]"
                                      }`}
                                    >
                                      {cq2Hang.marker}
                                    </span>
                                    <PreviewMathHtml
                                      className="min-w-0 flex-1 whitespace-pre-line break-keep"
                                      html={renderBoardMathHtml(cq2Hang.rest, isDark)}
                                    />
                                  </div>
                                ) : (
                                  <PreviewMathHtml
                                    className={`text-[24px] leading-[1.72] font-bold tracking-tight whitespace-pre-line break-keep ${theme.bodyText}`}
                                    html={renderBoardMathHtml(unit.commonQuestion2, isDark)}
                                  />
                                )}
                              </div>
                            );
                          })()}

                        {/* 소문항 배치((1), (2), (3) 및 소소문항 ①, ②, ③ 들여쓰기·내어쓰기 계층 정렬) */}
                        {(isMultiSub || Boolean(unit.members[0]?.subPrompt)) && (
                          <div
                            className={
                              isEvenSlideSpacing && isMultiSub
                                ? "flex-1 flex flex-col gap-4 pt-2 pl-2"
                                : "space-y-4 pt-2 pl-2"
                            }
                          >
                            {(() => {
                              const unitHasParenCommonQ2 =
                                splitLeadingHangMarker(unit.commonQuestion2)?.kind === "paren";
                              const parenIntroSubNums = new Set<number>();
                              for (const m of unit.members) {
                                if (
                                  m.subGroupIntro &&
                                  splitLeadingHangMarker(m.subGroupIntro)?.kind === "paren" &&
                                  Number(m.prob.sub_num) > 0
                                ) {
                                  parenIntroSubNums.add(Number(m.prob.sub_num));
                                }
                              }
                              return unit.members.map(
                                ({ prob, subPrompt, subQuestion2, subGroupIntro, ownImages }, subIdx) => {
                                  if (!isMultiSub && !subPrompt) return null;
                                  const hideSubMarker =
                                    hasHideSubNumTag(prob.question) || hasHideSubNumTag(prob.question_2);
                                  const adjSubPrompt = hideSubMarker
                                    ? subPrompt.trim().replace(/^\(\s*\d{1,2}\s*\)\s*/, "")
                                    : subPrompt;
                                  const rawSubQ2Orig = (
                                    subQuestion2 !== undefined ? subQuestion2 : prob.question_2 || ""
                                  ).trim();
                                  const rawSubQ2 = hideSubMarker
                                    ? rawSubQ2Orig.replace(/^\(\s*\d{1,2}\s*\)\s*/, "")
                                    : rawSubQ2Orig;
                                  const onlySubMarker =
                                    !hideSubMarker && /^\(\s*\d+\s*\)$/.test(adjSubPrompt.trim());
                                  const forceShowSubMarker =
                                    !hideSubMarker &&
                                    (/\[서브번호표시\]/.test(prob.question || "") ||
                                      /\[서브번호표시\]/.test(prob.question_2 || ""));
                                  const q2HasOwnSubMarker =
                                    /^(?:\(\s*\d+\s*\)|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]|\[\s*(?:방법|규칙|단계|조건)\s*\d+\s*\])/.test(
                                      rawSubQ2
                                    );
                                  const q2StartsWithAnswerGuide =
                                    /^(?:_{3,}|\[\s*(?:풀이|식|답|예|설명|이유)\s*\]|(?:풀이|식|답|이유|설명)\s*:)/.test(
                                      rawSubQ2
                                    );
                                  const mergeMarkerIntoQ2 =
                                    Boolean(unit.commonQuestion2) &&
                                    onlySubMarker &&
                                    !forceShowSubMarker &&
                                    ownImages.length === 0 &&
                                    Boolean(rawSubQ2) &&
                                    !q2HasOwnSubMarker &&
                                    !q2StartsWithAnswerGuide;
                                  const effectiveSubQ2 = mergeMarkerIntoQ2
                                    ? `${adjSubPrompt.trim()} ${rawSubQ2}`
                                    : rawSubQ2;
                                  const showTopSubPrompt =
                                    Boolean(adjSubPrompt) &&
                                    !mergeMarkerIntoQ2 &&
                                    (!onlySubMarker ||
                                      (ownImages.length === 0 && !q2HasOwnSubMarker) ||
                                      forceShowSubMarker);
                                  const promoteSubQ2ToHeaderRow =
                                    !showTopSubPrompt && ownImages.length === 0 && Boolean(effectiveSubQ2);
                                  const primaryCardText = (showTopSubPrompt ? adjSubPrompt : effectiveSubQ2).trim();
                                  const startsWithCircled =
                                    /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]/.test(primaryCardText);
                                  const isNestedSubSubCard =
                                    Number(prob.sub_sub_num) > 0 ||
                                    (startsWithCircled &&
                                      (unitHasParenCommonQ2 || parenIntroSubNums.has(Number(prob.sub_num) || 0)));
                                  const introHang = subGroupIntro ? splitLeadingHangMarker(subGroupIntro) : null;
                                  const topPromptHang = showTopSubPrompt ? splitLeadingHangMarker(adjSubPrompt) : null;
                                  const effQ2Hang = effectiveSubQ2 ? splitLeadingHangMarker(effectiveSubQ2) : null;
                                  const subItemKey = `prob:${prob.question_id}`;
                                  return (
                                    <div
                                      key={prob.question_id}
                                      className={
                                        isEvenSlideSpacing && isMultiSub
                                          ? "flex-1 flex flex-col justify-start space-y-3"
                                          : "space-y-4"
                                      }
                                    >
                                      {subIdx > 0 &&
                                        renderStackedDivider(
                                          subItemKey,
                                          prob.staging_id,
                                          `(${prob.sub_num || subIdx + 1})번 소문항부터 다음 구간(새 화면)으로 분리합니다 (공통 발문은 자동 유지).`,
                                          true
                                        )}
                                      {subGroupIntro && (
                                        <div
                                          className={`w-full max-w-[75%] pt-1 ${
                                            introHang?.kind === "paren" ? "pl-[1.3125rem]" : "pl-[2.85rem]"
                                          }`}
                                        >
                                          {introHang ? (
                                            <div
                                              className={`flex items-baseline text-[23.5px] leading-[1.7] font-bold tracking-tight ${theme.bodyText}`}
                                            >
                                              <span
                                                className={`shrink-0 select-none ${
                                                  introHang.kind === "paren" ? "w-[2.25rem]" : "w-[1.75rem]"
                                                }`}
                                              >
                                                {introHang.marker}
                                              </span>
                                              <PreviewMathHtml
                                                className="min-w-0 flex-1 whitespace-pre-line break-keep"
                                                html={renderBoardMathHtml(introHang.rest, isDark)}
                                              />
                                            </div>
                                          ) : (
                                            <PreviewMathHtml
                                              className={`text-[23.5px] leading-[1.7] font-bold tracking-tight whitespace-pre-line break-keep ${theme.bodyText}`}
                                              html={renderBoardMathHtml(subGroupIntro, isDark)}
                                            />
                                          )}
                                        </div>
                                      )}
                                      <div
                                        className={`relative rounded-2xl border px-5 py-4 space-y-3 ${
                                          isNestedSubSubCard ? "ml-[2.25rem]" : ""
                                        } ${
                                          isDark ? "bg-slate-800/70 border-slate-700" : "bg-slate-50/70 border-slate-200/80"
                                        }`}
                                      >
                                      <div className="flex items-start justify-between gap-3">
                                        <div className="w-full max-w-[75%] min-w-0">
                                          {showTopSubPrompt &&
                                            (topPromptHang ? (
                                              <div
                                                className={`flex items-baseline text-[23px] leading-[1.68] font-bold ${theme.bodyText}`}
                                              >
                                                <span
                                                  className={`shrink-0 select-none ${
                                                    topPromptHang.kind === "paren" ? "w-[2.25rem]" : "w-[1.75rem]"
                                                  }`}
                                                >
                                                  {topPromptHang.marker}
                                                </span>
                                                <PreviewMathHtml
                                                  className="min-w-0 flex-1 break-keep"
                                                  html={renderBoardMathHtml(topPromptHang.rest, isDark)}
                                                />
                                              </div>
                                            ) : (
                                              <PreviewMathHtml
                                                className={`text-[23px] leading-[1.68] font-bold break-keep ${theme.bodyText}`}
                                                html={renderBoardMathHtml(adjSubPrompt, isDark)}
                                              />
                                            ))}
                                          {promoteSubQ2ToHeaderRow &&
                                            (effQ2Hang ? (
                                              <div
                                                className={`flex items-baseline text-[23px] leading-[1.68] font-bold ${theme.bodyText}`}
                                              >
                                                <span
                                                  className={`shrink-0 select-none ${
                                                    effQ2Hang.kind === "paren" ? "w-[2.25rem]" : "w-[1.75rem]"
                                                  }`}
                                                >
                                                  {effQ2Hang.marker}
                                                </span>
                                                <PreviewMathHtml
                                                  className="min-w-0 flex-1 whitespace-pre-line break-keep"
                                                  html={renderBoardMathHtml(effQ2Hang.rest, isDark)}
                                                />
                                              </div>
                                            ) : (
                                              <PreviewMathHtml
                                                className={`text-[23px] leading-[1.68] font-bold whitespace-pre-line break-keep ${theme.bodyText}`}
                                                html={renderBoardMathHtml(effectiveSubQ2, isDark)}
                                              />
                                            ))}
                                        </div>
                                    <div className="shrink-0 flex items-center gap-1.5">
                                      {ownImages.length > 0 && problems.length > 1 && (
                                        <button
                                          type="button"
                                          disabled={actionBusy}
                                          onClick={() => openImageMoveBar(prob, ownImages[0])}
                                          className={`text-xs px-2 py-1 rounded-lg border font-extrabold shadow-2xs transition disabled:opacity-50 ${
                                            movingImgState?.sourceQid === prob.question_id && !movingImgState?.inModal
                                              ? "bg-sky-600 text-white border-sky-600"
                                              : "bg-white hover:bg-sky-50 text-sky-700 border-sky-200 hover:border-sky-300"
                                          }`}
                                          title="이 소문항의 그림을 다른 쪽(예: p.89 (2)번)이나 다른 번호에 메인 이미지로 붙이거나 이동·맞교환합니다."
                                        >
                                          📋 그림 붙이기·이동
                                        </button>
                                      )}
                                      {sourceMeta?.edition_status !== "PUBLISHED" &&
                                        ownImages.length >= 2 &&
                                        Boolean(prob.image_url && prob.image_2_url) && (() => {
                                          const isSubHoriz = shouldPlaceDualImagesHorizontally(prob);
                                          const subGapPx = getDualImagesGapPx(prob);
                                          const subGapLbl = subGapPx < 44 ? "좁게" : subGapPx < 110 ? "보통" : "선잇기";
                                          return (
                                            <>
                                              <button
                                                type="button"
                                                disabled={actionBusy}
                                                onClick={() => void handleToggleDualImagesHorizontal(prob)}
                                                className={`text-xs px-2 py-1 rounded-lg border font-extrabold shadow-2xs transition disabled:opacity-50 ${
                                                  isSubHoriz
                                                    ? "bg-violet-600 hover:bg-violet-700 text-white border-violet-600"
                                                    : "bg-white hover:bg-violet-50 text-violet-700 border-violet-200"
                                                }`}
                                                title="두 이미지를 가로로 나란히(선잇기·비교용) ↔ 세로 적층으로 즉시 전환합니다."
                                              >
                                                {isSubHoriz ? "↔ 가로배치중" : "↔ 가로 나란히"}
                                              </button>
                                              {isSubHoriz && (
                                                <>
                                                  <button
                                                    type="button"
                                                    disabled={actionBusy}
                                                    onClick={() => void handleSwapDualImages(prob)}
                                                    className="text-xs px-2 py-1 rounded-lg bg-white hover:bg-violet-50 text-violet-700 border border-violet-200 font-extrabold shadow-2xs transition disabled:opacity-50"
                                                    title="좌·우 두 이미지의 순서를 맞바꿉니다."
                                                  >
                                                    ⇄ 좌우바꿈
                                                  </button>
                                                  <button
                                                    type="button"
                                                    disabled={actionBusy}
                                                    onClick={() => void handleCycleDualImagesGap(prob)}
                                                    className="text-xs px-2 py-1 rounded-lg bg-white hover:bg-violet-50 text-violet-700 border border-violet-200 font-extrabold shadow-2xs transition disabled:opacity-50"
                                                    title="가로로 놓인 두 이미지 사이의 간격을 조절합니다 (좁게 → 보통 → 선잇기용 넓게)."
                                                  >
                                                    ⇔ 간격:{subGapLbl}
                                                  </button>
                                                </>
                                              )}
                                            </>
                                          );
                                        })()}
                                      {sourceMeta?.edition_status !== "PUBLISHED" && (
                                        <button
                                          type="button"
                                          disabled={actionBusy}
                                          onClick={() =>
                                            void setProblemsExcluded(
                                              [prob],
                                              true,
                                              String(prob.question_number || "").toUpperCase() !== "Q"
                                            )
                                          }
                                          className="text-xs px-2 py-1 rounded-lg bg-white hover:bg-rose-50 text-slate-500 hover:text-rose-700 border border-slate-200 hover:border-rose-300 font-bold shadow-2xs transition disabled:opacity-50"
                                          title="이 소문항을 현재 초안 교재에서 커트(제외)합니다."
                                        >
                                          ✂️ 제외
                                        </button>
                                      )}
                                        {sourceMeta?.edition_status !== "PUBLISHED" && (
                                          <>
                                            <button
                                              type="button"
                                              disabled={actionBusy}
                                              onClick={() => void handleToggleHideQuestionNumber(prob, "sub")}
                                              className={`text-xs px-2 py-1 rounded-lg border font-extrabold shadow-2xs transition disabled:opacity-50 ${
                                                hideSubMarker
                                                  ? "bg-rose-600 hover:bg-rose-700 text-white border-rose-600"
                                                  : "bg-white hover:bg-slate-100 text-slate-600 border-slate-200"
                                              }`}
                                              title={
                                                hideSubMarker
                                                  ? `현재 (${prob.sub_num || subIdx + 1}) 서브번호가 숨겨져 있습니다. 클릭하면 다시 표시합니다.`
                                                  : `이 소문항의 (${prob.sub_num || subIdx + 1}) 번호 표기를 칠판에서 숨깁니다.`
                                              }
                                            >
                                              {hideSubMarker
                                                ? `🚫 (${prob.sub_num || subIdx + 1})숨김중`
                                                : `🙈 (${prob.sub_num || subIdx + 1})숨김`}
                                            </button>
                                            <button
                                              type="button"
                                              disabled={actionBusy}
                                              onClick={() => openQuickNumEditor(prob, "sub", [prob])}
                                              className={`text-xs px-2 py-1 rounded-lg border font-extrabold shadow-2xs transition disabled:opacity-50 ${
                                                quickNumEditState?.targetQid === prob.question_id &&
                                                quickNumEditState?.scope === "sub"
                                                  ? "bg-amber-500 text-white border-amber-600"
                                                  : "bg-white hover:bg-amber-50 text-amber-900 border-amber-300"
                                              }`}
                                              title="이 소문항의 쪽·메인 번호·서브 번호를 수정합니다."
                                            >
                                              # 번호
                                            </button>
                                          </>
                                        )}
                                        <button
                                          type="button"
                                          onClick={() => openProblemEditor(prob)}
                                          className="text-xs px-2.5 py-1 rounded-lg bg-white hover:bg-indigo-50 text-indigo-700 border border-indigo-200 font-extrabold shadow-2xs transition"
                                          title="이 소문항의 글자 색칠·텍스트·그림을 바로 수정합니다."
                                        >
                                          ✏️ 수정
                                        </button>
                                      </div>
                                    </div>
                                    {renderQuickNumEditorBar(prob, "sub")}
                                    {(() => {
                                      const subQ2Visible = Boolean(effectiveSubQ2 && !promoteSubQ2ToHeaderRow);
                                      const subQ2Between =
                                        ownImages.length >= 2 &&
                                        subQ2Visible &&
                                        shouldPlaceQuestion2BetweenImages(prob, effectiveSubQ2);
                                      const subDualHoriz =
                                        !subQ2Between &&
                                        ownImages.length === 2 &&
                                        shouldPlaceDualImagesHorizontally(prob);
                                      const subDualGapPx = getDualImagesGapPx(prob);

                                      const renderSubImgItem = (u: string) => (
                                        <div key={u} className="w-full flex justify-start">
                                          <div
                                            className="w-fit max-w-full flex justify-center"
                                            style={{ minWidth: "min(100%, calc(70% - 23px))" }}
                                          >
                                            <div className="relative group/img inline-block max-w-full">
                                              <SmartCropImg
                                                src={u}
                                                scale={imgScale}
                                                className="rounded-xl bg-white p-2.5 border border-slate-200"
                                              />
                                              {problems.length > 1 && (
                                                <button
                                                  type="button"
                                                  disabled={actionBusy}
                                                  onClick={() =>
                                                    openImageMoveBar(
                                                      prob,
                                                      u,
                                                      prob.image_2_url === u && prob.image_url !== u ? "img2" : "img1",
                                                      false,
                                                      "copy"
                                                    )
                                                  }
                                                  className="opacity-0 group-hover/img:opacity-100 focus:opacity-100 transition absolute top-2 left-2 z-10 px-2.5 py-1 rounded-lg bg-sky-600/95 hover:bg-sky-700 text-white text-[11px] font-black shadow-sm"
                                                  title="이 이미지를 다른 쪽(예: 다음 쪽 (2)번)이나 다른 번호에 메인/보조 이미지로 붙입니다."
                                                >
                                                  📋 다른 번호에 붙이기
                                                </button>
                                              )}
                                            </div>
                                          </div>
                                        </div>
                                      );

                                      const renderSubQ2Block = () =>
                                        subQ2Visible ? (
                                          <div className="w-full max-w-[75%] flex items-start justify-between gap-2">
                                            <div className="min-w-0 flex-1">
                                              {effQ2Hang ? (
                                                <div
                                                  className={`flex items-baseline text-[22px] leading-[1.68] font-bold ${theme.bodyText}`}
                                                >
                                                  <span
                                                    className={`shrink-0 select-none ${
                                                      effQ2Hang.kind === "paren" ? "w-[2.25rem]" : "w-[1.75rem]"
                                                    }`}
                                                  >
                                                    {effQ2Hang.marker}
                                                  </span>
                                                  <PreviewMathHtml
                                                    className="min-w-0 flex-1 whitespace-pre-line break-keep"
                                                    html={renderBoardMathHtml(effQ2Hang.rest, isDark)}
                                                  />
                                                </div>
                                              ) : (
                                                <PreviewMathHtml
                                                  className={`text-[22px] leading-[1.68] font-bold whitespace-pre-line break-keep ${theme.bodyText}`}
                                                  html={renderBoardMathHtml(effectiveSubQ2, isDark)}
                                                />
                                              )}
                                            </div>
                                            {ownImages.length >= 2 && sourceMeta?.edition_status !== "PUBLISHED" && (
                                              <button
                                                type="button"
                                                disabled={actionBusy}
                                                onClick={() => void handleToggleQuestion2BetweenImages(prob)}
                                                className="shrink-0 px-2 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-300 text-[11px] font-extrabold transition disabled:opacity-50"
                                                title="두 이미지 사이 ↔ 두 이미지 아래로 이 발문의 위치를 즉시 전환합니다."
                                              >
                                                {subQ2Between ? "↕ 두 그림 아래로" : "↕ 두 그림 사이로"}
                                              </button>
                                            )}
                                          </div>
                                        ) : null;

                                      return subQ2Between ? (
                                        <>
                                          <div className="w-full flex flex-col items-start gap-3 pt-1">
                                            {renderSubImgItem(ownImages[0])}
                                          </div>
                                          {renderSubQ2Block()}
                                          <div className="w-full flex flex-col items-start gap-3 pt-1">
                                            {ownImages.slice(1).map((u) => renderSubImgItem(u))}
                                          </div>
                                        </>
                                      ) : (
                                        <>
                                          {ownImages.length > 0 &&
                                            (subDualHoriz ? (
                                              <div className="w-full flex justify-start pt-1">
                                                <div
                                                  className="w-fit max-w-full flex flex-row flex-nowrap items-center justify-center rounded-xl bg-white p-2.5 border border-slate-200"
                                                  style={{
                                                    minWidth: "min(100%, calc(70% - 23px))",
                                                    gap: `${subDualGapPx}px`,
                                                  }}
                                                >
                                                  {ownImages.map((u) => (
                                                    <div
                                                      key={u}
                                                      className="relative group/img min-w-0 shrink flex items-center justify-center"
                                                    >
                                                      <SmartCropImg src={u} scale={imgScale} className="max-w-full" />
                                                      {problems.length > 1 && (
                                                        <button
                                                          type="button"
                                                          disabled={actionBusy}
                                                          onClick={() =>
                                                            openImageMoveBar(
                                                              prob,
                                                              u,
                                                              prob.image_2_url === u && prob.image_url !== u
                                                                ? "img2"
                                                                : "img1",
                                                              false,
                                                              "copy"
                                                            )
                                                          }
                                                          className="opacity-0 group-hover/img:opacity-100 focus:opacity-100 transition absolute top-1 left-1 z-10 px-2 py-0.5 rounded-lg bg-sky-600/95 hover:bg-sky-700 text-white text-[11px] font-black shadow-sm"
                                                          title="이 이미지를 다른 쪽이나 다른 번호에 메인/보조 이미지로 붙입니다."
                                                        >
                                                          📋 다른 번호에 붙이기
                                                        </button>
                                                      )}
                                                    </div>
                                                  ))}
                                                </div>
                                              </div>
                                            ) : (
                                              <div className="w-full flex flex-col items-start gap-3 pt-1">
                                                {ownImages.map((u) => renderSubImgItem(u))}
                                              </div>
                                            ))}
                                          {renderSubQ2Block()}
                                        </>
                                      );
                                    })()}
                                  {!movingImgState?.fromSharedArea && renderImageTransferBar(prob, false)}
                                  {showAnswers && (prob.answer || prob.explanation) && (
                                    <div className="pt-2.5 border-t border-amber-300/60 text-base font-bold text-amber-700 dark:text-amber-300">
                                      <span>정답: </span>
                                      <PreviewMathHtml as="span" html={renderBoardMathHtml(prob.answer, isDark)} />
                                      {prob.explanation && (
                                        <PreviewMathHtml
                                          className="mt-1 text-sm font-medium opacity-90"
                                          html={renderBoardMathHtml(prob.explanation, isDark)}
                                        />
                                      )}
                                    </div>
                                  )}
                                  </div>
                                </div>
                              );
                                }
                              );
                            })()}
                          </div>
                        )}

                        {(() => {
                          const lastMember = unit.members[unit.members.length - 1];
                          const lastProb = lastMember?.prob;
                          if (!lastProb) return null;
                          return renderBottomSolvingSpaceControl(
                            `prob:${lastProb.question_id}`,
                            lastProb.staging_id,
                            uIdx === currentSlide.units.length - 1,
                            hasSubCards
                          );
                        })()}
                      </div>

                      {!isMultiSub && !unit.members[0]?.subPrompt && showAnswers && firstProb && (firstProb.answer || firstProb.explanation) && (
                        <div className="mt-4 pt-3 border-t border-amber-200 text-lg font-bold text-amber-700 dark:text-amber-300">
                          정답: <PreviewMathHtml as="span" html={renderBoardMathHtml(firstProb.answer, isDark)} />
                          {(firstProb.explanation || firstProb.step_3_process) && (
                            <PreviewMathHtml
                              className="mt-1 text-sm font-medium text-slate-600 dark:text-slate-300"
                              html={renderBoardMathHtml(firstProb.explanation || firstProb.step_3_process, isDark)}
                            />
                          )}
                        </div>
                      )}
                      </div>
                    </React.Fragment>
                  );
                })}
              </div>
            )}
          </div>
  );
}
