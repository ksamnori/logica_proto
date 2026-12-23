"use client";

import React, { useRef } from "react";
import { getCleanUrl } from "@/utils/examRenderUtils";
import {
  type PreviewProblem,
  type PreviewNonProblem,
  type NpFormState,
  type EditUploadingSlot,
  NP_TYPE_LABEL,
} from "../_lib/typesAndThemes";
import { renderBoardMathHtml } from "../_lib/boardMathHtml";
import { SmartCropImg } from "./SmartCropImg";
import { PreviewMathHtml } from "./PreviewMathHtml";
import { PdfRetargetCropPanel } from "./PdfRetargetCropPanel";

export interface NonProblemEditModalProps {
  editingNp: PreviewNonProblem | null;
  setEditingNp: React.Dispatch<React.SetStateAction<PreviewNonProblem | null>>;
  npForm: NpFormState;
  setNpForm: React.Dispatch<React.SetStateAction<NpFormState>>;
  npPdfRetargetOpen: boolean;
  setNpPdfRetargetOpen: React.Dispatch<React.SetStateAction<boolean>>;
  editSaving: boolean;
  editUploadingSlot: EditUploadingSlot;
  sourceMeta: Record<string, any> | null;
  problems: PreviewProblem[];
  uploadBoardImageBlob: (fileOrBlob: Blob, slot: "img1" | "img2" | "np") => Promise<void>;
  handleModalPaste: (e: React.ClipboardEvent<HTMLDivElement>, defaultSlot: "img1" | "np") => void;
  saveNonProblemEdit: () => Promise<void>;
}

