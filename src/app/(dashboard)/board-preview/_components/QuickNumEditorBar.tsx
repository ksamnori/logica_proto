"use client";

import React from "react";
import {
  type PreviewProblem,
  type QuickNumEditState,
  hasHideBadgeTag,
  hasHideSubNumTag,
  resolveEffectiveCheckboxBadge,
} from "../_lib/typesAndThemes";
import { sortClientPreviewProblems } from "../_lib/boardSlideBuilder";

export interface QuickNumEditorBarProps {
  anchorProb: PreviewProblem;
  scope?: "header" | "sub";
  quickNumEditState: QuickNumEditState | null;
  setQuickNumEditState: React.Dispatch<React.SetStateAction<QuickNumEditState | null>>;
  problems: PreviewProblem[];
  actionBusy: boolean;
  handleSaveQuickNumEdit: (anchorProb: PreviewProblem) => Promise<void>;
  handleQuickBundleOnPage: (pageNum: number, targetMainQNum: string) => Promise<void>;
  handleQuickUnbundleToSequential: (pageNum: number, memberQids: string[]) => Promise<void>;
  handleToggleHideQuestionNumber: (anchorProb: PreviewProblem, target: "badge" | "sub") => Promise<void>;
  handleToggleCheckboxBadge: (anchorProb: PreviewProblem, wholePage?: boolean) => Promise<void>;
}

