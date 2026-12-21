"use client";

import React from "react";
import { getCleanUrl } from "@/utils/examRenderUtils";
import {
  type PreviewProblem,
  type ProbFormState,
  type MovingImgState,
} from "../_lib/typesAndThemes";

export interface ImageTransferBarProps {
  anchorProb: PreviewProblem;
  forModal?: boolean;
  movingImgState: MovingImgState | null;
  setMovingImgState: React.Dispatch<React.SetStateAction<MovingImgState | null>>;
  editingProb: PreviewProblem | null;
  probForm: ProbFormState;
  problems: PreviewProblem[];
  actionBusy: boolean;
  executeImageTransferBetweenProblems: () => Promise<void>;
}

export function ImageTransferBar({
  anchorProb,
  forModal = false,
  movingImgState,
  setMovingImgState,
  editingProb,
  probForm,
  problems,
  actionBusy,
  executeImageTransferBetweenProblems,
}: ImageTransferBarProps) {
    if (!movingImgState || movingImgState.sourceQid !== anchorProb.question_id) return null;
    if (Boolean(movingImgState.inModal) !== forModal) return null;

    const liveSrcImg1 =
      forModal && editingProb && editingProb.question_id === anchorProb.question_id
        ? probForm.image_url.trim() || null
        : anchorProb.image_url;
    const liveSrcImg2 =
      forModal && editingProb && editingProb.question_id === anchorProb.question_id
        ? probForm.image_2_url.trim() || null
        : anchorProb.image_2_url;
    const previewSrcUrl = movingImgState.sourceSlot === "img1" ? liveSrcImg1 : liveSrcImg2;

    const allTargets = problems.filter((pr) => pr.question_id !== anchorProb.question_id);
    const availablePages = Array.from(new Set(allTargets.map((pr) => pr.page_number))).sort((a, b) => a - b);
    const effectiveTargetPage = availablePages.includes(movingImgState.targetPage)
      ? movingImgState.targetPage
      : availablePages[0] ?? anchorProb.page_number;
    const targetsOnSelectedPage = allTargets.filter((pr) => pr.page_number === effectiveTargetPage);

    return (
      <div className="rounded-xl bg-sky-50/95 border-2 border-sky-300 p-3 space-y-2.5 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-black text-sky-900">
            📋 이 그림을 다른 쪽 · 다른 문항 번호에 붙이기(복제) / 이동 / 맞교환
          </span>
          <button
            type="button"
            onClick={() => setMovingImgState(null)}
            className="text-xs font-bold text-slate-500 hover:text-slate-700"
          >
            닫기 ✕
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {previewSrcUrl && (
            <div className="shrink-0 w-12 h-12 rounded-lg bg-white border border-sky-200 p-1 flex items-center justify-center">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                src={getCleanUrl(previewSrcUrl)}
                alt="선택된 그림"
                className="max-w-full max-h-full object-contain"
              />
            </div>
          )}

          {liveSrcImg1 && liveSrcImg2 && (
            <div className="flex items-center gap-1">
              <span className="text-xs font-extrabold text-slate-600">원본 그림:</span>
              <select
                value={movingImgState.sourceSlot}
                onChange={(e) =>
                  setMovingImgState((prev) =>
                    prev ? { ...prev, sourceSlot: e.target.value as "img1" | "img2" } : null
                  )
                }
                className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs font-bold text-slate-800"
              >
                <option value="img1">상단 메인 그림 (1번)</option>
                <option value="img2">하단 보조 그림 (2번)</option>
              </select>
            </div>
          )}

          <div className="flex items-center gap-1">
            <span className="text-xs font-extrabold text-slate-600">대상 쪽:</span>
            <select
              value={effectiveTargetPage}
              onChange={(e) => {
                const nextPg = Number(e.target.value) || anchorProb.page_number;
                const cands = allTargets.filter((pr) => pr.page_number === nextPg);
                const sameQCand = cands.find((pr) => pr.question_number === anchorProb.question_number);
                const bestCand = sameQCand || cands[0];
                const nextIsCross = nextPg !== anchorProb.page_number;
                setMovingImgState((prev) =>
                  prev
                    ? {
                        ...prev,
                        targetPage: nextPg,
                        targetQid: bestCand ? bestCand.question_id : prev.targetQid,
                        mode: nextIsCross && prev.mode === "move" ? "copy" : prev.mode,
                      }
                    : null
                );
              }}
              className="rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs font-bold text-slate-800"
            >
              {availablePages.map((pg) => {
                const hasSameQ = allTargets.some(
                  (pr) => pr.page_number === pg && pr.question_number === anchorProb.question_number
                );
                const tag =
                  pg === anchorProb.page_number
                    ? " (현재 쪽)"
                    : pg === anchorProb.page_number + 1
                      ? " (다음 쪽)"
                      : pg === anchorProb.page_number - 1
                        ? " (이전 쪽)"
                        : "";
                return (
                  <option key={pg} value={pg}>
                    p.{pg}
                    {tag}
                    {pg !== anchorProb.page_number && hasSameQ ? " ★연결문항" : ""}
                  </option>
                );
              })}
            </select>
          </div>

          <div className="flex items-center gap-1">
            <span className="text-xs font-extrabold text-slate-600">대상 번호:</span>
            <select
              value={movingImgState.targetQid}
              onChange={(e) =>
                setMovingImgState((prev) => (prev ? { ...prev, targetQid: e.target.value } : null))
              }
              className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-bold text-slate-800"
            >
              {targetsOnSelectedPage.map((pr) => {
                const slotStatus =
                  pr.image_url && pr.image_2_url
                    ? "1·2번 그림 있음"
                    : pr.image_url
                      ? "1번(메인) 있음 · 2번 비어있음"
                      : pr.image_2_url
                        ? "1번(메인) 비어있음 · 2번 있음"
                        : "그림 없음";
                return (
                  <option key={pr.question_id} value={pr.question_id}>
                    p.{pr.page_number} · {pr.question_number}
                    {pr.sub_num ? `(${pr.sub_num})` : ""}번 ({slotStatus})
                  </option>
                );
              })}
            </select>
          </div>

          <select
            value={movingImgState.mode}
            onChange={(e) => {
              const nextMode = e.target.value as "move" | "swap" | "copy";
              setMovingImgState((prev) =>
                prev
                  ? {
                      ...prev,
                      mode: nextMode,
                      targetSlot:
                        nextMode === "copy" && prev.targetSlot === "auto" ? "img1" : prev.targetSlot,
                    }
                  : null
              );
            }}
            className="rounded-lg border border-slate-300 bg-white px-2.5 py-1 text-xs font-bold text-slate-800"
          >
            <option value="copy">📋 복제해서 붙이기 (현재 번호에도 그대로 유지)</option>
            <option value="move">📤 이동하기 (현재 번호에서 빼고 옮김)</option>
            <option value="swap">🔁 맞교환 (두 번호의 그림을 서로 바꿈)</option>
          </select>

          {movingImgState.mode !== "swap" && (
            <div className="flex items-center gap-1">
              <span className="text-xs font-extrabold text-slate-600">붙일 위치:</span>
              <select
                value={movingImgState.targetSlot}
                onChange={(e) =>
                  setMovingImgState((prev) =>
                    prev
                      ? {
                          ...prev,
                          targetSlot: e.target.value as "img1" | "shared_main" | "img2" | "auto",
                        }
                      : null
                  )
                }
                className="rounded-lg border border-indigo-300 bg-white px-2.5 py-1 text-xs font-bold text-indigo-900"
              >
                <option value="img1">⬆️ 메인 이미지로 붙이기 (상단 1번 — 기존 그림은 아래로 유지)</option>
                <option value="shared_main">📌 공통발문 대표 이미지로 붙이기 (소문항 박스 위)</option>
                <option value="img2">⬇️ 보조 이미지로 붙이기 (하단 2번)</option>
                <option value="auto">✨ 빈 슬롯 자동 선택</option>
              </select>
            </div>
          )}

          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void executeImageTransferBetweenProblems()}
            className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-black shadow-2xs disabled:opacity-50"
          >
            {actionBusy
              ? "적용 중..."
              : movingImgState.mode === "copy"
                ? "✅ 그림 붙이기 실행"
                : movingImgState.mode === "swap"
                  ? "✅ 맞교환 실행"
                  : "✅ 그림 이동 실행"}
          </button>
        </div>
      </div>
    );
}