export function NonProblemEditModal({
  editingNp,
  setEditingNp,
  npForm,
  setNpForm,
  npPdfRetargetOpen,
  setNpPdfRetargetOpen,
  editSaving,
  editUploadingSlot,
  sourceMeta,
  problems,
  uploadBoardImageBlob,
  handleModalPaste,
  saveNonProblemEdit,
}: NonProblemEditModalProps) {
  const contentTextareaRef = useRef<HTMLTextAreaElement | null>(null);

  if (!editingNp) return null;

  const toggleNpImageAlign = () => {
    const el = contentTextareaRef.current;
    const val = npForm.content || "";
    const alignOpenRe = /\[(?:가운데|중앙|이미지\s*정렬|식\s*정렬):/;
    if (!el) {
      setNpForm((prev) => ({ ...prev, content: `${prev.content}${prev.content ? "\n" : ""}[가운데:식 입력]` }));
      return;
    }
    const isFocused = typeof document !== "undefined" && document.activeElement === el;
    const start = isFocused ? (el.selectionStart ?? val.length) : val.length;
    const end = isFocused ? (el.selectionEnd ?? val.length) : val.length;

    const spans: Array<{ openStart: number; bodyStart: number; closeIdx: number }> = [];
    let pos = 0;
    while (pos < val.length) {
      const m = alignOpenRe.exec(val.slice(pos));
      if (!m) break;
      const openStart = pos + m.index;
      const bodyStart = openStart + m[0].length;
      let depth = 1;
      let closeIdx = -1;
      for (let k = bodyStart; k < val.length; k++) {
        if (val[k] === "[") depth++;
        else if (val[k] === "]") {
          depth--;
          if (depth === 0) {
            closeIdx = k;
            break;
          }
        }
      }
      if (closeIdx < 0) break;
      spans.push({ openStart, bodyStart, closeIdx });
      pos = closeIdx + 1;
    }

    if (isFocused || start < end) {
      const hit = spans.find((sp) => start >= sp.openStart && end <= sp.closeIdx + 1);
      if (hit) {
        const inner = val.slice(hit.bodyStart, hit.closeIdx);
        const nextVal = `${val.slice(0, hit.openStart)}${inner}${val.slice(hit.closeIdx + 1)}`;
        setNpForm((prev) => ({ ...prev, content: nextVal }));
        setTimeout(() => {
          el.focus();
          el.setSelectionRange(hit.openStart, hit.openStart + inner.length);
        }, 10);
        return;
      }
    }

    if (start < end) {
      const core = val.slice(start, end).trim() || "식 입력";
      const nextVal = `${val.slice(0, start)}[가운데:${core}]${val.slice(end)}`;
      setNpForm((prev) => ({ ...prev, content: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(start + 5, start + 5 + core.length);
      }, 10);
      return;
    }

    const prevNl = val.lastIndexOf("\n", Math.max(0, start - 1));
    const lineStart = prevNl === -1 ? 0 : prevNl + 1;
    const nextNl = val.indexOf("\n", start);
    const lineEnd = nextNl === -1 ? val.length : nextNl;
    const curLine = val.slice(lineStart, lineEnd).trim() || "식 입력";
    const nextVal = `${val.slice(0, lineStart)}[가운데:${curLine}]${val.slice(lineEnd)}`;
    setNpForm((prev) => ({ ...prev, content: nextVal }));
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(lineStart + 5, lineStart + 5 + curLine.length);
    }, 10);
  };

  return (
    <>
        {/* 비문항(개념 노트 / 풀이 팁) 즉시 수정 모달 */}
        {editingNp && (
          <div
            onPaste={(e) => handleModalPaste(e, "np")}
            className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
          >
            <div
              className={`w-full ${
                npPdfRetargetOpen ? "max-w-4xl" : "max-w-2xl"
              } rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 flex flex-col overflow-hidden transition-all`}
            >
              <div className="px-5 py-3.5 bg-sky-900 text-white flex items-center justify-between">
                <span className="text-sm font-black">
                  📘 비문항({NP_TYPE_LABEL[npForm.block_type || editingNp.block_type] || npForm.block_type || editingNp.block_type}) 즉시 수정
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setNpPdfRetargetOpen(false);
                    setEditingNp(null);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-bold"
                >
                  ✕ 닫기
                </button>
              </div>
              <div className="p-5 space-y-3.5 max-h-[80vh] overflow-y-auto">
                <div className="rounded-xl border border-sky-200 bg-sky-50/70 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-black text-sky-900">📍 배치 쪽 번호</span>
                      <button
                        type="button"
                        onClick={() =>
                          setNpForm((prev) => ({
                            ...prev,
                            page_number: String(Math.max(1, (parseInt(prev.page_number, 10) || 1) - 1)),
                          }))
                        }
                        className="px-2 py-0.5 rounded-md bg-white hover:bg-sky-100 border border-sky-200 text-xs font-black text-sky-800"
                      >
                        ◀ -1쪽
                      </button>
                      <input
                        type="number"
                        min={1}
                        max={9999}
                        value={npForm.page_number}
                        onChange={(e) => setNpForm((prev) => ({ ...prev, page_number: e.target.value }))}
                        className="w-16 rounded-lg border border-sky-300 bg-white px-2 py-1 text-xs font-black text-center text-sky-950"
                      />
                      <button
                        type="button"
                        onClick={() =>
                          setNpForm((prev) => ({
                            ...prev,
                            page_number: String((parseInt(prev.page_number, 10) || 1) + 1),
                          }))
                        }
                        className="px-2 py-0.5 rounded-md bg-white hover:bg-sky-100 border border-sky-200 text-xs font-black text-sky-800"
                      >
                        +1쪽 ▶
                      </button>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <span className="text-xs font-extrabold text-slate-600">순서값</span>
                      <input
                        type="number"
                        value={npForm.sort_order}
                        onChange={(e) => setNpForm((prev) => ({ ...prev, sort_order: e.target.value }))}
                        className="w-16 rounded-lg border border-slate-300 bg-white px-2 py-1 text-xs font-bold text-center"
                      />
                    </div>
                  </div>
                  {(() => {
                    const targetPg = parseInt(npForm.page_number, 10) || editingNp.page_number;
                    const pgProbs = problems
                      .filter((p) => p.page_number === targetPg)
                      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
                    const qGroups: Array<{ qnum: string; maxSort: number }> = [];
                    for (const pr of pgProbs) {
                      const last = qGroups[qGroups.length - 1];
                      if (last && last.qnum === pr.question_number) {
                        last.maxSort = Math.max(last.maxSort, pr.sort_order || 0);
                      } else {
                        qGroups.push({ qnum: pr.question_number, maxSort: pr.sort_order || 10 });
                      }
                    }
                    const presets: Array<{ label: string; sort: number }> = [{ label: "⬆️ 페이지 최상단", sort: 1 }];
                    for (let i = 0; i < qGroups.length; i++) {
                      const curMax = qGroups[i].maxSort;
                      const nextSort =
                        i + 1 < qGroups.length && qGroups[i + 1].maxSort > curMax + 1
                          ? Math.floor((curMax + qGroups[i + 1].maxSort) / 2)
                          : curMax + 1;
                      presets.push({ label: `${qGroups[i].qnum} 다음`, sort: nextSort });
                    }
                    return (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-bold text-slate-500">빠른 위치:</span>
                        {presets.map((pr) => (
                          <button
                            key={`${pr.label}-${pr.sort}`}
                            type="button"
                            onClick={() => setNpForm((prev) => ({ ...prev, sort_order: String(pr.sort) }))}
                            className={`px-2 py-0.5 rounded-md border text-[11px] font-extrabold transition ${
                              String(npForm.sort_order) === String(pr.sort)
                                ? "bg-sky-600 text-white border-sky-600"
                                : "bg-white hover:bg-sky-100 text-slate-700 border-slate-300"
                            }`}
                          >
                            {pr.label}
                          </button>
                        ))}
                      </div>
                    );
                  })()}
                </div>
                <div>
                  <label className="block text-xs font-extrabold text-slate-600 mb-1.5">비문항 유형 (개념 노트 / 풀이 팁 전환)</label>
                  <div className="flex flex-wrap gap-1.5">
                    {(
                      [
                        { code: "CONCEPT_NOTE", label: "📘 개념 노트" },
                        { code: "SOLVING_TIP", label: "💡 풀이 팁 (길잡이)" },
                        { code: "LEARNING_GOAL", label: "🎯 학습 목표" },
                        { code: "CONCEPT_BUBBLE", label: "💬 개념 말풍선" },
                        { code: "FORMULA_BOX", label: "📐 공식 정리" },
                        { code: "REFERENCE", label: "📎 참고 자료" },
                      ] as const
                    ).map((opt) => {
                      const active = (npForm.block_type || editingNp.block_type) === opt.code;
                      return (
                        <button
                          key={opt.code}
                          type="button"
                          onClick={() =>
                            setNpForm((prev) => ({
                              ...prev,
                              block_type: opt.code,
                            }))
                          }
                          className={`px-3 py-1.5 rounded-lg border text-xs font-black transition ${
                            active
                              ? "bg-sky-700 text-white border-sky-700 shadow-xs"
                              : "bg-white hover:bg-sky-50 text-slate-700 border-slate-300"
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label className="block text-xs font-extrabold text-slate-600">제목</label>
                    <div className="flex flex-wrap items-center gap-1">
                      <span className="text-[11px] font-bold text-slate-400">빠른 입력:</span>
                      {[
                        { label: "도전1 길잡이", bt: "SOLVING_TIP" },
                        { label: "도전2 길잡이", bt: "SOLVING_TIP" },
                        { label: "핵심 개념 정리", bt: "CONCEPT_NOTE" },
                        { label: "개념 노트", bt: "CONCEPT_NOTE" },
                      ].map((preset) => (
                        <button
                          key={preset.label}
                          type="button"
                          onClick={() =>
                            setNpForm((prev) => ({
                              ...prev,
                              block_type: preset.bt,
                              title: preset.label,
                            }))
                          }
                          className="px-2 py-0.5 rounded-md bg-slate-100 hover:bg-sky-100 text-slate-700 text-[11px] font-bold border border-slate-200"
                        >
                          {preset.label}
                        </button>
                      ))}
                    </div>
                  </div>
                  <input
                    type="text"
                    value={npForm.title}
                    onChange={(e) => setNpForm((prev) => ({ ...prev, title: e.target.value }))}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm font-bold"
                  />
                </div>
                <div>
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-1">
                    <label className="block text-xs font-extrabold text-slate-600">내용</label>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={toggleNpImageAlign}
                      className="px-2.5 py-0.5 rounded-md bg-cyan-50 hover:bg-cyan-100 text-cyan-900 border border-cyan-300 text-[11px] font-black"
                      title="선택한 텍스트나 현재 줄을 이미지와 동일한 위치(좌측 70% 영역 중앙 = 35% 중심축)로 정렬하거나 해제합니다 ([가운데:...])"
                    >
                      ↔ 이미지위치 정렬
                    </button>
                  </div>
                  <textarea
                    ref={contentTextareaRef}
                    rows={5}
                    value={npForm.content}
                    onChange={(e) => setNpForm((prev) => ({ ...prev, content: e.target.value }))}
                    className="w-full rounded-xl border border-slate-300 px-3 py-2 text-sm font-semibold"
                  />
                </div>
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-extrabold text-slate-600">카드 이미지 (🎯 원본 PDF 300dpi 타겟팅 또는 캡처 후 Ctrl+V)</span>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {(sourceMeta?.book_id || sourceMeta?.batch_id) && (
                        <button
                          type="button"
                          onClick={() => setNpPdfRetargetOpen((v) => !v)}
                          className={`px-2.5 py-1 rounded-lg border text-xs font-black transition ${
                            npPdfRetargetOpen
                              ? "bg-indigo-600 text-white border-indigo-600"
                              : "bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border-indigo-200"
                          }`}
                        >
                          🎯 원본 PDF 타겟팅
                        </button>
                      )}
                      <label className="cursor-pointer px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 text-xs font-extrabold">
                        {editUploadingSlot === "np" ? "업로드 중..." : "📁 파일 선택"}
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            if (f) void uploadBoardImageBlob(f, "np");
                            e.currentTarget.value = "";
                          }}
                        />
                      </label>
                      {npForm.card_image_url && (
                        <button
                          type="button"
                          onClick={() => setNpForm((prev) => ({ ...prev, card_image_url: "", image_box: null }))}
                          className="px-2 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-xs font-extrabold"
                        >
                          🗑️ 삭제
                        </button>
                      )}
                    </div>
                  </div>
                  {npForm.card_image_url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={getCleanUrl(npForm.card_image_url)} alt="비문항 이미지" className="max-h-40 object-contain mx-auto" />
                  )}
                  {npPdfRetargetOpen && (
                    <PdfRetargetCropPanel
                      key={`np-${editingNp.non_problem_id}-${npForm.page_number}`}
                      slot="img1"
                      problem={{
                        question_id: editingNp.non_problem_id,
                        page_number: parseInt(npForm.page_number, 10) || editingNp.page_number || 1,
                        final_printed_page: String(parseInt(npForm.page_number, 10) || editingNp.page_number || 1),
                        question_number: editingNp.title || "개념노트",
                        sub_num: 0,
                        sub_sub_num: 0,
                        sort_order: editingNp.sort_order,
                        corner_name: editingNp.corner_name || "",
                        major_unit: editingNp.major_unit || "",
                        sub_unit: editingNp.sub_unit || "",
                        learning_goal: null,
                        question: editingNp.content || "",
                        question_2: null,
                        options: null,
                        answer: null,
                        explanation: null,
                        solution: null,
                        step_1_concept: null,
                        step_2_approach: null,
                        step_3_process: null,
                        step_4_conclusion: null,
                        difficulty: "중",
                        problem_type: "CONCEPT_NOTE",
                        taxonomy_id: null,
                        taxonomy_name: null,
                        thk_taxonomy_id: null,
                        thk_taxonomy_name: null,
                        image_url: npForm.card_image_url || null,
                        image_2_url: null,
                        image_box: npForm.image_box || null,
                        visual_desc: null,
                        book_name: null,
                      }}
                      pageNumForCrop={parseInt(npForm.page_number, 10) || editingNp.page_number || 1}
                      sourceMeta={sourceMeta}
                      initialBox={
                        npForm.image_box || {
                          x1: 43.7,
                          y1: 605,
                          x2: 594.1,
                          y2: 799,
                          page: String(parseInt(npForm.page_number, 10) || editingNp.page_number || 1),
                        }
                      }
                      recoverableText=""
                      onApplyCrop={(_slot, publicUrl, nextBox) => {
                        setNpForm((prev) => ({
                          ...prev,
                          card_image_url: publicUrl,
                          image_box: nextBox,
                        }));
                        setNpPdfRetargetOpen(false);
                      }}
                      onClose={() => setNpPdfRetargetOpen(false)}
                    />
                  )}
                </div>
              </div>
              <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setEditingNp(null)}
                  className="px-4 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold"
                >
                  취소
                </button>
                <button
                  type="button"
                  disabled={editSaving || Boolean(editUploadingSlot)}
                  onClick={saveNonProblemEdit}
                  className="px-5 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-black disabled:opacity-50"
                >
                  {editSaving ? "저장 중..." : "💾 비문항 저장"}
                </button>
              </div>
            </div>
          </div>
        )}
    </>
  );
}