export function QuickNumEditorBar({
  anchorProb,
  scope = "header",
  quickNumEditState,
  setQuickNumEditState,
  problems,
  actionBusy,
  handleSaveQuickNumEdit,
  handleQuickBundleOnPage,
  handleQuickUnbundleToSequential,
  handleToggleHideQuestionNumber,
  handleToggleCheckboxBadge,
}: QuickNumEditorBarProps) {
    if (
      !quickNumEditState ||
      quickNumEditState.targetQid !== anchorProb.question_id ||
      quickNumEditState.scope !== scope
    ) {
      return null;
    }

    const isGroupHeaderEdit = scope === "header" && quickNumEditState.groupQids.length >= 2;
    const pageProbs = sortClientPreviewProblems(
      problems.filter((p) => p.page_number === anchorProb.page_number)
    );
    const typedMain = String(quickNumEditState.question_number || "").trim() || "Q";
    const selectedBundleCount = pageProbs.filter((p) =>
      quickNumEditState.bundleQids.includes(p.question_id)
    ).length;
    const origSub = Number(anchorProb.sub_num) || 0;
    const parsedNextSub = quickNumEditState.sub_num.trim()
      ? parseInt(quickNumEditState.sub_num.trim(), 10) || 0
      : 0;
    const hasOrigSubInText =
      origSub > 0 && new RegExp(`(^|\\n|\\s)\\(\\s*${origSub}\\s*\\)`).test(anchorProb.question || "");

    const mainPresets = ["Q", "1", "2", "3", "4", "확인1", "확인2", "도전1", "도전2"];
    const subPresets: Array<{ label: string; val: string }> = [
      { label: "없음", val: "" },
      { label: "(1)", val: "1" },
      { label: "(2)", val: "2" },
      { label: "(3)", val: "3" },
      { label: "(4)", val: "4" },
      { label: "(5)", val: "5" },
    ];

    return (
      <div className="rounded-xl bg-amber-50/95 border-2 border-amber-300 p-3 space-y-2.5 shadow-xs text-slate-800">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-black text-amber-950">
            🏷️ {isGroupHeaderEdit ? `이 묶음(${quickNumEditState.groupQids.length}개 소문항)의 쪽·메인 번호 수정` : "쪽 · 메인 문항 번호 · 서브 번호 빠른 수정"}
          </span>
          <button
            type="button"
            onClick={() => setQuickNumEditState(null)}
            className="text-xs font-bold text-slate-500 hover:text-slate-800"
          >
            닫기 ✕
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex items-center gap-1 rounded-lg bg-white border border-amber-300 px-2 py-1">
            <span className="text-xs font-black text-slate-500">p.</span>
            <input
              type="text"
              inputMode="numeric"
              value={quickNumEditState.page_number}
              onChange={(e) =>
                setQuickNumEditState((prev) =>
                  prev ? { ...prev, page_number: e.target.value.replace(/[^\d]/g, "").slice(0, 4) } : null
                )
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSaveQuickNumEdit(anchorProb);
                }
              }}
              className="w-11 rounded border border-slate-300 px-1.5 py-0.5 text-xs font-black text-center text-slate-900 focus:border-amber-500 focus:outline-none"
            />
          </div>

          <div className="inline-flex items-center gap-1 rounded-lg bg-white border border-amber-300 px-2 py-1 flex-wrap">
            <span className="text-xs font-extrabold text-slate-600">메인 번호</span>
            <input
              type="text"
              value={quickNumEditState.question_number}
              onChange={(e) =>
                setQuickNumEditState((prev) =>
                  prev ? { ...prev, question_number: e.target.value.slice(0, 20) } : null
                )
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  void handleSaveQuickNumEdit(anchorProb);
                }
              }}
              placeholder="예: Q, 1"
              className="w-16 rounded border border-slate-300 px-2 py-0.5 text-xs font-black text-center text-slate-900 focus:border-amber-500 focus:outline-none"
            />
            <div className="inline-flex items-center gap-1 flex-wrap">
              {mainPresets.map((preset) => (
                <button
                  key={preset}
                  type="button"
                  onClick={() =>
                    setQuickNumEditState((prev) => (prev ? { ...prev, question_number: preset } : null))
                  }
                  className={`px-1.5 py-0.5 rounded text-[11px] font-black border transition ${
                    quickNumEditState.question_number.trim() === preset
                      ? "bg-amber-500 text-white border-amber-600"
                      : preset === "Q"
                        ? "bg-violet-50 hover:bg-violet-100 text-violet-800 border-violet-300"
                        : "bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200"
                  }`}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>

          {!isGroupHeaderEdit && (
            <div className="inline-flex items-center gap-1 rounded-lg bg-white border border-amber-300 px-2 py-1 flex-wrap">
              <span className="text-xs font-extrabold text-slate-600">서브</span>
              <input
                type="text"
                inputMode="numeric"
                value={quickNumEditState.sub_num}
                onChange={(e) => {
                  const digits = e.target.value.replace(/[^\d]/g, "").slice(0, 2);
                  setQuickNumEditState((prev) =>
                    prev ? { ...prev, sub_num: digits === "0" ? "" : digits } : null
                  );
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleSaveQuickNumEdit(anchorProb);
                  }
                }}
                placeholder="없음"
                className="w-11 rounded border border-slate-300 px-1 py-0.5 text-xs font-black text-center text-sky-800 focus:border-amber-500 focus:outline-none"
              />
              <div className="inline-flex items-center gap-1">
                {subPresets.map((sp) => (
                  <button
                    key={sp.label}
                    type="button"
                    onClick={() =>
                      setQuickNumEditState((prev) => (prev ? { ...prev, sub_num: sp.val } : null))
                    }
                    className={`px-1.5 py-0.5 rounded text-[11px] font-black border transition ${
                      quickNumEditState.sub_num === sp.val
                        ? "bg-sky-600 text-white border-sky-700"
                        : "bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200"
                    }`}
                  >
                    {sp.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <button
            type="button"
            disabled={actionBusy}
            onClick={() => void handleSaveQuickNumEdit(anchorProb)}
            className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-black shadow-xs transition disabled:opacity-50"
          >
            {actionBusy ? "저장 중..." : isGroupHeaderEdit ? "묶음 번호 저장" : "번호 저장"}
          </button>

          {scope === "header" ? (() => {
            const groupSameQ = pageProbs.filter(
              (p) => String(p.question_number || "").trim() === String(anchorProb.question_number || "").trim()
            );
            const effGroup = groupSameQ.length > 0 ? groupSameQ : [anchorProb];
            const badgeHidden = effGroup.some((p) => hasHideBadgeTag(p.question));
            const badgeCheckbox = effGroup.some((p) =>
              resolveEffectiveCheckboxBadge(p.question, p.corner_name || p.sub_unit, p.question_number)
            );
            const allPageCheckbox =
              pageProbs.length >= 2 &&
              pageProbs.every((p) =>
                resolveEffectiveCheckboxBadge(p.question, p.corner_name || p.sub_unit, p.question_number)
              );
            return (
              <>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleToggleCheckboxBadge(anchorProb, false)}
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-extrabold transition disabled:opacity-50 ${
                    badgeCheckbox
                      ? "bg-teal-600 hover:bg-teal-700 text-white border-teal-700 shadow-2xs"
                      : "bg-white hover:bg-teal-50 text-teal-800 border-teal-300"
                  }`}
                  title="내부 문항 번호는 유지한 채 칠판 화면의 번호 배지를 개념 확인 체크박스 모양으로 치환하거나 원래 번호로 되돌립니다."
                >
                  {badgeCheckbox ? "🔢 일반 번호 배지로 복원" : "☑️ 체크박스 배지로 치환"}
                </button>
                {pageProbs.length >= 2 && (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleToggleCheckboxBadge(anchorProb, true)}
                    className={`px-2.5 py-1.5 rounded-lg border text-xs font-extrabold transition disabled:opacity-50 ${
                      allPageCheckbox
                        ? "bg-teal-700 hover:bg-teal-800 text-white border-teal-800 shadow-2xs"
                        : "bg-teal-50 hover:bg-teal-100 text-teal-900 border-teal-300"
                    }`}
                    title={`이 페이지(p.${anchorProb.page_number})의 모든 문항 번호 배지를 한 번에 체크박스 모양으로 치환하거나 복원합니다.`}
                  >
                    {allPageCheckbox ? "🔢 이 쪽 전체 번호로 복원" : "☑️ 이 쪽 전체 체크박스 치환"}
                  </button>
                )}
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleToggleHideQuestionNumber(anchorProb, "badge")}
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-extrabold transition disabled:opacity-50 ${
                    badgeHidden
                      ? "bg-rose-600 hover:bg-rose-700 text-white border-rose-700 shadow-2xs"
                      : "bg-white hover:bg-slate-100 text-slate-700 border-slate-300"
                  }`}
                  title="내부 문항 번호(정렬·Q+ 매칭용)는 유지한 채 전자칠판 화면에서만 번호 배지를 숨기거나 다시 표시합니다."
                >
                  {badgeHidden ? "👁️ 숨긴 번호 다시 표시" : "🙈 칠판에서 번호 숨기기"}
                </button>
              </>
            );
          })() : (() => {
            const subHidden = hasHideSubNumTag(anchorProb.question) || hasHideSubNumTag(anchorProb.question_2);
            return (
              <button
                type="button"
                disabled={actionBusy}
                onClick={() => void handleToggleHideQuestionNumber(anchorProb, "sub")}
                className={`px-2.5 py-1.5 rounded-lg border text-xs font-extrabold transition disabled:opacity-50 ${
                  subHidden
                    ? "bg-rose-600 hover:bg-rose-700 text-white border-rose-700 shadow-2xs"
                    : "bg-white hover:bg-slate-100 text-slate-700 border-slate-300"
                }`}
                title="소문항의 (1), (2) 번호 표기를 칠판 화면에서 숨기거나 다시 표시합니다."
              >
                {subHidden ? `👁️ (${origSub || 1}) 서브번호 다시 표시` : `🙈 (${origSub || 1}) 서브번호 숨기기`}
              </button>
            );
          })()}

          {isGroupHeaderEdit && (
            <button
              type="button"
              disabled={actionBusy}
              onClick={() =>
                void handleQuickUnbundleToSequential(
                  anchorProb.page_number,
                  quickNumEditState.groupQids
                )
              }
              className="px-2.5 py-1.5 rounded-lg bg-white hover:bg-rose-50 text-slate-700 hover:text-rose-700 border border-slate-300 text-xs font-extrabold transition disabled:opacity-50"
              title="현재 묶여 있는 소문항들을 각각 독립된 1, 2… 단일 문항으로 분리합니다."
            >
              ↗ 개별 1, 2…로 분리
            </button>
          )}
        </div>

        {!isGroupHeaderEdit && hasOrigSubInText && parsedNextSub > 0 && parsedNextSub !== origSub && (
          <label className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={quickNumEditState.syncMarkerInText}
              onChange={(e) =>
                setQuickNumEditState((prev) =>
                  prev ? { ...prev, syncMarkerInText: e.target.checked } : null
                )
              }
              className="rounded border-slate-300"
            />
            본문 텍스트 안의 ({origSub}) 표기도 ({parsedNextSub})으로 함께 변경
          </label>
        )}

        {scope === "header" && pageProbs.length >= 2 && (
          <div className="pt-2 border-t border-amber-200/90 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-[11px] font-black text-amber-900">
                🔗 이 페이지(p.{anchorProb.page_number})의 여러 문항을 한 번호 아래 서브 (1), (2)…로 한 번에 묶기
              </span>
              <div className="inline-flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setQuickNumEditState((prev) =>
                      prev ? { ...prev, bundleQids: pageProbs.map((p) => p.question_id) } : null
                    )
                  }
                  className="text-[11px] font-bold text-amber-800 hover:underline"
                >
                  전체 선택
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {pageProbs.map((pr) => {
                const checked = quickNumEditState.bundleQids.includes(pr.question_id);
                const plainPreview = String(pr.question || "")
                  .replace(/\[(?:미니\s*그림|도형):[^\[\]]+\]/g, "△")
                  .replace(/\$[^$]*\$/g, "□")
                  .replace(/\s+/g, " ")
                  .trim()
                  .slice(0, 22);
                const badgeLbl = `${pr.question_number}${pr.sub_num ? `(${pr.sub_num})` : ""}`;
                return (
                  <label
                    key={pr.question_id}
                    className={`inline-flex items-center gap-1.5 px-2 py-1 rounded-lg border text-xs font-bold cursor-pointer transition ${
                      checked
                        ? "bg-white border-amber-500 text-slate-900 shadow-2xs"
                        : "bg-white/50 border-slate-200 text-slate-400"
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={(e) => {
                        const nextOn = e.target.checked;
                        setQuickNumEditState((prev) => {
                          if (!prev) return null;
                          const set = new Set(prev.bundleQids);
                          if (nextOn) set.add(pr.question_id);
                          else set.delete(pr.question_id);
                          return { ...prev, bundleQids: Array.from(set) };
                        });
                      }}
                      className="rounded border-slate-300"
                    />
                    <span className="px-1.5 py-0.5 rounded bg-slate-800 text-white text-[10px] font-black">
                      {badgeLbl}
                    </span>
                    <span className="truncate max-w-[150px]">{plainPreview || "(본문 없음)"}</span>
                  </label>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={actionBusy || selectedBundleCount < 2}
                onClick={() => void handleQuickBundleOnPage(anchorProb.page_number, "Q")}
                className="px-3 py-1.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-xs font-black shadow-xs transition disabled:opacity-40"
              >
                ⚡ 선택 {selectedBundleCount}문항 → Q 아래 서브 (1)~({Math.max(2, selectedBundleCount)})로 묶기
              </button>
              {typedMain.toUpperCase() !== "Q" && (
                <button
                  type="button"
                  disabled={actionBusy || selectedBundleCount < 2}
                  onClick={() => void handleQuickBundleOnPage(anchorProb.page_number, typedMain)}
                  className="px-3 py-1.5 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs font-black shadow-xs transition disabled:opacity-40"
                >
                  🔗 선택 {selectedBundleCount}문항 → {typedMain} 아래 서브 (1)~({Math.max(2, selectedBundleCount)})로 묶기
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    );
}
