// src/app/(dashboard)/taxonomy-workbench/_components/ActiveProblemFocusPane.tsx
"use client";

import React, { useState } from "react";
import Link from "next/link";
import {
  HOLD_QUEUE_BOOK_KEY,
  WorkbenchMathBlock,
  difficultyBadgeClass,
  extractCuratedMeta,
  extractHoldMeta,
  formatLocatorLabel,
  getBoxWidthPct,
  getCleanUrl,
  type ResolvedCurriculumInfo,
  type ResolvedThinkingInfo,
  type UndoHistoryEntry,
  type WorkbenchAxis,
} from "../workbenchTypes";

interface ActiveProblemFocusPaneProps {
  selectedBook: string;
  isHoldQueueMode: boolean;
  question: Record<string, any> | null;
  questionIndex: number;
  totalQuestions: number;
  activeAxis: WorkbenchAxis;
  onChangeAxis: (axis: WorkbenchAxis) => void;
  currMeta: ResolvedCurriculumInfo;
  thkMeta: ResolvedThinkingInfo;
  canEdit: boolean;
  isMutating: boolean;
  isHeld: boolean;
  onToggleHoldCurrent: (nextHeld: boolean, advanceNext: boolean) => void;
  autoAdvanceOnMove: boolean;
  onToggleAutoAdvance: (next: boolean) => void;
  onPrevQuestion: () => void;
  onNextQuestion: () => void;
  onConfirmAndNext: () => void;
  onToggleCuratedOnly: (nextCurated: boolean) => void;
  lastUndo: UndoHistoryEntry | null;
  onUndo: () => void;
  onOpenRenameCurrent: (axis: WorkbenchAxis) => void;
  onZoomImage: (url: string) => void;
}

export default function ActiveProblemFocusPane({
  selectedBook,
  isHoldQueueMode,
  question,
  questionIndex,
  totalQuestions,
  activeAxis,
  onChangeAxis,
  currMeta,
  thkMeta,
  canEdit,
  isMutating,
  isHeld,
  onToggleHoldCurrent,
  autoAdvanceOnMove,
  onToggleAutoAdvance,
  onPrevQuestion,
  onNextQuestion,
  onConfirmAndNext,
  onToggleCuratedOnly,
  lastUndo,
  onUndo,
  onOpenRenameCurrent,
  onZoomImage,
}: ActiveProblemFocusPaneProps) {
  const [showSolutionDetail, setShowSolutionDetail] = useState(true);

  if (!question) {
    return (
      <section className="w-[36%] min-w-[360px] max-w-[540px] shrink-0 bg-slate-50 border-r border-slate-200 flex flex-col items-center justify-center p-8 text-center">
        <div className="w-14 h-14 rounded-2xl bg-white border border-slate-200 shadow-xs flex items-center justify-center text-2xl mb-3">
          🧭
        </div>
        <h2 className="text-sm font-extrabold text-slate-800">
          좌측에서 교재와 문항을 선택해 주세요
        </h2>
        <p className="text-xs text-slate-500 mt-1.5 leading-relaxed">
          문항을 열면 우측에서 <strong>같은 분류에 속한 모든 문제</strong>를 한눈에 비교하고,
          <br />
          결이 다르면 <strong>인접 분류로 1클릭 이동</strong>하거나 <strong>새 분류를 추가</strong>할 수 있습니다.
        </p>
      </section>
    );
  }

  const curatedInfo = extractCuratedMeta(question.raw_source_tags);
  const holdInfo = extractHoldMeta(question.raw_source_tags);
  const effectiveHeld = isHeld || holdInfo.held;
  const questionOriginBook = String(
    question.book_name || question.source_book_name || ""
  ).trim();
  const img1 = getCleanUrl(question.image_url);
  const img2 = getCleanUrl(question.image_2_url);
  const ansImg1 = getCleanUrl(question.answer_image_url);

  const parsedOptions: any[] = (() => {
    const raw = question.options;
    if (!raw) return [];
    if (Array.isArray(raw)) return raw;
    if (typeof raw === "string" && raw.trim().startsWith("[")) {
      try {
        const p = JSON.parse(raw);
        return Array.isArray(p) ? p : [];
      } catch {
        return [];
      }
    }
    return [];
  })();

  const effectiveBookForEditor =
    selectedBook && selectedBook !== HOLD_QUEUE_BOOK_KEY
      ? selectedBook
      : questionOriginBook;
  const editorHref = `/taxonomy-editor?book=${encodeURIComponent(
    effectiveBookForEditor
  )}&qid=${encodeURIComponent(String(question.question_id || ""))}`;

  return (
    <section className="w-[36%] min-w-[360px] max-w-[560px] shrink-0 bg-slate-50/60 border-r border-slate-200 flex flex-col h-full overflow-hidden">
      {/* 1. 상단 듀얼 분류 스위치 바 (클릭 시 우측 워크벤치 탭 즉시 전환 + 재분류 후보 보류 도구) */}
      <div className="p-3 bg-white border-b border-slate-200 space-y-2 shrink-0">
        <div className="flex flex-wrap items-center justify-between gap-1.5">
          <span className="text-[11px] font-extrabold text-slate-500">
            2. 기준 문항 & 분류 축 전환 <span className="text-slate-400">(1 / 2)</span>
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            {canEdit && (
              <button
                type="button"
                disabled={isMutating}
                onClick={() => onToggleHoldCurrent(!effectiveHeld, false)}
                className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-lg border text-[11px] font-extrabold transition-colors cursor-pointer disabled:opacity-50 ${
                  effectiveHeld
                    ? "bg-amber-500 hover:bg-amber-600 text-white border-amber-600 shadow-2xs"
                    : "bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300"
                }`}
                title={
                  effectiveHeld
                    ? "재분류 후보(보류함)에서 보류 해제합니다"
                    : "분류 판단이 애매할 때 현재 문항을 재분류 후보(보류함)로 보류해 둡니다 (단축키 H: 보류 후 다음)"
                }
              >
                <span>📌</span>
                <span>{effectiveHeld ? "재분류 보류중 (해제)" : "재분류 후보 보류"}</span>
              </button>
            )}
            <Link
              href={editorHref}
              target="_blank"
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-bold transition-colors"
              title="오탈자·LaTeX·이미지 자르기가 필요할 때 새 탭에서 문제 교정 에디터로 엽니다"
            >
              <span>✏️</span>
              <span>콘텐츠 교정기 ↗</span>
            </Link>
          </div>
        </div>

        <div className="grid grid-cols-2 gap-2">
          {/* 탭 1: 교과 분류 카드 */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => onChangeAxis("curriculum")}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") onChangeAxis("curriculum");
            }}
            className={`p-2.5 rounded-xl border-2 text-left transition-all cursor-pointer flex flex-col justify-between gap-1 ${
              activeAxis === "curriculum"
                ? "border-indigo-600 bg-indigo-50/70 shadow-xs"
                : "border-slate-200 bg-white hover:border-indigo-300"
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span
                className={`text-[11px] font-black flex items-center gap-1 ${
                  activeAxis === "curriculum" ? "text-indigo-800" : "text-slate-600"
                }`}
              >
                <span className="px-1.5 py-0.2 rounded bg-indigo-600 text-white text-[10px]">
                  1
                </span>
                <span>📚 교과 분류</span>
              </span>
              {currMeta.status !== "EXACT_LEAF" && (
                <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-800 text-[10px] font-extrabold">
                  {currMeta.status === "CATEGORY_ONLY" ? "D8 필요" : "점검 필요"}
                </span>
              )}
            </div>
            <div className="text-xs font-extrabold text-slate-900 line-clamp-2 leading-snug">
              {currMeta.leafTitle}
            </div>
            <div className="flex items-center justify-between gap-1 pt-0.5">
              <span className="text-[10px] font-mono font-bold text-slate-500 truncate">
                {currMeta.effectiveLeafCode || "코드 없음"}
              </span>
              {canEdit && currMeta.effectiveLeafCode && currMeta.status !== "UNKNOWN" && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenRenameCurrent("curriculum");
                  }}
                  className="text-[10px] font-bold text-indigo-600 hover:underline shrink-0 cursor-pointer"
                >
                  이름수정
                </button>
              )}
            </div>
          </div>

          {/* 탭 2: 사고력 분류 카드 */}
          <div
            role="button"
            tabIndex={0}
            onClick={() => onChangeAxis("thinking")}
            onKeyDown={(e) => {
              if (e.key === "Enter" || e.key === " ") onChangeAxis("thinking");
            }}
            className={`p-2.5 rounded-xl border-2 text-left transition-all cursor-pointer flex flex-col justify-between gap-1 ${
              activeAxis === "thinking"
                ? "border-amber-500 bg-amber-50/70 shadow-xs"
                : "border-slate-200 bg-white hover:border-amber-300"
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span
                className={`text-[11px] font-black flex items-center gap-1 ${
                  activeAxis === "thinking" ? "text-amber-900" : "text-slate-600"
                }`}
              >
                <span className="px-1.5 py-0.2 rounded bg-amber-500 text-white text-[10px]">
                  2
                </span>
                <span>🧠 사고력 분류</span>
              </span>
              {thkMeta.hasThinking && (
                <span className="px-1.5 py-0.2 rounded bg-amber-100 text-amber-800 text-[10px] font-extrabold">
                  THK
                </span>
              )}
            </div>
            <div
              className={`text-xs font-extrabold line-clamp-2 leading-snug ${
                thkMeta.hasThinking ? "text-slate-900" : "text-slate-400"
              }`}
            >
              {thkMeta.hasThinking ? thkMeta.leafTitle : "지정 안 됨 (교과 전용)"}
            </div>
            <div className="flex items-center justify-between gap-1 pt-0.5">
              <span className="text-[10px] font-mono font-bold text-slate-500 truncate">
                {thkMeta.code || "—"}
              </span>
              {canEdit && thkMeta.hasThinking && thkMeta.node && (
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenRenameCurrent("thinking");
                  }}
                  className="text-[10px] font-bold text-amber-700 hover:underline shrink-0 cursor-pointer"
                >
                  이름수정
                </button>
              )}
            </div>
          </div>
        </div>

        {/* 활성 축의 전체 경로(Breadcrumb) 표시 */}
        <div
          className={`px-3 py-1.5 rounded-lg text-[11px] font-bold leading-snug border ${
            activeAxis === "curriculum"
              ? "bg-indigo-50/50 border-indigo-100 text-indigo-900"
              : "bg-amber-50/50 border-amber-100 text-amber-900"
          }`}
        >
          {activeAxis === "curriculum" ? currMeta.breadcrumb : thkMeta.breadcrumb}
        </div>

        {/* 보류 상태 안내 배너 */}
        {effectiveHeld && (
          <div className="px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-300 text-amber-900 text-[11px] font-extrabold flex items-center justify-between gap-2">
            <span>
              📌 재분류 후보로 보류된 문항입니다 (새 분류로 이동하거나 확정 시 보류 자동 해제)
            </span>
          </div>
        )}
      </div>

      {/* 2. 기준 문항 본문 & 이미지 & 정답/핵심개념 */}
      <div className="flex-1 overflow-y-auto p-3.5 space-y-3 custom-scroll">
        <div className="bg-white rounded-2xl border border-slate-200 p-4 shadow-2xs space-y-3">
          {/* 문항 메타 헤더 */}
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
            <div className="flex flex-wrap items-center gap-1.5">
              {isHoldQueueMode && questionOriginBook && (
                <span
                  className="px-2 py-0.5 rounded-md bg-indigo-50 text-indigo-800 border border-indigo-200 text-[11px] font-extrabold truncate max-w-[200px]"
                  title={questionOriginBook}
                >
                  {questionOriginBook}
                </span>
              )}
              <span className="px-2.5 py-1 rounded-lg bg-slate-900 text-white text-xs font-black">
                {formatLocatorLabel(question)}
              </span>
              <span className="text-[11px] font-bold text-slate-400">
                ({questionIndex + 1} / {totalQuestions})
              </span>
              <span
                className={`px-2 py-0.5 rounded-md border text-[11px] font-extrabold ${difficultyBadgeClass(
                  question.difficulty
                )}`}
              >
                난이도: {question.difficulty || "미지정"}
                {question.solving_probability
                  ? ` (${question.solving_probability}%)`
                  : ""}
              </span>
            </div>

            <button
              type="button"
              disabled={!canEdit || isMutating}
              onClick={() => onToggleCuratedOnly(!curatedInfo.curated)}
              className={`px-2.5 py-1 rounded-lg text-[11px] font-extrabold border transition-all cursor-pointer disabled:opacity-50 ${
                curatedInfo.curated
                  ? "bg-emerald-50 border-emerald-300 text-emerald-800 hover:bg-emerald-100"
                  : "bg-slate-50 border-slate-200 text-slate-500 hover:bg-slate-100"
              }`}
              title={
                curatedInfo.curated
                  ? `확정자: ${curatedInfo.by || "교직원"} (클릭 시 확정 해제)`
                  : "클릭하여 현재 분류 확정 표시"
              }
            >
              {curatedInfo.curated ? "✓ 분류 확정됨" : "○ 미확정"}
            </button>
          </div>

          {/* 상단 발문 */}
          {question.question && (
            <WorkbenchMathBlock
              text={question.question}
              className="text-sm font-medium text-slate-800 leading-relaxed whitespace-pre-wrap"
            />
          )}

          {/* 문항 이미지 1 */}
          {img1 && (
            <div className="bg-slate-50/70 rounded-xl border border-slate-100 p-2.5 flex justify-center">
              <img
                src={img1}
                alt="문항 이미지 1"
                onClick={() => onZoomImage(img1)}
                style={{ width: getBoxWidthPct(question.image_box) }}
                className="max-h-[340px] object-contain rounded-lg cursor-zoom-in hover:opacity-95 transition-opacity"
              />
            </div>
          )}

          {/* 하단 발문 (question_2) */}
          {question.question_2 && (
            <WorkbenchMathBlock
              text={question.question_2}
              className="text-sm font-medium text-slate-800 leading-relaxed whitespace-pre-wrap"
            />
          )}

          {/* 문항 이미지 2 */}
          {img2 && (
            <div className="bg-slate-50/70 rounded-xl border border-slate-100 p-2.5 flex justify-center">
              <img
                src={img2}
                alt="문항 이미지 2"
                onClick={() => onZoomImage(img2)}
                style={{ width: getBoxWidthPct(question.image_2_box) }}
                className="max-h-[300px] object-contain rounded-lg cursor-zoom-in hover:opacity-95 transition-opacity"
              />
            </div>
          )}

          {/* 객관식 보기 */}
          {parsedOptions.length > 0 && (
            <div className="grid grid-cols-1 gap-1.5 pt-1">
              {parsedOptions.map((opt, idx) => (
                <div
                  key={idx}
                  className="px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200/70 text-xs font-medium text-slate-700 flex items-start gap-2"
                >
                  <span className="font-extrabold text-slate-500 shrink-0">
                    {idx + 1}.
                  </span>
                  <WorkbenchMathBlock
                    text={typeof opt === "string" ? opt : JSON.stringify(opt)}
                    className="flex-1"
                  />
                </div>
              ))}
            </div>
          )}
        </div>

        {/* 정답 및 풀이 개념 (분류 판단 보조용) */}
        <div className="bg-white rounded-2xl border border-slate-200 p-3.5 shadow-2xs space-y-2">
          <button
            type="button"
            onClick={() => setShowSolutionDetail((s) => !s)}
            className="w-full flex items-center justify-between text-xs font-extrabold text-slate-700 cursor-pointer"
          >
            <span>💡 정답 및 핵심 풀이 개념 확인</span>
            <span className="text-slate-400">{showSolutionDetail ? "접기 ▲" : "펼치기 ▼"}</span>
          </button>

          {showSolutionDetail && (
            <div className="pt-2 border-t border-slate-100 space-y-2 text-xs">
              <div className="flex items-start gap-2">
                <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-800 font-extrabold shrink-0">
                  정답
                </span>
                <div className="flex-1 font-bold text-slate-900">
                  <WorkbenchMathBlock
                    text={question.answer}
                    placeholder="(등록된 텍스트 정답 없음)"
                  />
                  {ansImg1 && (
                    <img
                      src={ansImg1}
                      alt="정답 이미지"
                      onClick={() => onZoomImage(ansImg1)}
                      className="mt-1.5 max-h-36 object-contain rounded border border-slate-200 cursor-zoom-in"
                    />
                  )}
                </div>
              </div>

              {(question.step_1_concept || question.step_2_approach || question.explanation) && (
                <div className="p-2.5 rounded-xl bg-slate-50 border border-slate-200/70 space-y-1.5 text-slate-700">
                  {question.step_1_concept && (
                    <div>
                      <span className="font-extrabold text-indigo-700 mr-1.5">
                        [핵심 개념]
                      </span>
                      <WorkbenchMathBlock
                        text={question.step_1_concept}
                        className="inline"
                      />
                    </div>
                  )}
                  {question.step_2_approach && (
                    <div>
                      <span className="font-extrabold text-slate-600 mr-1.5">
                        [접근 전략]
                      </span>
                      <WorkbenchMathBlock
                        text={question.step_2_approach}
                        className="inline"
                      />
                    </div>
                  )}
                  {!question.step_1_concept && question.explanation && (
                    <WorkbenchMathBlock
                      text={question.explanation}
                      className="text-xs leading-relaxed"
                    />
                  )}
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* 3. 하단 빠른 검수 & 이동 컨트롤 바 */}
      <div className="p-3 bg-white border-t border-slate-200 space-y-2 shrink-0">
        <div className="flex items-center justify-between gap-2">
          <label className="flex items-center gap-1.5 text-[11px] font-bold text-slate-600 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={autoAdvanceOnMove}
              onChange={(e) => onToggleAutoAdvance(e.target.checked)}
              className="rounded border-slate-300 text-indigo-600"
            />
            <span>인접 분류로 이동 직후 다음 문항 자동 넘김</span>
          </label>

          {lastUndo && (
            <button
              type="button"
              disabled={!canEdit || isMutating}
              onClick={onUndo}
              title={`직전 작업 원복: ${lastUndo.label} (Ctrl+Z)`}
              className="px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 text-[11px] font-extrabold transition-colors cursor-pointer disabled:opacity-50"
            >
              ↩ 실행 취소 (Ctrl+Z)
            </button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            disabled={questionIndex <= 0}
            onClick={onPrevQuestion}
            className="px-2.5 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 text-xs font-extrabold text-slate-700 cursor-pointer shrink-0"
            title="이전 문항 (↑ 또는 K)"
          >
            ◀ 이전
          </button>

          {canEdit && (
            <button
              type="button"
              disabled={isMutating}
              onClick={() =>
                effectiveHeld
                  ? onToggleHoldCurrent(false, false)
                  : onToggleHoldCurrent(true, true)
              }
              className={`py-2 px-2.5 rounded-xl border text-xs font-black transition-colors cursor-pointer flex items-center justify-center gap-1 shrink-0 disabled:opacity-50 ${
                effectiveHeld
                  ? "bg-amber-500 hover:bg-amber-600 text-white border-amber-600"
                  : "bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300"
              }`}
              title={
                effectiveHeld
                  ? "보류 상태를 해제합니다"
                  : "판단이 애매한 현재 문항을 재분류 후보로 보류하고 다음 문항으로 넘어갑니다 (단축키 H)"
              }
            >
              <span>{effectiveHeld ? "📌 보류 해제" : "📌 보류 후 다음"}</span>
              {!effectiveHeld && (
                <span className="px-1 py-0.2 rounded bg-amber-200/70 text-amber-950 text-[10px] font-bold">
                  H
                </span>
              )}
            </button>
          )}

          <button
            type="button"
            disabled={!canEdit || isMutating}
            onClick={onConfirmAndNext}
            className="flex-1 py-2 px-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white text-xs font-black shadow-xs transition-colors cursor-pointer flex items-center justify-center gap-1.5 min-w-0"
            title="현재 분류가 맞음을 확정하고 다음 문항으로 이동합니다 (Space)"
          >
            <span className="truncate">✓ 확정 후 다음</span>
            <span className="px-1.5 py-0.2 rounded bg-white/20 text-[10px] font-bold shrink-0">
              Space
            </span>
          </button>

          <button
            type="button"
            disabled={questionIndex < 0 || questionIndex >= totalQuestions - 1}
            onClick={onNextQuestion}
            className="px-2.5 py-2 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 disabled:opacity-40 text-xs font-extrabold text-slate-700 cursor-pointer shrink-0"
            title="다음 문항 (↓ 또는 J)"
          >
            다음 ▶
          </button>
        </div>
      </div>
    </section>
  );
}
