"use client";

import React, { useMemo, useRef } from "react";
import { getCleanUrl } from "@/utils/examRenderUtils";
import {
  type PreviewProblem,
  type PreviewNonProblem,
  type ProbFormState,
  type EditingCommonStemGroup,
  type MovingImgState,
  type LastImgTransferNotice,
  type EditUploadingSlot,
  SERIES_THEMES,
  detectSeriesTheme,
  ConceptCheckboxBadgeSvg,
  authHeaders,
} from "../_lib/typesAndThemes";
import {
  replaceConvertibleSmallBlanksWithBig,
  hasConvertibleSmallBlanks,
  hasRoundBigBlanks,
  hasWideBigBlanks,
  convertBigBlankWidthBatch,
  extractRecoverableStrippedVisualText,
  renderBoardMathHtml,
} from "../_lib/boardMathHtml";
import { isNumberedSubTopicText, shouldPlaceQuestion2BetweenImages } from "../_lib/boardSlideBuilder";
import { SmartCropImg } from "./SmartCropImg";
import { PreviewMathHtml } from "./PreviewMathHtml";
import { PdfRetargetCropPanel } from "./PdfRetargetCropPanel";

export interface ProblemEditModalProps {
  editingProb: PreviewProblem | null;
  setEditingProb: React.Dispatch<React.SetStateAction<PreviewProblem | null>>;
  probForm: ProbFormState;
  setProbForm: React.Dispatch<React.SetStateAction<ProbFormState>>;
  editingLinkedGoalNps: PreviewNonProblem[];
  showInquiryLeadField: boolean;
  setShowInquiryLeadField: React.Dispatch<React.SetStateAction<boolean>>;
  editingCommonStemGroup: EditingCommonStemGroup | null;
  pdfRetargetSlot: "" | "img1" | "img2";
  setPdfRetargetSlot: React.Dispatch<React.SetStateAction<"" | "img1" | "img2">>;
  movingImgState: MovingImgState | null;
  lastImgTransferNotice: LastImgTransferNotice | null;
  setLastImgTransferNotice: React.Dispatch<React.SetStateAction<LastImgTransferNotice | null>>;
  editSaving: boolean;
  editUploadingSlot: EditUploadingSlot;
  setEditUploadingSlot: React.Dispatch<React.SetStateAction<EditUploadingSlot>>;
  actionBusy: boolean;
  sourceMeta: Record<string, any> | null;
  problems: PreviewProblem[];
  selectedPage: number;
  setSelectedPage: React.Dispatch<React.SetStateAction<number>>;
  setSlideCursor: React.Dispatch<React.SetStateAction<number>>;
  uploadBoardImageBlob: (fileOrBlob: Blob, slot: "img1" | "img2" | "np") => Promise<void>;
  handleModalPaste: (e: React.ClipboardEvent<HTMLDivElement>, defaultSlot: "img1" | "np") => void;
  saveProblemEdit: () => Promise<void>;
  extractProblemImageToConceptNote: (slot: "img1" | "img2") => Promise<void>;
  canSplitProblemIntoTwoSubproblems: (prob: PreviewProblem) => boolean;
  splitProblemIntoTwoSubproblems: (prob: PreviewProblem) => Promise<void>;
  isSlotSharedStemOnPage: (
    prob: PreviewProblem,
    slot: "img1" | "img2",
    allProbs: PreviewProblem[]
  ) => boolean;
  openImageMoveBar: (
    prob: PreviewProblem,
    preferredImgUrl?: string,
    explicitSlot?: "img1" | "img2",
    inModal?: boolean,
    initialMode?: "move" | "swap" | "copy",
    fromSharedArea?: boolean
  ) => void;
  renderImageTransferBar: (anchorProb: PreviewProblem, forModal?: boolean) => React.ReactNode;
  setProblemsExcluded: (targetProbs: PreviewProblem[], excluded: boolean, askConfirm?: boolean) => Promise<void>;
}

export function ProblemEditModal({
  editingProb,
  setEditingProb,
  probForm,
  setProbForm,
  editingLinkedGoalNps,
  showInquiryLeadField,
  setShowInquiryLeadField,
  editingCommonStemGroup,
  pdfRetargetSlot,
  setPdfRetargetSlot,
  movingImgState,
  lastImgTransferNotice,
  setLastImgTransferNotice,
  editSaving,
  editUploadingSlot,
  setEditUploadingSlot,
  actionBusy,
  sourceMeta,
  problems,
  selectedPage,
  setSelectedPage,
  setSlideCursor,
  uploadBoardImageBlob,
  handleModalPaste,
  saveProblemEdit,
  extractProblemImageToConceptNote,
  canSplitProblemIntoTwoSubproblems,
  splitProblemIntoTwoSubproblems,
  isSlotSharedStemOnPage,
  openImageMoveBar,
  renderImageTransferBar,
  setProblemsExcluded,
}: ProblemEditModalProps) {
  const inquiryLeadTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const commonStemTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const questionTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const question2TextareaRef = useRef<HTMLTextAreaElement | null>(null);

  const wrapInquiryLeadSelection = (openTag: string, closeTag: string, fallbackInner = "□") => {
    const el = inquiryLeadTextareaRef.current;
    const val = probForm.inquiry_lead;
    if (!el) {
      setProbForm((prev) => ({ ...prev, inquiry_lead: `${prev.inquiry_lead}${openTag}${fallbackInner}${closeTag}` }));
      return;
    }
    const start = el.selectionStart ?? val.length;
    const end = el.selectionEnd ?? val.length;
    const selected = val.slice(start, end) || fallbackInner;
    const nextVal = `${val.slice(0, start)}${openTag}${selected}${closeTag}${val.slice(end)}`;
    setProbForm((prev) => ({ ...prev, inquiry_lead: nextVal }));
  };

  const savedColorSelRef = useRef<{
    field: "question" | "question_2" | "inquiry_lead" | "common_stem";
    start: number;
    end: number;
    shiftKey?: boolean;
  } | null>(null);

  const getFieldTextareaEl = (field: "question" | "question_2" | "inquiry_lead" | "common_stem") =>
    field === "inquiry_lead"
      ? inquiryLeadTextareaRef.current
      : field === "common_stem"
        ? commonStemTextareaRef.current
        : field === "question"
          ? questionTextareaRef.current
          : question2TextareaRef.current;

  const captureColorSelection = (
    field: "question" | "question_2" | "inquiry_lead" | "common_stem",
    shiftKey = false
  ) => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field] || "";
    savedColorSelRef.current = {
      field,
      start: el?.selectionStart ?? val.length,
      end: el?.selectionEnd ?? val.length,
      shiftKey,
    };
  };

  const wrapQuestionSelection = (
    openTag: string,
    closeTag: string,
    fallbackInner = "★",
    field: "question" | "question_2" | "inquiry_lead" | "common_stem" = "question",
    applyAllMatches = false,
    explicitRange?: { start: number; end: number } | null
  ) => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field] || "";
    const stripExistingColorTags = (src: string) =>
      src
        .replace(/\[(?:색칠|주황글자|주황색|주황|노랑|빨강|파랑|초록|보라|분홍|(?:색상:)?#[0-9a-fA-F]{3,6}):([^\[\]\n]+)\]/g, "$1")
        .replace(/==([^=\n]+)==/g, "$1");

    if (!el && !explicitRange) {
      setProbForm((prev) => ({ ...prev, [field]: `${prev[field]}${openTag}${fallbackInner}${closeTag}` }));
      return;
    }

    let start = explicitRange ? explicitRange.start : (el?.selectionStart ?? val.length);
    let end = explicitRange ? explicitRange.end : (el?.selectionEnd ?? val.length);

    // 이미 색상 태그 안쪽 글자만 드래그한 경우('[빨강:' + 선택 + ']') 바깥 기존 태그까지 교체 범위로 확장
    const beforeSlice = val.slice(0, start);
    const afterSlice = val.slice(end);
    const openPrefixMatch = /\[(?:색칠|주황글자|주황색|주황|노랑|빨강|파랑|초록|보라|분홍|(?:색상:)?#[0-9a-fA-F]{3,6}):$/.exec(
      beforeSlice
    );
    if (openPrefixMatch && afterSlice.startsWith("]")) {
      start -= openPrefixMatch[0].length;
      end += 1;
    }

    const rawSelected = val.slice(start, end);
    const cleanTarget = stripExistingColorTags(rawSelected) || fallbackInner;

    // Shift+클릭 시 문항 내 동일한 글자·기호(예: ★, ♥, ◎)를 한 번에 모두 해당 색상으로 일괄 변경
    if (applyAllMatches && rawSelected && cleanTarget.trim().length > 0) {
      const escapedTarget = cleanTarget.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const existingWrappedRe = new RegExp(
        `\\[(?:색칠|주황글자|주황색|주황|노랑|빨강|파랑|초록|보라|분홍|(?:색상:)?#[0-9a-fA-F]{3,6}):${escapedTarget}\\]|${escapedTarget}`,
        "g"
      );
      const nextVal = val.replace(existingWrappedRe, `${openTag}${cleanTarget}${closeTag}`);
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        if (el) el.focus();
      }, 10);
      return;
    }

    const nextVal = `${val.slice(0, start)}${openTag}${cleanTarget}${closeTag}${val.slice(end)}`;
    setProbForm((prev) => ({ ...prev, [field]: nextVal }));
    setTimeout(() => {
      if (el) {
        el.focus();
        const cursor = start + openTag.length + cleanTarget.length + closeTag.length;
        el.setSelectionRange(cursor, cursor);
      }
    }, 10);
  };

  /**
   * 선택한 텍스트나 기호(안쪽에 '[주황글자:★]' 같은 색상 태그가 섞여 있어도 그대로 유지!)에
   * 더 두꺼운 Extra-Bold('[굵게:...]')를 적용하거나, 이미 굵게가 적용된 상태라면 해제(토글)합니다.
   * - Shift+클릭 시 문항 내 동일한 단어·기호 전체에 굵게를 일괄 적용합니다.
   */
  const toggleExtraBoldInField = (
    field: "question" | "question_2" | "inquiry_lead" | "common_stem" = "question",
    applyAllMatches = false
  ) => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field] || "";
    if (!el) {
      setProbForm((prev) => ({ ...prev, [field]: `${prev[field]}[굵게:강조]` }));
      return;
    }

    let start = el.selectionStart ?? val.length;
    let end = el.selectionEnd ?? val.length;
    const beforeSlice = val.slice(0, start);
    const afterSlice = val.slice(end);

    // 안쪽 텍스트만 선택한 채 다시 누른 경우 바깥 '[굵게:...]' 또는 '**...**' 를 해제(토글 Off)
    const boldPre = /\[(?:굵게|볼드):$/.exec(beforeSlice);
    if (boldPre && afterSlice.startsWith("]")) {
      const inner = val.slice(start, end);
      const unboldStart = start - boldPre[0].length;
      const nextVal = `${val.slice(0, unboldStart)}${inner}${val.slice(end + 1)}`;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(unboldStart, unboldStart + inner.length);
      }, 10);
      return;
    }
    if (beforeSlice.endsWith("**") && afterSlice.startsWith("**")) {
      const inner = val.slice(start, end);
      const unboldStart = start - 2;
      const nextVal = `${val.slice(0, unboldStart)}${inner}${val.slice(end + 2)}`;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(unboldStart, unboldStart + inner.length);
      }, 10);
      return;
    }

    const rawSelected = val.slice(start, end);
    const exactBoldWrap = /^(?:\[(?:굵게|볼드):([\s\S]+)\]|\*\*([\s\S]+)\*\*)$/.exec(rawSelected);
    if (exactBoldWrap && !applyAllMatches) {
      const inner = exactBoldWrap[1] ?? exactBoldWrap[2] ?? "";
      const nextVal = `${val.slice(0, start)}${inner}${val.slice(end)}`;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(start, start + inner.length);
      }, 10);
      return;
    }

    const cleanInner =
      rawSelected
        .replace(/\[(?:굵게|볼드):([^\[\]\n]+)\]/g, "$1")
        .replace(/(?<!\*)\*\*([^\*\n]+?)\*\*(?!\*)/g, "$1") || "강조";

    if (applyAllMatches && rawSelected && cleanInner.trim().length > 0) {
      const escaped = cleanInner.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      const allRe = new RegExp(`\\[(?:굵게|볼드):${escaped}\\]|\\*\\*${escaped}\\*\\*|${escaped}`, "g");
      const nextVal = val.replace(allRe, `[굵게:${cleanInner}]`);
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => el.focus(), 10);
      return;
    }

    const wrapped = `[굵게:${cleanInner}]`;
    const nextVal = `${val.slice(0, start)}${wrapped}${val.slice(end)}`;
    setProbForm((prev) => ({ ...prev, [field]: nextVal }));
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(start + 4, start + 4 + cleanInner.length);
    }, 10);
  };

  /**
   * 선택한 텍스트·수식(또는 커서가 놓인 현재 줄 / 마지막 식 줄)을 전자칠판 이미지와 동일한 기준
   * (좌측 70% 영역 중앙 = 35% 중심축, 폭 70% 초과 시 좌측 시작)으로 정렬하는 '[가운데:...]' 태그를 적용하거나 해제(토글)합니다.
   */
  const toggleImageAlignInField = (
    field: "question" | "question_2" | "inquiry_lead" | "common_stem" = "question"
  ) => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field] || "";
    const alignOpenRe = /\[(?:가운데|중앙|이미지\s*정렬|식\s*정렬):/;

    const findSpans = (src: string) => {
      const list: Array<{ openStart: number; bodyStart: number; closeIdx: number }> = [];
      let pos = 0;
      while (pos < src.length) {
        const m = alignOpenRe.exec(src.slice(pos));
        if (!m) break;
        const openStart = pos + m.index;
        const bodyStart = openStart + m[0].length;
        let depth = 1;
        let closeIdx = -1;
        for (let k = bodyStart; k < src.length; k++) {
          if (src[k] === "[") depth++;
          else if (src[k] === "]") {
            depth--;
            if (depth === 0) {
              closeIdx = k;
              break;
            }
          }
        }
        if (closeIdx < 0) break;
        list.push({ openStart, bodyStart, closeIdx });
        pos = closeIdx + 1;
      }
      return list;
    };

    const stripInnerAlign = (src: string): string => {
      let cur = src;
      for (let pass = 0; pass < 3; pass++) {
        const spans = findSpans(cur);
        if (spans.length === 0) break;
        let built = "";
        let last = 0;
        for (const sp of spans) {
          built += cur.slice(last, sp.openStart) + cur.slice(sp.bodyStart, sp.closeIdx);
          last = sp.closeIdx + 1;
        }
        built += cur.slice(last);
        cur = built;
      }
      return cur;
    };

    if (!el) {
      setProbForm((prev) => ({ ...prev, [field]: `${prev[field]}${prev[field] ? "\n" : ""}[가운데:식 입력]` }));
      return;
    }

    const isFocused = typeof document !== "undefined" && document.activeElement === el;
    const start = isFocused ? (el.selectionStart ?? val.length) : val.length;
    const end = isFocused ? (el.selectionEnd ?? val.length) : val.length;
    const spans = findSpans(val);

    // 1) 커서 또는 드래그 선택 영역이 기존 '[가운데:...]' 내부(또는 전체)에 걸쳐 있으면 즉시 해제(토글 Off)
    if (isFocused || start < end) {
      const hitSpan = spans.find((sp) => start >= sp.openStart && end <= sp.closeIdx + 1);
      if (hitSpan) {
        const inner = val.slice(hitSpan.bodyStart, hitSpan.closeIdx);
        const nextVal = `${val.slice(0, hitSpan.openStart)}${inner}${val.slice(hitSpan.closeIdx + 1)}`;
        setProbForm((prev) => ({ ...prev, [field]: nextVal }));
        setTimeout(() => {
          el.focus();
          el.setSelectionRange(hitSpan.openStart, hitSpan.openStart + inner.length);
        }, 10);
        return;
      }
    }

    // 2) 일부 구간을 직접 드래그 선택한 경우 해당 선택 구간만 '[가운데:...]'로 감싸기
    if (start < end) {
      const rawSel = val.slice(start, end);
      const leadWs = /^\s*/.exec(rawSel)?.[0] || "";
      const trailWs = /\s*$/.exec(rawSel.slice(leadWs.length))?.[0] || "";
      const coreSel = stripInnerAlign(rawSel.trim()) || "식 입력";
      const nextVal = `${val.slice(0, start)}${leadWs}[가운데:${coreSel}]${trailWs}${val.slice(end)}`;
      const selFrom = start + leadWs.length + 5;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(selFrom, selFrom + coreSel.length);
      }, 10);
      return;
    }

    // 3) 드래그 선택 없이 원클릭한 경우: 포커스된 줄(포커스가 없으면 마지막 비어 있지 않은 줄)을 대상으로 토글
    let lineStart = 0;
    let lineEnd = val.length;
    if (isFocused) {
      const prevNl = val.lastIndexOf("\n", Math.max(0, start - 1));
      lineStart = prevNl === -1 ? 0 : prevNl + 1;
      const nextNl = val.indexOf("\n", start);
      lineEnd = nextNl === -1 ? val.length : nextNl;
    } else if (val.includes("\n")) {
      const lines = val.split("\n");
      let targetIdx = lines.length - 1;
      while (targetIdx > 0 && !lines[targetIdx].trim()) targetIdx--;
      let acc = 0;
      for (let i = 0; i < targetIdx; i++) acc += lines[i].length + 1;
      lineStart = acc;
      lineEnd = acc + lines[targetIdx].length;
    }

    const lineSpan = spans.find(
      (sp) =>
        sp.openStart >= lineStart &&
        sp.closeIdx + 1 <= lineEnd &&
        /^\s*(?:(?:\(\s*\d{1,2}\s*\)|[①-⑳])\s*)?$/.test(val.slice(lineStart, sp.openStart)) &&
        /^(?:\s*\[(?:번호숨김|서브번호숨김|서브번호표시|체크박스|번호표시)\]\s*)*$/.test(val.slice(sp.closeIdx + 1, lineEnd))
    );
    if (lineSpan) {
      const inner = val.slice(lineSpan.bodyStart, lineSpan.closeIdx);
      const nextVal = `${val.slice(0, lineSpan.openStart)}${inner}${val.slice(lineSpan.closeIdx + 1)}`;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(lineSpan.openStart, lineSpan.openStart + inner.length);
      }, 10);
      return;
    }

    const lineText = val.slice(lineStart, lineEnd);
    if (!lineText.trim()) {
      const placeholder = "식 입력";
      const nextVal = `${val.slice(0, lineStart)}[가운데:${placeholder}]${val.slice(lineEnd)}`;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(lineStart + 5, lineStart + 5 + placeholder.length);
      }, 10);
      return;
    }

    const mParts = /^(\s*(?:(?:\(\s*\d{1,2}\s*\)|[①-⑳])\s+)?)([\s\S]+?)((?:\s*\[(?:번호숨김|서브번호숨김|서브번호표시|체크박스|번호표시)\]\s*)*)$/.exec(
      lineText
    );
    const leadKeep = mParts ? mParts[1] : "";
    const rawBody = mParts ? mParts[2] : lineText;
    const trailKeep = mParts ? mParts[3] : "";
    const cleanBody = stripInnerAlign(rawBody.trim());
    const nextLine = `${leadKeep}[가운데:${cleanBody}]${trailKeep}`;
    const nextVal = `${val.slice(0, lineStart)}${nextLine}${val.slice(lineEnd)}`;
    const selFrom = lineStart + leadKeep.length + 5;
    setProbForm((prev) => ({ ...prev, [field]: nextVal }));
    setTimeout(() => {
      el.focus();
      el.setSelectionRange(selFrom, selFrom + cleanBody.length);
    }, 10);
  };

  /**
   * '___' (배지 없는 점선 언더라인 전용 줄) 또는 '[풀이]', '[식]', '[답]' 가이드 줄을 원클릭으로 삽입합니다.
   * - 입력창에 커서가 놓여 있으면 현재 줄이 빈 줄일 때 그 자리에 채우고, 글자가 있으면 현재 줄 바로 아래 줄에 삽입합니다.
   * - 커서가 없을 때 '[답]' 줄이 맨 끝에 있으면 '[답]' 바로 윗줄(풀이 영역)에 자동 삽입하여 연속 클릭만으로 2줄·3줄 언더라인을 만들 수 있습니다.
   */
  const insertGuideLineInField = (field: "question" | "question_2", lineToken: string) => {
    const el = field === "question" ? questionTextareaRef.current : question2TextareaRef.current;
    const val = probForm[field];
    const isFocused = typeof document !== "undefined" && Boolean(el && document.activeElement === el);

    let nextVal = "";
    let nextCursor = 0;

    if (isFocused && el) {
      const selEnd = el.selectionEnd ?? val.length;
      const prevNl = val.lastIndexOf("\n", Math.max(0, selEnd - 1));
      const lineStart = prevNl === -1 ? 0 : prevNl + 1;
      const nextNl = val.indexOf("\n", selEnd);
      const lineEnd = nextNl === -1 ? val.length : nextNl;
      const curLine = val.slice(lineStart, lineEnd);

      if (curLine.trim().length === 0) {
        nextVal = `${val.slice(0, lineStart)}${lineToken}${val.slice(lineEnd)}`;
        nextCursor = lineStart + lineToken.length;
      } else {
        nextVal = `${val.slice(0, lineEnd)}\n${lineToken}${val.slice(lineEnd)}`;
        nextCursor = lineEnd + 1 + lineToken.length;
      }
    } else if (!val.trim()) {
      nextVal = lineToken;
      nextCursor = lineToken.length;
    } else {
      const trimmedEnd = val.replace(/[ \t]+$/g, "");
      const ansTailMatch =
        lineToken !== "[답]" ? /(?:^|\n)([ \t]*\[답(?::[^\]]*)?\][ \t]*_*[ \t]*)$/.exec(trimmedEnd) : null;
      if (ansTailMatch) {
        const hasLeadingNl = ansTailMatch[0].startsWith("\n");
        const insertAt = hasLeadingNl ? ansTailMatch.index + 1 : ansTailMatch.index;
        const beforeAns = trimmedEnd.slice(0, insertAt).replace(/(?:\r?\n[ \t]*)+$/, "");
        const prefix = beforeAns.length > 0 ? `${beforeAns}\n` : "";
        const ansLine = ansTailMatch[1];
        nextVal = `${prefix}${lineToken}\n${ansLine}`;
        nextCursor = prefix.length + lineToken.length;
      } else {
        const cleanBase = trimmedEnd.replace(/\n+$/, "");
        nextVal = `${cleanBase}\n${lineToken}`;
        nextCursor = nextVal.length;
      }
    }

    setProbForm((prev) => ({ ...prev, [field]: nextVal }));
    setTimeout(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextCursor, nextCursor);
      }
    }, 10);
  };

  const ANY_BLANK_IN_SELECTION_RE =
    /\$\s*\\boxed\{\\phantom\{[^{}]*\}\}\s*\$|\$\s*\\square\s*\$|\\boxed\{\\phantom\{[^{}]*\}\}|\\square\b|□|▢|[▫◽]|\[(?:빈\s*네모|흰\s*네모|작은\s*네모|네모\s*기호|큰\s*빈칸|둥근\s*큰?\s*빈칸|넓은\s*큰?\s*빈칸|큰\s*네모|필기\s*빈칸|필기칸)(?:\s*:\s*[0-9.]+)?\]/g;

  /**
   * 작은 빈칸(□), 필기용 둥근 큰 빈칸(▢), 가로로 넓은 둥근 큰 빈칸([큰빈칸:2]), 또는 ■와 크기가 같은 도형 기호 네모(▫ / ■)를 삽입하거나 선택 영역 내 기존 빈칸을 변환합니다.
   */
  const insertOrConvertBlankInField = (
    field: "question" | "question_2" | "common_stem" | "inquiry_lead",
    targetToken: "□" | "▢" | "[큰빈칸:2]" | "▫" | "■",
    convertAllSmallToSymbol = false
  ) => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field];
    const wasFocused = typeof document !== "undefined" && Boolean(el && document.activeElement === el);

    if (convertAllSmallToSymbol && targetToken === "▫") {
      const convertedAll = val.replace(/\$\s*\\square\s*\$|\\square\b|□/g, "▫");
      if (convertedAll !== val) {
        setProbForm((prev) => ({ ...prev, [field]: convertedAll }));
        setTimeout(() => el?.focus(), 10);
        return;
      }
    }

    if (el && wasFocused) {
      const start = el.selectionStart ?? val.length;
      const end = el.selectionEnd ?? val.length;
      if (start < end) {
        const selected = val.slice(start, end);
        ANY_BLANK_IN_SELECTION_RE.lastIndex = 0;
        const replaced = ANY_BLANK_IN_SELECTION_RE.test(selected)
          ? selected.replace(ANY_BLANK_IN_SELECTION_RE, targetToken)
          : targetToken;
        const nextVal = `${val.slice(0, start)}${replaced}${val.slice(end)}`;
        setProbForm((prev) => ({ ...prev, [field]: nextVal }));
        setTimeout(() => {
          el.focus();
          const cursor = start + replaced.length;
          el.setSelectionRange(start, cursor);
        }, 10);
        return;
      }

      const prevCh = start > 0 ? val[start - 1] : "";
      const needsGapSpace = prevCh === "▢" || prevCh === "□" || prevCh === "]";
      const inserted = `${needsGapSpace ? " " : ""}${targetToken}`;
      const nextVal = `${val.slice(0, start)}${inserted}${val.slice(end)}`;
      const cursor = start + inserted.length;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(cursor, cursor);
      }, 10);
      return;
    }

    const trimmedEnd = val.replace(/[ \t]+$/g, "");
    const sep = !trimmedEnd ? "" : /(?:▢|□|\]|\S)$/.test(trimmedEnd) && !trimmedEnd.endsWith("\n") ? " " : "";
    const nextVal = `${trimmedEnd}${sep}${targetToken}`;
    setProbForm((prev) => ({ ...prev, [field]: nextVal }));
    setTimeout(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextVal.length, nextVal.length);
      }
    }, 10);
  };

  /** 발문 안내용('□ 안에', '□표')을 제외한 답안 기입용 □ / \square 는 둥근 큰 빈칸(▢)으로, \boxed{\phantom{000...}}(000 이상)는 넓은 큰 빈칸([큰빈칸:2])으로 한 번에 변환합니다. */
  const convertAnswerSmallBlanksToBig = (field: "question" | "question_2" | "common_stem" | "inquiry_lead") => {
    setProbForm((prev) => ({
      ...prev,
      [field]: replaceConvertibleSmallBlanksWithBig(prev[field]),
    }));
  };

  /**
   * 특정 입력창(드래그 선택 구간이 있고 그 안에 큰 빈칸이 있으면 해당 구간만, 아니면 입력창 전체)의
   * 둥근 큰 빈칸(▢) ↔ 넓은 큰 빈칸([큰빈칸:2])을 일괄 변경합니다.
   */
  const batchConvertBigBlanksInField = (
    field: "question" | "question_2" | "common_stem" | "inquiry_lead",
    mode: "to_wide" | "to_round" | "swap"
  ) => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field] || "";
    const wasFocused = typeof document !== "undefined" && Boolean(el && document.activeElement === el);
    if (el && wasFocused) {
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      if (start < end) {
        const selected = val.slice(start, end);
        if (hasRoundBigBlanks(selected) || hasWideBigBlanks(selected)) {
          const replaced = convertBigBlankWidthBatch(selected, mode);
          const nextVal = `${val.slice(0, start)}${replaced}${val.slice(end)}`;
          setProbForm((prev) => ({ ...prev, [field]: nextVal }));
          setTimeout(() => {
            el.focus();
            el.setSelectionRange(start, start + replaced.length);
          }, 10);
          return;
        }
      }
    }
    const nextVal = convertBigBlankWidthBatch(val, mode);
    if (nextVal !== val) {
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
    }
  };

  /** 현재 문항의 모든 텍스트 칸(대표발문 · 공통발문 · 본문 · 하단 추가 발문)에 있는 둥근 큰 빈칸 ↔ 넓은 큰 빈칸을 한 번에 일괄 변경합니다. */
  const batchConvertBigBlanksInAllFields = (mode: "to_wide" | "to_round" | "swap") => {
    setProbForm((prev) => ({
      ...prev,
      inquiry_lead: convertBigBlankWidthBatch(prev.inquiry_lead, mode),
      common_stem: convertBigBlankWidthBatch(prev.common_stem, mode),
      question: convertBigBlankWidthBatch(prev.question, mode),
      question_2: convertBigBlankWidthBatch(prev.question_2, mode),
    }));
  };

  const renderFieldBigBlankBatchButtons = (
    field: "question" | "question_2" | "common_stem" | "inquiry_lead",
    compact = false
  ) => {
    const val = probForm[field] || "";
    const hasRound = hasRoundBigBlanks(val);
    const hasWide = hasWideBigBlanks(val);
    if (!hasRound && !hasWide) return null;
    const sizeCls = compact
      ? "px-2 py-0.5 rounded-md text-[11px]"
      : "px-2.5 py-1 rounded-lg text-xs";

    if (hasRound && !hasWide) {
      return (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => batchConvertBigBlanksInField(field, "to_wide")}
          className={`${sizeCls} bg-indigo-100 hover:bg-indigo-200 text-indigo-950 border border-indigo-300 font-black`}
          title="이 칸(또는 드래그 선택 영역)의 모든 둥근 큰 빈칸(▢)을 넓은 큰 빈칸([큰빈칸:2])으로 일괄 변경합니다"
        >
          ⇄ ▢→넓은 일괄
        </button>
      );
    }
    if (!hasRound && hasWide) {
      return (
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => batchConvertBigBlanksInField(field, "to_round")}
          className={`${sizeCls} bg-indigo-100 hover:bg-indigo-200 text-indigo-950 border border-indigo-300 font-black`}
          title="이 칸(또는 드래그 선택 영역)의 모든 넓은 큰 빈칸([큰빈칸:2])을 둥근 큰 빈칸(▢)으로 일괄 변경합니다"
        >
          ⇄ 넓은→▢ 일괄
        </button>
      );
    }
    return (
      <>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => batchConvertBigBlanksInField(field, e.shiftKey ? "swap" : "to_wide")}
          className={`${sizeCls} bg-indigo-100 hover:bg-indigo-200 text-indigo-950 border border-indigo-300 font-black`}
          title="이 칸의 큰 빈칸을 모두 넓은 큰 빈칸([큰빈칸:2])으로 통일합니다 (Shift+클릭 시 ▢ ↔ 넓은 큰빈칸 1:1 맞교환)"
        >
          ⇄ 모두 넓은칸
        </button>
        <button
          type="button"
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => batchConvertBigBlanksInField(field, e.shiftKey ? "swap" : "to_round")}
          className={`${sizeCls} bg-violet-100 hover:bg-violet-200 text-violet-950 border border-violet-300 font-black`}
          title="이 칸의 큰 빈칸을 모두 둥근 큰 빈칸(▢)으로 통일합니다 (Shift+클릭 시 ▢ ↔ 넓은 큰빈칸 1:1 맞교환)"
        >
          ⇄ 모두 둥근칸
        </button>
      </>
    );
  };

  /** 커서 위치에 $\dfrac{분자}{분모}$ 수식을 삽입하거나, 텍스트 내 \frac·선택한 'a/b'를 \dfrac으로 변환합니다. */
  const insertOrConvertDfracInField = (field: "question" | "question_2" | "common_stem") => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field] || "";
    const s = el?.selectionStart ?? val.length;
    const e = el?.selectionEnd ?? val.length;
    if (s !== e) {
      const sel = val.slice(s, e);
      let rep = sel
        .replace(/\\frac(?![a-zA-Z])/g, "\\dfrac")
        .replace(/(\d+)\s*\/\s*(\d+)/g, (_m, n, d) => `$\\dfrac{${n}}{${d}}$`);
      if (rep === sel) rep = `$\\dfrac{${sel.trim()}}{}$`;
      const nextVal = val.slice(0, s) + rep + val.slice(e);
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        if (el) {
          el.focus();
          const pos = s + rep.length;
          el.setSelectionRange(pos, pos);
        }
      }, 10);
      return;
    }
    const token = "$\\dfrac{}{}$";
    const nextVal = val.slice(0, s) + token + val.slice(s);
    const upgraded = nextVal.replace(/\\frac(?![a-zA-Z])/g, "\\dfrac");
    setProbForm((prev) => ({ ...prev, [field]: upgraded }));
    setTimeout(() => {
      if (el) {
        el.focus();
        const cursorInNumerator = s + "$\\dfrac{".length;
        el.setSelectionRange(cursorInNumerator, cursorInNumerator);
      }
    }, 10);
  };

  const hasConvertibleSmallBlanksInQ1 = useMemo(
    () => hasConvertibleSmallBlanks(probForm.question),
    [probForm.question]
  );

  const hasConvertibleSmallBlanksInQ2 = useMemo(
    () => hasConvertibleSmallBlanks(probForm.question_2),
    [probForm.question_2]
  );
  /** '[풀이] + 언더라인 2줄(___) = 총 3줄 풀이선 + [답]' 세트를 원클릭으로 삽입·변환합니다. */
  const applyThreeLineSolutionPreset = (field: "question" | "question_2") => {
    const preset = "[풀이]\n___\n___\n[답]";
    const cur = probForm[field];
    const existingSolAnsRe = /\[풀이(?::[^\]]*)?\][ \t]*_*[ \t]*(?:\r?\n[ \t]*(?:_{3,}|\[(?:_{2,}|언더라인|밑줄|필기선|빈줄)(?::[^\]]*)?\])?[ \t]*)*\r?\n[ \t]*\[답(?::[^\]]*)?\][ \t]*_*/;
    let nextVal = "";
    if (!cur.trim()) {
      nextVal = preset;
    } else if (existingSolAnsRe.test(cur)) {
      nextVal = cur.replace(existingSolAnsRe, preset);
    } else {
      nextVal = `${cur.replace(/\s+$/, "")}\n${preset}`;
    }
    setProbForm((prev) => ({ ...prev, [field]: nextVal }));
  };

  const TRAILING_GUIDE_BLOCK_RE =
    /(?:\r?\n)+((?:[ \t]*(?:\[(?:풀이|식|나눗셈식|곱셈식|덧셈식|뺄셈식|답|이유|설명|방법|언더라인|밑줄|필기선|빈줄|_{2,})[^\]]*\][ \t]*_*|_{3,})[ \t]*(?:\r?\n|$))+)$/;

  const canMoveTrailingGuidesToQuestion2 = Boolean(
    (probForm.image_url || probForm.image_2_url) && TRAILING_GUIDE_BLOCK_RE.test(probForm.question)
  );

  const moveTrailingGuidesToQuestion2 = () => {
    const m = TRAILING_GUIDE_BLOCK_RE.exec(probForm.question);
    if (!m) return;
    const extracted = m[1].trim();
    const cleanedQ = probForm.question.slice(0, m.index).trim();
    const curQ2 = probForm.question_2.trim();
    const nextQ2 = curQ2 ? `${curQ2}\n${extracted}` : extracted;
    setProbForm((prev) => ({
      ...prev,
      question: cleanedQ,
      question_2: nextQ2,
    }));
  };

  const clearColorHighlightInSelection = (field: "question" | "question_2" | "common_stem" = "question") => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field];
    const stripTags = (s: string) => {
      let cur = s;
      for (let pass = 0; pass < 3; pass++) {
        const next = cur
          .replace(/\[(?:굵게|볼드|색칠|주황글자|주황색|주황|노랑|빨강|파랑|초록|보라|분홍|(?:색상:)?#[0-9a-fA-F]{3,6}):([^\[\]\n]+)\]/g, "$1")
          .replace(/(?<!\*)\*\*([^\*\n]+?)\*\*(?!\*)/g, "$1")
          .replace(/==([^=\n]+)==/g, "$1");
        if (next === cur) break;
        cur = next;
      }
      return cur;
    };

    if (!el || el.selectionStart === el.selectionEnd) {
      setProbForm((prev) => ({ ...prev, [field]: stripTags(prev[field]) }));
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const cleaned = stripTags(val.slice(start, end));
    setProbForm((prev) => ({ ...prev, [field]: `${val.slice(0, start)}${cleaned}${val.slice(end)}` }));
  };

  const moveDuplicateSubTextToVisualDesc = () => {
    if (!editingProb) return;
    const sNum = parsedFormSubNum || Number(editingProb.sub_num) || 0;
    const qVal = probForm.question.replace(/\s*\[서브번호표시\]\s*/g, " ").trim();
    if (sNum > 0) {
      const re = new RegExp(`(\\(\\s*${sNum}\\s*\\))([\\s\\S]*)$`);
      const m = re.exec(qVal);
      if (m) {
        const moved = (m[2] || "").trim();
        const stemOnly = qVal.slice(0, m.index).trim();
        const trimmedQ = stemOnly.length >= 4 ? stemOnly : `${qVal.slice(0, m.index)}${m[1]}`.trim();
        const nextVd = moved
          ? probForm.visual_desc
            ? probForm.visual_desc.includes(moved)
              ? probForm.visual_desc
              : `${probForm.visual_desc}\n(${sNum}) ${moved}`
            : `(${sNum}) ${moved}`
          : probForm.visual_desc;
        setProbForm((prev) => ({
          ...prev,
          question: trimmedQ,
          visual_desc: nextVd,
        }));
        return;
      }
    }
    const el = questionTextareaRef.current;
    if (el && el.selectionStart !== el.selectionEnd) {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      const moved = qVal.slice(start, end).trim();
      if (moved) {
        const nextQ = `${qVal.slice(0, start)} ${qVal.slice(end)}`.replace(/\s{2,}/g, " ").trim();
        const nextVd = probForm.visual_desc
          ? probForm.visual_desc.includes(moved)
            ? probForm.visual_desc
            : `${probForm.visual_desc}\n${moved}`
          : moved;
        setProbForm((prev) => ({ ...prev, question: nextQ, visual_desc: nextVd }));
        return;
      }
    }
    alert(
      sNum > 0
        ? `이미 (${sNum}) 뒤의 중복 텍스트가 정리되어 있습니다.`
        : "단일 문항은 본문 입력창에서 그림과 중복되는 부분만 드래그로 선택한 뒤 이 버튼을 누르면 AI 참고용(visual_desc)으로 이동됩니다."
    );
  };

  const ANGLE_PLACEHOLDER_BLANK_RE =
    /(?:\$\s*(?:\\square|\\boxed\{\\phantom\{[^{}]*\}\})\s*\$|\\square\b|□|▢|\[각도2?(?::[^\[\]]+)?\])(?=\s*(?:(?:로|으로)\s*표시한\s*각|부분의\s*각도))/;

  /**
   * '[각도]' 부채꼴 기호, '[각도2]' 빨간 곡선 양방향 화살표 또는 '[미니그림:URL]' 인라인 이미지를 삽입합니다.
   * - 드래그 선택한 텍스트(예: '□')가 있으면 해당 부분을 대체합니다.
   * - 선택 영역이 없어도 문장 안에 '□로 표시한 각(도)' 패턴이 있으면 그 □를 즉시 대체해 원클릭으로 복원합니다.
   */
  const insertInlineSymbolOrMiniImage = (
    field: "inquiry_lead" | "question" | "question_2" | "common_stem",
    token: string
  ) => {
    const el = getFieldTextareaEl(field);
    const val = probForm[field];
    const wasFocused = typeof document !== "undefined" && Boolean(el && document.activeElement === el);

    if (el && wasFocused && (el.selectionStart ?? 0) < (el.selectionEnd ?? 0)) {
      const start = el.selectionStart ?? 0;
      const end = el.selectionEnd ?? 0;
      const nextVal = `${val.slice(0, start)}${token}${val.slice(end)}`;
      const cursor = start + token.length;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(cursor, cursor);
      }, 10);
      return;
    }

    const angleBlankMatch = ANGLE_PLACEHOLDER_BLANK_RE.exec(val);
    if (angleBlankMatch) {
      const start = angleBlankMatch.index;
      const end = start + angleBlankMatch[0].length;
      const nextVal = `${val.slice(0, start)}${token}${val.slice(end)}`;
      const cursor = start + token.length;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        if (el) {
          el.focus();
          el.setSelectionRange(cursor, cursor);
        }
      }, 10);
      return;
    }

    if (el && wasFocused) {
      const pos = el.selectionStart ?? val.length;
      const nextVal = `${val.slice(0, pos)}${token}${val.slice(pos)}`;
      const cursor = pos + token.length;
      setProbForm((prev) => ({ ...prev, [field]: nextVal }));
      setTimeout(() => {
        el.focus();
        el.setSelectionRange(cursor, cursor);
      }, 10);
      return;
    }

    const trimmed = val.replace(/[ \t]+$/g, "");
    const sep = !trimmed || trimmed.endsWith("\n") ? "" : " ";
    const nextVal = `${trimmed}${sep}${token}`;
    setProbForm((prev) => ({ ...prev, [field]: nextVal }));
    setTimeout(() => {
      if (el) {
        el.focus();
        el.setSelectionRange(nextVal.length, nextVal.length);
      }
    }, 10);
  };

  const uploadInlineMiniImageBlob = async (
    fileOrBlob: Blob,
    field: "question" | "question_2" | "common_stem",
    savedRange?: { start: number; end: number; hasSelection: boolean }
  ) => {
    const slotKey = field === "common_stem" ? "inline_cs" : field === "question" ? "inline_q1" : "inline_q2";
    setEditUploadingSlot(slotKey);
    try {
      const base64DataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ""));
        reader.onerror = reject;
        reader.readAsDataURL(fileOrBlob);
      });
      const ext = fileOrBlob.type.includes("jpeg") ? "jpg" : "png";
      const fileName = `board_inline_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "upload_image",
          imageBase64: base64DataUrl,
          fileName,
          contentType: fileOrBlob.type || "image/png",
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json.publicUrl) {
        throw new Error(json?.error || "미니 이미지 업로드 실패");
      }
      const token = `[미니그림:${json.publicUrl}]`;
      setProbForm((prev) => {
        const cur = prev[field];
        if (savedRange?.hasSelection && savedRange.start >= 0 && savedRange.end <= cur.length) {
          return {
            ...prev,
            [field]: `${cur.slice(0, savedRange.start)}${token}${cur.slice(savedRange.end)}`,
          };
        }
        const angleBlankMatch = ANGLE_PLACEHOLDER_BLANK_RE.exec(cur);
        if (angleBlankMatch) {
          const idx = angleBlankMatch.index;
          return {
            ...prev,
            [field]: `${cur.slice(0, idx)}${token}${cur.slice(idx + angleBlankMatch[0].length)}`,
          };
        }
        if (savedRange && savedRange.start >= 0 && savedRange.start <= cur.length) {
          return {
            ...prev,
            [field]: `${cur.slice(0, savedRange.start)}${token}${cur.slice(savedRange.start)}`,
          };
        }
        const trimmed = cur.replace(/[ \t]+$/g, "");
        const sep = !trimmed || trimmed.endsWith("\n") ? "" : " ";
        return { ...prev, [field]: `${trimmed}${sep}${token}` };
      });
    } catch (e: any) {
      alert(e?.message || "문장 내 미니그림 업로드 중 오류가 발생했습니다.");
    } finally {
      setEditUploadingSlot("");
    }
  };

  const pasteClipboardAsInlineMiniImage = async (field: "question" | "question_2" | "common_stem") => {
    const el = getFieldTextareaEl(field);
    const savedRange = el
      ? {
          start: el.selectionStart ?? probForm[field].length,
          end: el.selectionEnd ?? probForm[field].length,
          hasSelection: (el.selectionStart ?? 0) < (el.selectionEnd ?? 0),
        }
      : undefined;

    try {
      if (!navigator.clipboard || typeof navigator.clipboard.read !== "function") {
        alert("이 브라우저에서는 클립보드 직접 읽기를 지원하지 않습니다. 옆의 '🖼️ 미니그림' 파일 선택 버튼을 이용해 주세요.");
        return;
      }
      const clipItems = await navigator.clipboard.read();
      for (const item of clipItems) {
        const imgType = item.types.find((t) => t.startsWith("image/"));
        if (imgType) {
          const blob = await item.getType(imgType);
          await uploadInlineMiniImageBlob(blob, field, savedRange);
          return;
        }
      }
      alert("클립보드에 복사된 이미지가 없습니다. 원하는 기호 영역을 캡처(Win+Shift+S)한 뒤 다시 눌러 주세요.");
    } catch {
      alert("클립보드 이미지 접근 권한이 없거나 이미지가 없습니다. 옆의 '🖼️ 미니그림' 파일 선택 버튼을 이용해 주세요.");
    }
  };

  const parsedFormPageNum = useMemo(() => {
    const n = parseInt(String(probForm.page_number || "").trim(), 10);
    return Number.isFinite(n) && n >= 1 ? n : editingProb?.page_number || 1;
  }, [probForm.page_number, editingProb]);

  const cleanedFormQNum = useMemo(() => {
    const t = String(probForm.question_number || "").trim();
    return t || editingProb?.question_number || "1";
  }, [probForm.question_number, editingProb]);

  const parsedFormSubNum = useMemo(() => {
    const raw = String(probForm.sub_num || "").trim();
    if (!raw) return 0;
    const n = parseInt(raw, 10);
    return Number.isFinite(n) && n >= 0 ? Math.min(99, n) : 0;
  }, [probForm.sub_num]);

  const detectedSingleSubMarkerInText = useMemo(() => {
    const matches = Array.from(probForm.question.matchAll(/(?:^|\n|\s)\(\s*([1-9]|1[0-5])\s*\)(?=\s|\S)/g));
    const nums = Array.from(new Set(matches.map((m) => parseInt(m[1], 10)).filter((n) => n >= 1 && n <= 15)));
    return nums.length === 1 ? nums[0] : null;
  }, [probForm.question]);

  if (!editingProb) return null;

  return (
    <>
        {/* 전자칠판 내 문항 즉시 수정 모달 */}
        {editingProb && (
          <div
            onPaste={(e) => handleModalPaste(e, "img1")}
            className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
          >
            <div className="w-full max-w-4xl max-h-[92vh] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
              <div className="px-5 py-3 bg-slate-900 text-white flex items-center justify-between gap-3 flex-wrap">
                <div className="flex items-center gap-2 flex-wrap">
                  {/* 최상단 페이지 번호 · 메인 번호 · 서브 번호 즉시 수정 컨트롤 */}
                  <div className="inline-flex items-center gap-1.5 rounded-xl bg-slate-800 border border-amber-400/60 px-2.5 py-1 shadow-xs">
                    <span className="text-[11px] font-black text-amber-300">p.</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={probForm.page_number}
                      onChange={(e) =>
                        setProbForm((prev) => ({
                          ...prev,
                          page_number: e.target.value.replace(/[^\d]/g, "").slice(0, 4),
                        }))
                      }
                      className="w-12 rounded-md bg-slate-950 border border-slate-600 focus:border-amber-400 focus:outline-none px-1.5 py-0.5 text-xs font-black text-center text-amber-300"
                      title="페이지(쪽) 번호 수정"
                      placeholder="쪽"
                    />
                    <span className="text-slate-500 font-black">·</span>
                    <span className="text-[11px] font-bold text-slate-300">번호</span>
                    <input
                      type="text"
                      value={probForm.question_number}
                      onChange={(e) =>
                        setProbForm((prev) => ({
                          ...prev,
                          question_number: e.target.value.slice(0, 20),
                        }))
                      }
                      className="w-16 rounded-md bg-slate-950 border border-slate-600 focus:border-amber-400 focus:outline-none px-2 py-0.5 text-xs font-black text-center text-white"
                      title="메인 문항 번호 수정 (예: Q, 1, 2, 확인1, 도전2)"
                      placeholder="예: Q, 1"
                    />
                    <button
                      type="button"
                      onClick={() => setProbForm((prev) => ({ ...prev, question_number: "Q" }))}
                      className={`px-1.5 py-0.5 rounded text-[10px] font-black border transition ${
                        probForm.question_number.trim().toUpperCase() === "Q"
                          ? "bg-violet-500 text-white border-violet-400"
                          : "bg-slate-900 hover:bg-violet-950 text-violet-300 border-violet-500/50"
                      }`}
                      title="문항 번호 없는 문제는 'Q'로 지정"
                    >
                      Q
                    </button>
                    <span className="text-[11px] font-bold text-slate-300 ml-0.5">(서브</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={probForm.sub_num}
                      onChange={(e) => {
                        const digits = e.target.value.replace(/[^\d]/g, "").slice(0, 2);
                        setProbForm((prev) => ({
                          ...prev,
                          sub_num: digits === "0" ? "" : digits,
                        }));
                      }}
                      className="w-10 rounded-md bg-slate-950 border border-slate-600 focus:border-amber-400 focus:outline-none px-1 py-0.5 text-xs font-black text-center text-sky-300 placeholder:text-slate-600"
                      title="서브(소문항) 번호 수정 — (1), (2), (3)은 1, 2, 3 입력 / 단일 문항은 비움"
                      placeholder="없음"
                    />
                    <span className="text-[11px] font-bold text-slate-300">)</span>
                    {(["1", "2", "3"] as const).map((sn) => (
                      <button
                        key={sn}
                        type="button"
                        onClick={() => setProbForm((prev) => ({ ...prev, sub_num: sn }))}
                        className={`px-1 py-0.5 rounded text-[10px] font-black border transition ${
                          probForm.sub_num === sn
                            ? "bg-sky-500 text-slate-950 border-sky-300"
                            : "bg-slate-900 hover:bg-slate-700 text-sky-300 border-slate-600"
                        }`}
                        title={`서브 번호 (${sn})로 설정`}
                      >
                        ({sn})
                      </button>
                    ))}
                    {probForm.sub_num && (
                      <button
                        type="button"
                        onClick={() => setProbForm((prev) => ({ ...prev, sub_num: "" }))}
                        className="px-1 py-0.5 rounded text-[10px] font-black text-slate-400 hover:text-rose-300 hover:bg-white/10"
                        title="서브 번호 제거 (단일 문항으로 설정)"
                      >
                        ✕
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() =>
                        setProbForm((prev) => ({
                          ...prev,
                          checkbox_badge: !prev.checkbox_badge,
                          hide_badge: !prev.checkbox_badge ? false : prev.hide_badge,
                        }))
                      }
                      className={`ml-1 px-2 py-0.5 rounded-md text-[11px] font-black border transition ${
                        !probForm.hide_badge && probForm.checkbox_badge
                          ? "bg-teal-500 text-white border-teal-300 shadow-2xs"
                          : "bg-slate-900 hover:bg-slate-700 text-teal-200 border-slate-600"
                      }`}
                      title="내부 문항 번호(정렬·Q+ 매칭용)는 유지하면서 전자칠판 화면의 메인 번호 배지를 개념 확인 체크박스 모양으로 표시합니다."
                    >
                      {!probForm.hide_badge && probForm.checkbox_badge ? "☑️ 체크박스 표시중" : "☑️ 체크박스"}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setProbForm((prev) => ({ ...prev, hide_badge: !prev.hide_badge }))
                      }
                      className={`px-2 py-0.5 rounded-md text-[11px] font-black border transition ${
                        probForm.hide_badge
                          ? "bg-rose-500 text-white border-rose-300 shadow-2xs"
                          : "bg-slate-900 hover:bg-slate-700 text-slate-200 border-slate-600"
                      }`}
                      title="내부 문항 번호(정렬·Q+ 매칭용)는 유지하면서 전자칠판 화면에서만 메인 번호 배지(Q, 1 등)를 감춥니다."
                    >
                      {probForm.hide_badge ? "🚫 번호 숨김중" : "🙈 번호 숨김"}
                    </button>
                    {parsedFormSubNum > 0 && (
                      <button
                        type="button"
                        onClick={() =>
                          setProbForm((prev) => ({ ...prev, hide_sub_num: !prev.hide_sub_num }))
                        }
                        className={`px-2 py-0.5 rounded-md text-[11px] font-black border transition ${
                          probForm.hide_sub_num
                            ? "bg-rose-500 text-white border-rose-300 shadow-2xs"
                            : "bg-slate-900 hover:bg-slate-700 text-sky-200 border-slate-600"
                        }`}
                        title="전자칠판 화면에서 이 소문항의 (1), (2) 번호 표기를 감춥니다."
                      >
                        {probForm.hide_sub_num
                          ? `🚫 (${parsedFormSubNum})숨김중`
                          : `🙈 (${parsedFormSubNum})숨김`}
                      </button>
                    )}
                  </div>

                  {(() => {
                    const origSub = Number(editingProb.sub_num) || 0;
                    const posDiff =
                      parsedFormPageNum !== editingProb.page_number ||
                      cleanedFormQNum !== editingProb.question_number ||
                      parsedFormSubNum !== origSub;
                    const origLabel = `p.${editingProb.page_number} · ${editingProb.question_number}${origSub ? `(${origSub})` : ""}`;
                    const nextLabel = `p.${parsedFormPageNum} · ${cleanedFormQNum}${parsedFormSubNum ? `(${parsedFormSubNum})` : ""}`;
                    return posDiff ? (
                      <div className="inline-flex items-center gap-1.5">
                        <span className="px-2.5 py-1 rounded-lg bg-emerald-400 text-slate-950 text-xs font-black">
                          {origLabel} → {nextLabel}
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            setProbForm((prev) => ({
                              ...prev,
                              page_number: String(editingProb.page_number || 1),
                              question_number: String(editingProb.question_number || "1"),
                              sub_num: origSub > 0 ? String(origSub) : "",
                            }))
                          }
                          className="px-2 py-0.5 rounded-md bg-white/10 hover:bg-white/20 text-[11px] font-bold text-slate-200"
                          title="쪽·문항 번호를 원래 값으로 되돌립니다"
                        >
                          ↺ 번호 복원
                        </button>
                      </div>
                    ) : (
                      <span className="px-2 py-0.5 rounded-md bg-amber-400/20 text-amber-300 border border-amber-400/30 text-[11px] font-extrabold">
                        현재 {origLabel}
                      </span>
                    );
                  })()}

                  {/* 본문 속 (3) 과 서브번호 2 가 어긋난 경우 원클릭 동기화 도우미 */}
                  {(() => {
                    const origSub = Number(editingProb.sub_num) || 0;
                    if (
                      detectedSingleSubMarkerInText !== null &&
                      detectedSingleSubMarkerInText !== parsedFormSubNum &&
                      parsedFormSubNum === origSub
                    ) {
                      return (
                        <button
                          type="button"
                          onClick={() =>
                            setProbForm((prev) => ({
                              ...prev,
                              sub_num: String(detectedSingleSubMarkerInText),
                            }))
                          }
                          className="px-2.5 py-1 rounded-lg bg-amber-400 hover:bg-amber-300 text-slate-950 text-xs font-black shadow-xs"
                          title={`본문 텍스트에 (${detectedSingleSubMarkerInText})번이 적혀 있습니다. 클릭 시 서브 번호를 ${detectedSingleSubMarkerInText}으로 즉시 맞춥니다.`}
                        >
                          ⚡ 본문 ({detectedSingleSubMarkerInText})에 맞춰 서브={detectedSingleSubMarkerInText} 적용
                        </button>
                      );
                    }
                    if (
                      parsedFormSubNum > 0 &&
                      parsedFormSubNum !== origSub &&
                      detectedSingleSubMarkerInText !== null &&
                      detectedSingleSubMarkerInText === origSub
                    ) {
                      return (
                        <button
                          type="button"
                          onClick={() =>
                            setProbForm((prev) => ({
                              ...prev,
                              question: prev.question.replace(
                                new RegExp(`(^|\\n|\\s)\\(\\s*${origSub}\\s*\\)`),
                                `$1(${parsedFormSubNum})`
                              ),
                            }))
                          }
                          className="px-2.5 py-1 rounded-lg bg-sky-400 hover:bg-sky-300 text-slate-950 text-xs font-black shadow-xs"
                          title={`본문 텍스트 안의 (${origSub}) 표기도 (${parsedFormSubNum})으로 함께 바꿉니다.`}
                        >
                          ⚡ 본문 속 ({origSub})→({parsedFormSubNum})도 변경
                        </button>
                      );
                    }
                    return null;
                  })()}

                  {editingProb.learning_goal && (
                    <span className="px-2.5 py-1 rounded-full bg-[#8ca7b5] text-white text-xs font-extrabold">
                      {editingProb.learning_goal}
                    </span>
                  )}
                  <span className="text-xs font-black text-slate-200">전자칠판 문항 즉시 수정</span>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingProb(null)}
                  className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-bold shrink-0"
                >
                  ✕ 닫기
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                {/* 실시간 칠판 렌더링 미리보기 */}
                <div
                  id="board-edit-live-preview"
                  className="rounded-2xl border-2 border-indigo-200 bg-[#f4f7fb] p-4 space-y-2.5"
                >
                  <div className="flex items-center justify-between flex-wrap gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="text-[11px] font-black text-indigo-700">🖥️ 칠판 실시간 표시 미리보기</span>
                      <span
                        className={`px-2.5 py-0.5 rounded-lg text-xs font-black text-white ${
                          cleanedFormQNum.includes("확인") || cleanedFormQNum.includes("도전")
                            ? "bg-amber-500"
                            : "bg-[#1e3a8a]"
                        }`}
                      >
                        p.{parsedFormPageNum} · {cleanedFormQNum}
                        {parsedFormSubNum ? `(${parsedFormSubNum})` : ""}
                      </span>
                      {(() => {
                        const allText = `${probForm.inquiry_lead}\n${probForm.common_stem}\n${probForm.question}\n${probForm.question_2}`;
                        const anyRound = hasRoundBigBlanks(allText);
                        const anyWide = hasWideBigBlanks(allText);
                        if (!anyRound && !anyWide) return null;
                        if (anyRound && !anyWide) {
                          return (
                            <button
                              type="button"
                              onClick={() => batchConvertBigBlanksInAllFields("to_wide")}
                              className="px-2.5 py-0.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-black shadow-2xs"
                              title="이 문항 전체(본문·하단발문·공통발문)의 모든 둥근 큰 빈칸(▢)을 넓은 큰 빈칸([큰빈칸:2])으로 한 번에 변경합니다"
                            >
                              ⇄ 둥근→넓은 큰빈칸 일괄변경
                            </button>
                          );
                        }
                        if (!anyRound && anyWide) {
                          return (
                            <button
                              type="button"
                              onClick={() => batchConvertBigBlanksInAllFields("to_round")}
                              className="px-2.5 py-0.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-[11px] font-black shadow-2xs"
                              title="이 문항 전체(본문·하단발문·공통발문)의 모든 넓은 큰 빈칸([큰빈칸:2])을 둥근 큰 빈칸(▢)으로 한 번에 변경합니다"
                            >
                              ⇄ 넓은→둥근 큰빈칸 일괄변경
                            </button>
                          );
                        }
                        return (
                          <span className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={(e) => batchConvertBigBlanksInAllFields(e.shiftKey ? "swap" : "to_wide")}
                              className="px-2.5 py-0.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-black shadow-2xs"
                              title="문항 전체의 큰 빈칸을 모두 넓은 큰 빈칸([큰빈칸:2])으로 일괄 통일합니다 (Shift+클릭 시 ▢ ↔ 넓은 큰빈칸 맞교환)"
                            >
                              ⇄ 전체 넓은 큰빈칸으로
                            </button>
                            <button
                              type="button"
                              onClick={(e) => batchConvertBigBlanksInAllFields(e.shiftKey ? "swap" : "to_round")}
                              className="px-2.5 py-0.5 rounded-lg bg-violet-600 hover:bg-violet-700 text-white text-[11px] font-black shadow-2xs"
                              title="문항 전체의 큰 빈칸을 모두 둥근 큰 빈칸(▢)으로 일괄 통일합니다 (Shift+클릭 시 ▢ ↔ 넓은 큰빈칸 맞교환)"
                            >
                              ⇄ 전체 둥근 큰빈칸으로
                            </button>
                          </span>
                        );
                      })()}
                    </div>
                    {editingProb.content_locked && (
                      <span className="text-[11px] px-2 py-0.5 rounded bg-amber-100 text-amber-800 font-bold">
                        🔒 학생 이력 잠금 문항 (본문 수정 시 기존 이력은 보존하고 현재 교재용 개편본으로 자동 저장됩니다)
                      </span>
                    )}
                  </div>
                  {editingProb.learning_goal && isNumberedSubTopicText(editingProb.learning_goal) && (
                    <div className="inline-flex items-center rounded-full bg-[#8ca7b5] text-white text-sm font-extrabold overflow-hidden border border-[#7996a5]">
                      {(() => {
                        const m = editingProb.learning_goal.match(/^\s*(\d{1,2})\)\s+(.+)$/);
                        if (!m) return null;
                        return (
                          <>
                            <span className="pl-3 pr-2 py-0.5 font-black rounded-r-full border-r-2 border-white/95 bg-[#7d99a8]">
                              {m[1]}
                            </span>
                            <span className="px-3 py-0.5">{m[2]}</span>
                          </>
                        );
                      })()}
                    </div>
                  )}
                  <div className="bg-white rounded-xl p-3.5 border border-slate-200 space-y-2">
                    {probForm.inquiry_lead.trim() && (
                      <PreviewMathHtml
                        className="text-[20px] leading-[1.58] font-extrabold text-[#1a56db]"
                        html={renderBoardMathHtml(probForm.inquiry_lead, false)}
                      />
                    )}
                    {probForm.common_stem.trim() && (() => {
                      const modalTheme =
                        SERIES_THEMES[
                          detectSeriesTheme(
                            sourceMeta?.title || editingProb?.book_name,
                            sourceMeta?.canonical_key
                          )
                        ];
                      return (
                        <div className="flex items-baseline gap-2.5">
                          {probForm.hide_badge ? (
                            <span className="shrink-0 inline-flex items-center justify-center px-2 py-0.5 rounded-md bg-rose-100 text-rose-700 border border-rose-300 text-[11px] font-black">
                              🚫 번호 숨김
                            </span>
                          ) : probForm.checkbox_badge ? (
                            <span className="shrink-0 inline-flex items-center justify-center relative top-[3px]">
                              <ConceptCheckboxBadgeSvg
                                boxColor={modalTheme.checkboxBoxColor}
                                checkColor={modalTheme.checkboxCheckColor}
                                fillColor={modalTheme.checkboxFillColor}
                                size={24}
                              />
                            </span>
                          ) : (
                            <span className="shrink-0 inline-flex items-center justify-center min-w-[2.1rem] px-2.5 py-0.5 rounded-lg bg-slate-800 text-white text-[15px] font-extrabold">
                              {probForm.question_number.trim() || "Q"}
                            </span>
                          )}
                          <PreviewMathHtml
                            className="text-[21px] leading-[1.6] font-bold text-slate-900"
                            html={renderBoardMathHtml(probForm.common_stem, false)}
                          />
                        </div>
                      );
                    })()}
                    {!probForm.common_stem.trim() && (probForm.hide_badge || probForm.checkbox_badge) && (
                      <div>
                        {probForm.hide_badge ? (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-md bg-rose-100 text-rose-700 border border-rose-300 text-[11px] font-black">
                            🚫 칠판에서 메인 문항번호({probForm.question_number.trim() || "Q"}) 숨김 적용됨
                          </span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-md bg-teal-50 text-teal-800 border border-teal-300 text-[11px] font-black">
                            ☑️ 칠판에서 메인 문항번호({probForm.question_number.trim() || "Q"}) → 개념 확인 체크박스 표시
                          </span>
                        )}
                      </div>
                    )}
                    {(!editingCommonStemGroup || Boolean(probForm.question.trim())) && (
                      <PreviewMathHtml
                        className={`text-[21px] leading-[1.6] font-bold text-slate-800 ${
                          probForm.common_stem.trim() ? "pl-3 border-l-2 border-slate-200" : ""
                        }`}
                        html={renderBoardMathHtml(probForm.question, false)}
                      />
                    )}
                  </div>
                  {(probForm.image_url || probForm.image_2_url) && (
                    <div className="bg-white rounded-xl p-3 border border-slate-200 space-y-1.5">
                      {/\[서브번호표시\]/.test(probForm.question) && parsedFormSubNum > 0 && (
                        <div className="text-[19px] font-bold text-slate-800">({parsedFormSubNum})</div>
                      )}
                      <div className="flex flex-wrap items-start gap-3">
                        {[probForm.image_url, probForm.image_2_url].filter(Boolean).map((u) => (
                          <SmartCropImg key={u} src={u} scale={0.95} maxHeightVh={28} className="rounded-lg border p-1.5" />
                        ))}
                      </div>
                    </div>
                  )}
                  {probForm.question_2.trim() && (
                    <PreviewMathHtml
                      className="text-[19px] leading-[1.62] font-semibold text-slate-800 bg-white rounded-xl p-3.5 border border-indigo-200"
                      html={renderBoardMathHtml(probForm.question_2, false)}
                    />
                  )}
                </div>

                {/* 상단 파란 대표발문(LEARNING_GOAL / 공통 탐구 학습목표) 편집 */}
                {(showInquiryLeadField || editingLinkedGoalNps.length > 0 || Boolean(probForm.inquiry_lead.trim())) && (
                  <div className="rounded-xl border border-sky-300 bg-sky-50/70 p-3 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="text-xs font-black text-[#1a56db]">
                        상단 파란 대표발문 / 공통 학습목표 (모든 서브문항 최상단에 파란색으로 표시)
                      </label>
                      <div className="flex flex-wrap items-center gap-1">
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => toggleExtraBoldInField("inquiry_lead", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-slate-800 hover:bg-slate-900 text-white border border-slate-900 text-[11px] font-black"
                          title="선택한 글자·식·기호를 더 두꺼운 Extra-Bold([굵게:...])로 강조/해제합니다 (Shift+클릭 시 동일 글자 전체 적용)"
                        >
                          𝐁 굵게
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => toggleImageAlignInField("inquiry_lead")}
                          className="px-2 py-0.5 rounded-md bg-cyan-50 hover:bg-cyan-100 text-cyan-900 border border-cyan-300 text-[11px] font-black"
                          title="선택한 텍스트나 현재 줄을 이미지와 동일한 위치(좌측 70% 영역 중앙 = 35% 중심축)로 정렬하거나 해제합니다 ([가운데:...])"
                        >
                          ↔ 이미지위치 정렬
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[색칠:", "]", "5", "inquiry_lead", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-orange-100 hover:bg-orange-200 text-orange-900 border border-orange-300 text-[11px] font-black"
                        >
                          🖍️ 주황 색칠
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[주황글자:", "]", "★", "inquiry_lead", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-orange-50 hover:bg-orange-100 text-[#ea580c] border border-orange-300 text-[11px] font-black"
                          title="선택한 글자·기호를 주황색으로 변경 (Shift+클릭 시 동일 기호 전체 변경)"
                        >
                          🟠 주황
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[빨강:", "]", "★", "inquiry_lead", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-black"
                          title="선택한 글자·기호를 빨간색으로 변경 (Shift+클릭 시 동일 기호 전체 변경)"
                        >
                          🔴 빨강
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[보라:", "]", "♥", "inquiry_lead", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-[11px] font-black"
                          title="선택한 글자·기호를 보라색으로 변경 (Shift+클릭 시 동일 기호 전체 변경)"
                        >
                          🟣 보라
                        </button>
                        <button
                          type="button"
                          onClick={() => wrapInquiryLeadSelection("", "", "□")}
                          className="px-2 py-0.5 rounded-md bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 text-[11px] font-black"
                        >
                          □ 작은빈칸
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertOrConvertBlankInField("inquiry_lead", "▢")}
                          className="px-2 py-0.5 rounded-md bg-violet-100 hover:bg-violet-200 text-violet-900 border border-violet-300 text-[11px] font-black"
                        >
                          ▢ 둥근 큰빈칸
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertOrConvertBlankInField("inquiry_lead", "[큰빈칸:2]")}
                          className="px-2 py-0.5 rounded-md bg-violet-50 hover:bg-violet-100 text-violet-800 border border-violet-200 text-[11px] font-black"
                          title="가로로 넓은 둥근 큰 빈칸([큰빈칸:2]) 삽입"
                        >
                          ▭ 넓은 큰빈칸
                        </button>
                        {renderFieldBigBlankBatchButtons("inquiry_lead", true)}
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertInlineSymbolOrMiniImage("inquiry_lead", "[각도]")}
                          className="px-2 py-0.5 rounded-md bg-[#eceaf6] hover:bg-[#dedaf0] text-[#4c4675] border border-[#b8b2d8] text-[11px] font-black"
                          title="보라색 부채꼴 [각도] 기호 삽입 ('□로 표시한 각도'의 □ 자동 교체)"
                        >
                          📐 [각도]
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertInlineSymbolOrMiniImage("inquiry_lead", "[각도2]")}
                          className="px-2 py-0.5 rounded-md bg-rose-50 hover:bg-rose-100 text-[#b10242] border border-rose-300 text-[11px] font-black"
                          title="빨간색 곡선 양방향 화살표 [각도2] 기호 삽입 ('□로 표시한 각도'의 □ 자동 교체)"
                        >
                          🏹 [각도2]
                        </button>
                        {probForm.inquiry_lead.trim() && (
                          <button
                            type="button"
                            onClick={() => setProbForm((prev) => ({ ...prev, inquiry_lead: "" }))}
                            className="px-2 py-0.5 rounded-md bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-extrabold"
                            title="상단 파란 대표발문을 비우고 저장하면 칠판에서 즉시 숨겨집니다"
                          >
                            🗑️ 대표발문 제거(숨김)
                          </button>
                        )}
                      </div>
                    </div>
                    <textarea
                      ref={inquiryLeadTextareaRef}
                      rows={2}
                      value={probForm.inquiry_lead}
                      onChange={(e) => setProbForm((prev) => ({ ...prev, inquiry_lead: e.target.value }))}
                      className="w-full rounded-xl border border-sky-300 bg-white px-3.5 py-2 text-sm font-bold text-[#1a56db] focus:outline-none focus:ring-2 focus:ring-sky-500"
                      placeholder="문항 상단에 파란색으로 표시할 대표 탐구 발문 (비우고 저장하면 칠판에서 숨겨집니다)"
                    />
                  </div>
                )}

                {/* 다중 서브문항(Q(1),(2) 또는 1(1),(2)) 전용: 번호(Q / 1) 오른쪽 검은색 상단 공통발문 편집 */}
                {(Boolean(editingCommonStemGroup) || Boolean(probForm.common_stem.trim())) && (
                  <div className="rounded-xl border-2 border-slate-800/20 bg-slate-100/80 p-3 space-y-1.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <label className="text-xs font-black text-slate-900">
                          📌 상단 공통발문 ({probForm.question_number.trim() || "Q"} 오른쪽 · 검은 글씨 — 서브문항{" "}
                          {editingCommonStemGroup?.memberCount || 2}개 전체 적용)
                        </label>
                        {!probForm.common_stem.trim() && Boolean(probForm.question.trim()) && (
                          <button
                            type="button"
                            onClick={() => {
                              const rawQ = probForm.question.trim();
                              const sNum = parsedFormSubNum || 1;
                              const markerRe = new RegExp(
                                `(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\])`
                              );
                              const m = markerRe.exec(rawQ);
                              if (m && m.index > 0) {
                                const cut = m.index + (m[0].length - m[1].length);
                                setProbForm((prev) => ({
                                  ...prev,
                                  common_stem: rawQ.slice(0, cut).trim(),
                                  question: rawQ.slice(cut).trim(),
                                }));
                              } else {
                                setProbForm((prev) => ({
                                  ...prev,
                                  common_stem: rawQ,
                                  question: "",
                                }));
                              }
                              setTimeout(() => commonStemTextareaRef.current?.focus(), 20);
                            }}
                            className="px-2.5 py-0.5 rounded-md bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-black shadow-2xs"
                            title="아래 1번 소문항 칸에 적힌 문장을 상단 Q(번호) 오른쪽 검은색 공통발문으로 바로 올립니다."
                          >
                            ⬆️ 아래 1번 텍스트를 상단 공통발문으로 올리기
                          </button>
                        )}
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => toggleExtraBoldInField("common_stem", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-slate-800 hover:bg-slate-900 text-white border border-slate-900 text-[11px] font-black"
                        >
                          𝐁 굵게
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => toggleImageAlignInField("common_stem")}
                          className="px-2 py-0.5 rounded-md bg-cyan-50 hover:bg-cyan-100 text-cyan-900 border border-cyan-300 text-[11px] font-black"
                          title="선택한 텍스트나 현재 줄을 이미지와 동일한 위치(좌측 70% 영역 중앙 = 35% 중심축)로 정렬하거나 해제합니다 ([가운데:...])"
                        >
                          ↔ 이미지위치 정렬
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[색칠:", "]", "5", "common_stem", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-orange-100 hover:bg-orange-200 text-orange-900 border border-orange-300 text-[11px] font-black"
                        >
                          🖍️ 주황 색칠
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[노랑:", "]", "5", "common_stem", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-yellow-100 hover:bg-yellow-200 text-yellow-900 border border-yellow-300 text-[11px] font-black"
                        >
                          💛 노랑 형광
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[주황글자:", "]", "★", "common_stem", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-orange-50 hover:bg-orange-100 text-[#ea580c] border border-orange-300 text-[11px] font-black"
                        >
                          🟠 주황
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[빨강:", "]", "★", "common_stem", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-black"
                        >
                          🔴 빨강
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[파랑:", "]", "★", "common_stem", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-[11px] font-black"
                        >
                          🔵 파랑
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[초록:", "]", "★", "common_stem", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-[11px] font-black"
                        >
                          🟢 초록
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => wrapQuestionSelection("[보라:", "]", "♥", "common_stem", e.shiftKey)}
                          className="px-2 py-0.5 rounded-md bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-[11px] font-black"
                        >
                          🟣 보라
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertOrConvertBlankInField("common_stem", "□")}
                          className="px-2 py-0.5 rounded-md bg-white hover:bg-slate-100 text-slate-800 border border-slate-300 text-[11px] font-black"
                        >
                          ⬜ 작은빈칸(□)
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertOrConvertBlankInField("common_stem", "▢")}
                          className="px-2 py-0.5 rounded-md bg-violet-100 hover:bg-violet-200 text-violet-900 border border-violet-300 text-[11px] font-black"
                        >
                          ▢ 둥근 큰빈칸
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertOrConvertBlankInField("common_stem", "[큰빈칸:2]")}
                          className="px-2 py-0.5 rounded-md bg-violet-50 hover:bg-violet-100 text-violet-800 border border-violet-200 text-[11px] font-black"
                          title="두세 자리 수·각도 등을 쓰기 편한 가로로 넓은 둥근 큰 빈칸([큰빈칸:2]) 삽입"
                        >
                          ▭ 넓은 큰빈칸
                        </button>
                        {renderFieldBigBlankBatchButtons("common_stem", true)}
                        {hasConvertibleSmallBlanks(probForm.common_stem) && (
                          <button
                            type="button"
                            onClick={() => convertAnswerSmallBlanksToBig("common_stem")}
                            className="px-2 py-0.5 rounded-md bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 text-[11px] font-black"
                            title="'□ 안에' 안내문은 유지하고 답안 필기용 □ / \square 는 ▢로, \boxed{\phantom{000}} 이상은 넓은 큰빈칸([큰빈칸:2])으로 일괄 변환합니다"
                          >
                            🔄 □→▢ 변환
                          </button>
                        )}
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertOrConvertDfracInField("common_stem")}
                          className="px-2 py-0.5 rounded-md bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 text-[11px] font-black"
                        >
                          ➗ 분수(\dfrac)
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertInlineSymbolOrMiniImage("common_stem", "[각도]")}
                          className="px-2 py-0.5 rounded-md bg-[#eceaf6] hover:bg-[#dedaf0] text-[#4c4675] border border-[#b8b2d8] text-[11px] font-black"
                        >
                          📐 [각도]
                        </button>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => insertInlineSymbolOrMiniImage("common_stem", "[각도2]")}
                          className="px-2 py-0.5 rounded-md bg-rose-50 hover:bg-rose-100 text-[#b10242] border border-rose-300 text-[11px] font-black"
                        >
                          🏹 [각도2]
                        </button>
                        <label
                          onMouseDown={(e) => e.stopPropagation()}
                          className="cursor-pointer px-2 py-0.5 rounded-md bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-800 border border-fuchsia-200 text-[11px] font-black"
                          title="기호·도형 이미지 파일을 상단 공통발문 커서 위치에 인라인 미니그림으로 삽입합니다"
                        >
                          {editUploadingSlot === "inline_cs" ? "업로드 중..." : "🖼️ 미니그림"}
                          <input
                            type="file"
                            accept="image/*"
                            className="hidden"
                            onChange={(e) => {
                              const f = e.target.files?.[0];
                              const el = commonStemTextareaRef.current;
                              const savedRange = el
                                ? {
                                    start: el.selectionStart ?? probForm.common_stem.length,
                                    end: el.selectionEnd ?? probForm.common_stem.length,
                                    hasSelection: (el.selectionStart ?? 0) < (el.selectionEnd ?? 0),
                                  }
                                : undefined;
                              if (f) void uploadInlineMiniImageBlob(f, "common_stem", savedRange);
                              e.currentTarget.value = "";
                            }}
                          />
                        </label>
                        <button
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          disabled={editUploadingSlot === "inline_cs"}
                          onClick={() => void pasteClipboardAsInlineMiniImage("common_stem")}
                          className="px-2 py-0.5 rounded-md bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-800 border border-fuchsia-200 text-[11px] font-black disabled:opacity-50"
                        >
                          📋 캡처→미니그림
                        </button>
                        {probForm.common_stem.trim() && (
                          <button
                            type="button"
                            onClick={() => setProbForm((prev) => ({ ...prev, common_stem: "" }))}
                            className="px-2 py-0.5 rounded-md bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-extrabold"
                            title="상단 검은 공통발문을 비우고 저장하면 모든 형제 서브문항에서 공통발문이 제거됩니다"
                          >
                            🗑️ 공통발문 비우기
                          </button>
                        )}
                      </div>
                    </div>
                    <textarea
                      ref={commonStemTextareaRef}
                      rows={2}
                      value={probForm.common_stem}
                      onChange={(e) => setProbForm((prev) => ({ ...prev, common_stem: e.target.value }))}
                      className="w-full rounded-xl border border-slate-300 bg-white px-3.5 py-2 text-sm font-bold text-slate-900 focus:outline-none focus:ring-2 focus:ring-slate-700"
                      placeholder={`${probForm.question_number.trim() || "Q"} 배지 오른쪽에 검은색 본문 글씨로 표시할 공통 발문을 입력하세요 (저장 시 모든 서브문항에 자동 동기화)`}
                    />
                  </div>
                )}

                {/* 본문 텍스트 + 원클릭 색칠/형광펜 도구 */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <label className="text-xs font-black text-slate-700">
                        {editingCommonStemGroup
                          ? `1. 서브 (${parsedFormSubNum || 1})번 개별 상단 텍스트 (그림 위 소문항 문장 — 그림 아래에만 문장이 있으면 비워두세요)`
                          : "1. 문제 텍스트 (숫자나 글자를 드래그 선택한 뒤 아래 색칠 버튼을 누르세요)"}
                      </label>
                      {!showInquiryLeadField && editingLinkedGoalNps.length === 0 && !probForm.inquiry_lead.trim() && (
                        <button
                          type="button"
                          onClick={() => setShowInquiryLeadField(true)}
                          className="px-2 py-0.5 rounded-md bg-sky-50 hover:bg-sky-100 text-[#1a56db] border border-sky-200 text-[11px] font-extrabold"
                        >
                          ➕ 상단 파란 대표발문 추가
                        </button>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => toggleExtraBoldInField("question", e.shiftKey)}
                        className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-900 text-white border border-slate-900 text-xs font-black"
                        title="선택한 텍스트·기호·수식을 기본 본문보다 확실히 더 두꺼운 Extra-Bold([굵게:...] 또는 **...**)로 강조하거나 해제합니다 (색상 태그와 중첩 가능, Shift+클릭 시 같은 단어·기호 전체 적용)"
                      >
                        𝐁 굵게
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggleImageAlignInField("question")}
                        className="px-2.5 py-1 rounded-lg bg-cyan-50 hover:bg-cyan-100 text-cyan-900 border border-cyan-300 text-xs font-black"
                        title="선택한 식·문장(드래그 없이 누르면 현재 줄 또는 마지막 식 줄)을 이미지와 동일한 방식(좌측 70% 영역 중앙 = 35% 중심축, 폭 초과 시 좌측 시작)으로 정렬하거나 해제합니다 ([가운데:...])"
                      >
                        ↔ 이미지위치 정렬
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[색칠:", "]", "5", "question", e.shiftKey)}
                        className="px-2.5 py-1 rounded-lg bg-orange-100 hover:bg-orange-200 text-orange-900 border border-orange-300 text-xs font-black"
                        title="선택한 글자에 원본 교재와 같은 주황색 배경 색칠 박스를 입힙니다 ([색칠:5])"
                      >
                        🖍️ 주황 색칠
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[노랑:", "]", "5", "question", e.shiftKey)}
                        className="px-2.5 py-1 rounded-lg bg-yellow-100 hover:bg-yellow-200 text-yellow-900 border border-yellow-300 text-xs font-black"
                        title="선택한 글자에 노란색 형광 배경을 입힙니다 ([노랑:...])"
                      >
                        💛 노랑 형광
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[주황글자:", "]", "★", "question", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-orange-50 hover:bg-orange-100 text-[#ea580c] border border-orange-300 text-xs font-black"
                        title="글자·기호 색을 주황색([주황글자:★])으로 변경합니다 (Shift+클릭 시 문항 내 같은 기호 전체 일괄 변경, $...$ 수식 내부도 지원)"
                      >
                        🟠 주황
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[빨강:", "]", "★", "question", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-black"
                        title="글자·기호 색을 빨간색([빨강:...])으로 변경합니다 (Shift+클릭 시 같은 기호 전체 일괄 변경)"
                      >
                        🔴 빨강
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[파랑:", "]", "★", "question", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-black"
                        title="글자·기호 색을 파란색([파랑:...])으로 변경합니다 (Shift+클릭 시 같은 기호 전체 일괄 변경)"
                      >
                        🔵 파랑
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[초록:", "]", "★", "question", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-black"
                        title="글자·기호 색을 초록색([초록:...])으로 변경합니다 (Shift+클릭 시 같은 기호 전체 일괄 변경)"
                      >
                        🟢 초록
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[보라:", "]", "♥", "question", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-xs font-black"
                        title="글자·기호 색을 보라색([보라:♥])으로 변경합니다 (Shift+클릭 시 같은 기호 전체 일괄 변경)"
                      >
                        🟣 보라
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[분홍:", "]", "♥", "question", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-pink-50 hover:bg-pink-100 text-pink-700 border border-pink-200 text-xs font-black"
                        title="글자·기호 색을 분홍색([분홍:...])으로 변경합니다 (Shift+클릭 시 같은 기호 전체 일괄 변경)"
                      >
                        🩷 분홍
                      </button>
                      <label
                        onMouseDown={(e) => captureColorSelection("question", e.shiftKey)}
                        className="cursor-pointer inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 text-xs font-black"
                        title="원하는 색상을 직접 골라 글자·기호 색([#RRGGBB:...])을 지정합니다 (Shift+클릭 후 선택 시 같은 기호 전체 일괄 변경)"
                      >
                        🎨 자유색
                        <input
                          type="color"
                          defaultValue="#f7941d"
                          className="w-4 h-4 p-0 border-0 bg-transparent cursor-pointer"
                          onChange={(e) => {
                            const hex = e.target.value;
                            const saved =
                              savedColorSelRef.current?.field === "question" ? savedColorSelRef.current : null;
                            wrapQuestionSelection(
                              `[${hex}:`,
                              "]",
                              "★",
                              "question",
                              Boolean(saved?.shiftKey),
                              saved ? { start: saved.start, end: saved.end } : null
                            );
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => insertOrConvertBlankInField("question", "▫", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-white hover:bg-slate-100 text-slate-800 border border-slate-400 text-xs font-black"
                        title="검은 네모(■)와 1:1로 크기가 같은 정사각형 빈 네모 기호(▫ / [빈네모]) 삽입 (기존 □ 드래그 후 클릭 시 기호로 변환, Shift+클릭 시 문장 내 □ 전체를 ▫로 변환)"
                      >
                        ▫ 빈네모 기호
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertBlankInField("question", "■")}
                        className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-900 text-white border border-slate-900 text-xs font-black"
                        title="빈 네모 기호(▫)와 1:1로 크기가 같은 정사각형 검은 네모 기호(■) 삽입"
                      >
                        ▪ 검은네모(■)
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertBlankInField("question", "□")}
                        className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 text-xs font-black"
                        title="문장 안내용 작은 네모 빈칸(□) 삽입 (선택 영역에 큰 빈칸 ▢가 있으면 작은 □로 변환)"
                      >
                        ⬜ 작은빈칸(□)
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertBlankInField("question", "▢")}
                        className="px-2.5 py-1 rounded-lg bg-violet-100 hover:bg-violet-200 text-violet-900 border border-violet-300 text-xs font-black"
                        title="칠판 필기용 모서리가 둥근 큰 네모 빈칸(▢) 삽입 (기존 □ 구간을 드래그 선택 후 누르면 큰 빈칸으로 변환)"
                      >
                        ▢ 둥근 큰빈칸
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertBlankInField("question", "[큰빈칸:2]")}
                        className="px-2 py-1 rounded-lg bg-violet-50 hover:bg-violet-100 text-violet-800 border border-violet-200 text-xs font-black"
                        title="두세 자리 수·각도 등을 쓰기 편한 가로로 넓은 둥근 큰 빈칸([큰빈칸:2]) 삽입 (:3, :4로 폭 조절 가능)"
                      >
                        ▭ 넓은 큰빈칸
                      </button>
                      {renderFieldBigBlankBatchButtons("question", false)}
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertDfracInField("question")}
                        className="px-2 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 text-xs font-black"
                        title="큰 분수($\dfrac{}{}$)를 커서 위치에 삽입합니다 ('3/4' 드래그 후 클릭 시 $\dfrac{3}{4}$로 자동 변환)"
                      >
                        ➗ 분수(\dfrac)
                      </button>
                      {hasConvertibleSmallBlanksInQ1 && (
                        <button
                          type="button"
                          onClick={() => convertAnswerSmallBlanksToBig("question")}
                          className="px-2 py-1 rounded-lg bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 text-xs font-black"
                          title="'□ 안에' 안내문은 유지하고 답안 필기용 □ / \square 는 둥근 큰 빈칸(▢)으로, \boxed{\phantom{000}} 이상은 넓은 큰빈칸([큰빈칸:2])으로 일괄 변환합니다"
                        >
                          🔄 □→▢ 변환
                        </button>
                      )}
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertInlineSymbolOrMiniImage("question", "[각도]")}
                        className="px-2.5 py-1 rounded-lg bg-[#eceaf6] hover:bg-[#dedaf0] text-[#4c4675] border border-[#b8b2d8] text-xs font-black"
                        title="원본 교재의 보라색 부채꼴 [각도] 기호를 삽입합니다 ('□로 표시한 각도' 문장에서 누르면 □를 [각도]로 자동 교체! [각도:분홍], [각도:파랑], [각도:선]도 지원)"
                      >
                        📐 [각도] 기호
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertInlineSymbolOrMiniImage("question", "[각도2]")}
                        className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-[#b10242] border border-rose-300 text-xs font-black"
                        title="원본 교재의 빨간색 곡선 양방향 화살표 [각도2] 기호를 삽입합니다 ('□로 표시한 각도' 문장에서 누르면 □를 [각도2]로 자동 교체!)"
                      >
                        🏹 [각도2] 빨간호
                      </button>
                      <label
                        onMouseDown={(e) => e.stopPropagation()}
                        className="cursor-pointer px-2 py-1 rounded-lg bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-800 border border-fuchsia-200 text-xs font-black"
                        title="작게 잘라낸 기호·도형 이미지 파일을 문장 속 커서 위치(또는 선택한 □ 자리)에 인라인 미니그림으로 삽입합니다 ([미니그림:1.5:URL]로 크기 조절 가능)"
                      >
                        {editUploadingSlot === "inline_q1" ? "업로드 중..." : "🖼️ 미니그림"}
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            const el = questionTextareaRef.current;
                            const savedRange = el
                              ? {
                                  start: el.selectionStart ?? probForm.question.length,
                                  end: el.selectionEnd ?? probForm.question.length,
                                  hasSelection: (el.selectionStart ?? 0) < (el.selectionEnd ?? 0),
                                }
                              : undefined;
                            if (f) void uploadInlineMiniImageBlob(f, "question", savedRange);
                            e.currentTarget.value = "";
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        disabled={editUploadingSlot === "inline_q1"}
                        onClick={() => void pasteClipboardAsInlineMiniImage("question")}
                        className="px-2 py-1 rounded-lg bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-800 border border-fuchsia-200 text-xs font-black disabled:opacity-50"
                        title="방금 캡처(Win+Shift+S)한 클립보드 이미지를 문장 속 커서 위치(또는 '□로 표시한' 자리)에 인라인 미니그림으로 바로 넣습니다"
                      >
                        📋 캡처→미니그림
                      </button>
                      <button
                        type="button"
                        onClick={() => insertGuideLineInField("question", "___")}
                        className="px-2.5 py-1 rounded-lg bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-300 text-xs font-black"
                        title="배지 없이 점선 언더라인만 있는 필기 줄(___)을 한 줄 추가합니다 (연속 클릭 시 여러 줄 추가)"
                      >
                        ➖ 언더라인 줄(___)
                      </button>
                      <button
                        type="button"
                        onClick={() => applyThreeLineSolutionPreset("question")}
                        className="px-2 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 text-xs font-black"
                        title="[풀이] + 추가 언더라인 2줄(총 3줄) + [답] 세트를 한 번에 넣습니다"
                      >
                        📝 풀이 3줄+답
                      </button>
                      {canMoveTrailingGuidesToQuestion2 && (
                        <button
                          type="button"
                          onClick={moveTrailingGuidesToQuestion2}
                          className="px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-300 text-xs font-black"
                          title="본문 끝에 붙어 있는 [풀이]·[답]·언더라인 줄을 그림 아래(3. 하단 추가 발문)로 이동합니다"
                        >
                          ⬇️ 풀이·답란 그림 아래로
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => clearColorHighlightInSelection("question")}
                        className="px-2 py-1 rounded-lg bg-white hover:bg-slate-100 text-slate-500 border border-slate-200 text-xs font-bold"
                        title="선택한 영역(또는 전체)의 글자색·형광 색칠 태그를 모두 해제합니다"
                      >
                        색칠 해제
                      </button>
                    </div>
                  </div>
                  <textarea
                    ref={questionTextareaRef}
                    rows={3}
                    value={probForm.question}
                    onChange={(e) => setProbForm((prev) => ({ ...prev, question: e.target.value }))}
                    className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-semibold text-slate-800 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    placeholder="예: 색칠한 숫자가 나타내는 값을 쓰세요. (1) 16[색칠:5]9032487000000"
                  />
                </div>

                {/* 그림 첨부 & 중복 소문항 텍스트 원클릭 숨김 */}
                <div className="rounded-xl border border-slate-200 bg-slate-50 p-3.5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-black text-slate-700">
                      2. 문제 이미지 (캡처 후 이 창에서 바로 <kbd className="px-1.5 py-0.5 rounded bg-white border text-[11px]">Ctrl+V</kbd> 붙여넣기 가능)
                    </span>
                    {(probForm.image_url || probForm.image_2_url) && (
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() =>
                            setProbForm((prev) => ({
                              ...prev,
                              image_url: prev.image_2_url,
                              image_2_url: prev.image_url,
                              image_box: prev.image_2_box,
                              image_2_box: prev.image_box,
                            }))
                          }
                          className="px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-xs font-extrabold"
                          title="현재 문항 안에서 메인 이미지(image_url)와 보조 이미지(image_2_url) 순서를 서로 바꿉니다."
                        >
                          ⇄ 메인↔보조 교체
                        </button>
                        <button
                          type="button"
                          onClick={moveDuplicateSubTextToVisualDesc}
                          className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-xs"
                          title="잘라 넣은 그림 안에 이미 소문항 숫자/수식이 들어 있을 때, 중복되는 본문 텍스트를 화면에서 숨기고 AI 쌍둥이 생성 참고용(visual_desc)으로 자동 이동합니다."
                        >
                          🖼️ 그림만 표시 (중복 소문항 텍스트 숨김)
                        </button>
                        {parsedFormSubNum > 0 && (
                          <button
                            type="button"
                            onClick={() =>
                              setProbForm((prev) => {
                                const hasFlag = /\[서브번호표시\]/.test(prev.question);
                                const cleaned = prev.question.replace(/\s*\[서브번호표시\]\s*/g, " ").trim();
                                return {
                                  ...prev,
                                  question: hasFlag ? cleaned : `${cleaned} [서브번호표시]`,
                                };
                              })
                            }
                            className={`px-2.5 py-1 rounded-lg border text-xs font-extrabold transition ${
                              /\[서브번호표시\]/.test(probForm.question)
                                ? "bg-sky-600 hover:bg-sky-700 text-white border-sky-600"
                                : "bg-white hover:bg-slate-100 text-slate-600 border-slate-300"
                            }`}
                            title="기본적으로 그림 안에 (1), (2)가 있으면 칠판에 중복 서브번호를 띄우지 않습니다. 그림에 번호가 없을 때만 이 버튼을 눌러 그림 위에 서브번호를 표시할 수 있습니다."
                          >
                            {/\[서브번호표시\]/.test(probForm.question)
                              ? `🔢 그림 위 (${parsedFormSubNum}) 표시 중 ✕`
                              : `🔢 그림 위 (${parsedFormSubNum}) 표시`}
                          </button>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {(
                      [
                        ["img1", "메인 이미지 (image_url)", "image_url", "image_box"],
                        ["img2", "보조 이미지 (image_2_url)", "image_2_url", "image_2_box"],
                      ] as const
                    ).map(([slot, label, fieldKey, boxKey]) => {
                      const curUrl = probForm[fieldKey];
                      const curBox = probForm[boxKey];
                      const isRetargetOpen = pdfRetargetSlot === slot;
                      const siblingsForFormQ = editingProb
                        ? problems.filter(
                            (other) =>
                              other.question_id !== editingProb.question_id &&
                              other.page_number === parsedFormPageNum &&
                              other.question_number === cleanedFormQNum
                          )
                        : [];
                      const isSharedSlot =
                        editingProb && curUrl
                          ? isSlotSharedStemOnPage(
                              {
                                ...editingProb,
                                page_number: parsedFormPageNum,
                                question_number: cleanedFormQNum,
                                image_url: probForm.image_url || null,
                                image_2_url: probForm.image_2_url || null,
                                image_box: probForm.image_box,
                                image_2_box: probForm.image_2_box,
                              },
                              slot,
                              problems
                            )
                          : false;
                      return (
                        <div key={slot} className="rounded-xl bg-white border border-slate-200 p-3 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-1.5">
                            <span className="text-xs font-extrabold text-slate-600 flex items-center gap-1.5">
                              {label}
                              {isSharedSlot ? (
                                <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-800 text-[10px] font-black">
                                  공통발문 그림
                                </span>
                              ) : curUrl && siblingsForFormQ.length > 0 ? (
                                <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-black">
                                  개별 소문항 그림
                                </span>
                              ) : null}
                            </span>
                            <div className="flex flex-wrap items-center gap-1.5">
                              {curUrl && editingProb && (siblingsForFormQ.length > 0 || parsedFormSubNum > 0) && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setProbForm((prev) => ({
                                      ...prev,
                                      [boxKey]: isSharedSlot
                                        ? {
                                            ...(curBox || {}),
                                            is_shared_stem: false,
                                            user_detached_shared: true,
                                            user_promoted_shared: false,
                                          }
                                        : {
                                            ...(curBox || {}),
                                            is_shared_stem: true,
                                            user_detached_shared: false,
                                            user_promoted_shared: true,
                                          },
                                    }))
                                  }
                                  className={`px-2 py-1 rounded-lg border text-[11px] font-black transition ${
                                    isSharedSlot
                                      ? "bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300"
                                      : "bg-violet-50 hover:bg-violet-100 text-violet-800 border-violet-200"
                                  }`}
                                  title={
                                    isSharedSlot
                                      ? "공통발문 영역에 떠 있는 그림을 이 소문항 카드 안의 개별 그림으로 내려 넣습니다."
                                      : "이 그림을 소문항 박스 위 상단 공통발문 대표 그림으로 올려 표시합니다."
                                  }
                                >
                                  {isSharedSlot ? "⤵️ 개별 소문항 그림으로 전환" : "⤴️ 공통발문 그림으로 전환"}
                                </button>
                              )}
                              {curUrl && editingProb && !isSharedSlot && (
                                <button
                                  type="button"
                                  disabled={editSaving}
                                  onClick={() => void extractProblemImageToConceptNote(slot)}
                                  className="px-2 py-1 rounded-lg border bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border-emerald-200 text-[11px] font-black transition disabled:opacity-50"
                                  title="문항 아래에 잘못 붙어 들어간 개념 설명 박스 이미지를 이 문항에서 떼어내 독립된 '개념 노트(핵심 개념 정리)' 카드로 분리합니다."
                                >
                                  📘 개념 노트로 분리
                                </button>
                              )}
                              {curUrl && editingProb && problems.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => openImageMoveBar(editingProb, curUrl, slot, true)}
                                  className={`px-2 py-1 rounded-lg border text-[11px] font-black transition ${
                                    movingImgState?.inModal && movingImgState?.sourceSlot === slot
                                      ? "bg-sky-600 text-white border-sky-600"
                                      : "bg-sky-50 hover:bg-sky-100 text-sky-800 border-sky-200"
                                  }`}
                                  title="이 슬롯의 그림을 같은 쪽 또는 다른 쪽의 문항/소문항 번호에 메인·보조 이미지로 붙이거나 이동·맞교환합니다."
                                >
                                  📋 다른 번호에 붙이기·이동
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => setPdfRetargetSlot((prev) => (prev === slot ? "" : slot))}
                                className={`px-2.5 py-1 rounded-lg border text-[11px] font-black transition ${
                                  isRetargetOpen
                                    ? "bg-indigo-600 text-white border-indigo-600 shadow-2xs"
                                    : "bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border-indigo-200"
                                }`}
                                title="원본 벡터 PDF 페이지를 열어 잘린 글자·빈칸·도형 경계를 마우스 드래그 또는 원클릭 자동 타겟팅으로 300dpi 고화질 재크롭합니다"
                              >
                                🎯 원본 PDF 타겟팅
                              </button>
                              <label className="cursor-pointer px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-700 border border-sky-200 text-[11px] font-extrabold">
                                {editUploadingSlot === slot ? "업로드 중..." : "📁 파일 선택"}
                                <input
                                  type="file"
                                  accept="image/*"
                                  className="hidden"
                                  onChange={(e) => {
                                    const f = e.target.files?.[0];
                                    if (f) void uploadBoardImageBlob(f, slot);
                                    e.currentTarget.value = "";
                                  }}
                                />
                              </label>
                              {curUrl && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setProbForm((prev) => ({
                                      ...prev,
                                      [fieldKey]: "",
                                      [boxKey]: null,
                                    }))
                                  }
                                  className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-extrabold"
                                >
                                  🗑️ 삭제
                                </button>
                              )}
                            </div>
                          </div>
                          {curUrl ? (
                            <div className="rounded-lg border border-slate-100 bg-slate-50 p-2 flex items-center justify-center min-h-[72px]">
                              {/* eslint-disable-next-line @next/next/no-img-element */}
                              <img src={getCleanUrl(curUrl)} alt={label} className="max-h-32 object-contain" />
                            </div>
                          ) : (
                            <div className="rounded-lg border border-dashed border-slate-200 py-5 text-center text-[11px] text-slate-400 font-semibold">
                              이미지 없음 (🎯 원본 PDF 타겟팅, 파일 선택 또는 캡처 후 Ctrl+V)
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>

                  {pdfRetargetSlot && editingProb && (
                    <PdfRetargetCropPanel
                      key={`${editingProb.question_id}-${pdfRetargetSlot}-${parsedFormPageNum}`}
                      slot={pdfRetargetSlot}
                      problem={editingProb}
                      pageNumForCrop={parsedFormPageNum}
                      sourceMeta={sourceMeta}
                      initialBox={pdfRetargetSlot === "img1" ? probForm.image_box : probForm.image_2_box}
                      recoverableText={extractRecoverableStrippedVisualText(
                        editingProb.question_with_visual_text,
                        probForm.question,
                        probForm.question_2
                      )}
                      onApplyCrop={(targetSlot, publicUrl, nextBox, separatedTextForQ2) => {
                        setProbForm((prev) => {
                          const wasSharedBeforeCrop =
                            editingProb && (targetSlot === "img1" ? prev.image_url : prev.image_2_url)
                              ? isSlotSharedStemOnPage(
                                  {
                                    ...editingProb,
                                    page_number: parsedFormPageNum,
                                    question_number: cleanedFormQNum,
                                    image_url: prev.image_url || null,
                                    image_2_url: prev.image_2_url || null,
                                    image_box: prev.image_box,
                                    image_2_box: prev.image_2_box,
                                  },
                                  targetSlot,
                                  problems
                                )
                              : false;
                          const adjustedBox = {
                            ...nextBox,
                            is_shared_stem: wasSharedBeforeCrop,
                          };
                          const nextQ2 = separatedTextForQ2
                            ? prev.question_2.trim()
                              ? `${prev.question_2.trim()}\n${separatedTextForQ2}`
                              : separatedTextForQ2
                            : prev.question_2;
                          return targetSlot === "img1"
                            ? {
                                ...prev,
                                image_url: publicUrl,
                                image_box: adjustedBox,
                                question_2: nextQ2,
                              }
                            : {
                                ...prev,
                                image_2_url: publicUrl,
                                image_2_box: adjustedBox,
                                question_2: nextQ2,
                              };
                        });
                        setPdfRetargetSlot("");
                      }}
                      onInsertStemFigure={(tagType, publicUrl) => {
                        const token = `[${tagType}:${publicUrl}]`;
                        const el = questionTextareaRef.current;
                        setProbForm((prev) => {
                          const cur = prev.question || "";
                          const pos = el && typeof el.selectionStart === "number" ? el.selectionStart : cur.length;
                          const before = cur.slice(0, pos);
                          const after = cur.slice(pos);
                          const leadNl = before.length > 0 && !before.endsWith("\n") ? "\n" : "";
                          const trailNl = after.length > 0 && !after.startsWith("\n") ? "\n" : "";
                          return {
                            ...prev,
                            question: `${before}${leadNl}${token}${trailNl}${after}`,
                          };
                        });
                      }}
                      onClose={() => setPdfRetargetSlot("")}
                    />
                  )}

                  {editingProb && renderImageTransferBar(editingProb, true)}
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
                              setEditingProb(null);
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
                </div>

                {/* 원본에서 도형 중복 제거로 생략된 식·빈칸 텍스트 원클릭 복원 도우미 */}
                {(() => {
                  const recText = extractRecoverableStrippedVisualText(
                    editingProb.question_with_visual_text,
                    probForm.question,
                    probForm.question_2
                  );
                  if (!recText) return null;
                  return (
                    <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-amber-50 border border-amber-200 px-3.5 py-2">
                      <span className="text-xs font-bold text-amber-900">
                        💡 원본 PDF에서 이미지와 겹쳐 생략된 식·빈칸:{" "}
                        <code className="px-1.5 py-0.5 rounded bg-white border border-amber-300 font-extrabold">
                          {recText}
                        </code>
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setProbForm((prev) => ({
                            ...prev,
                            question_2: prev.question_2.trim()
                              ? `${prev.question_2.trim()}\n${recText}`
                              : recText,
                          }))
                        }
                        className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-black shadow-2xs"
                        title="이미지 안에 식·빈칸이 포함되지 않았거나 도형만 크롭했을 때, 생략된 식을 둥근 큰 빈칸(▢)과 함께 하단 발문으로 즉시 복원합니다"
                      >
                        ➕ 하단 발문(question_2)에 식·빈칸 복원
                      </button>
                    </div>
                  );
                })()}

                {/* 3. 하단 · 두 그림 사이 추가 발문 (question_2 — 여러 줄 입력 가능) */}
                <div className="space-y-1.5">
                  {Boolean(probForm.image_url.trim() && probForm.image_2_url.trim()) && (() => {
                    const formBetween = shouldPlaceQuestion2BetweenImages(
                      {
                        image_url: probForm.image_url.trim(),
                        image_2_url: probForm.image_2_url.trim(),
                        image_box: probForm.image_box,
                        image_2_box: probForm.image_2_box,
                        is_shared_stem: Boolean(probForm.image_box?.is_shared_stem),
                        is_shared_stem_2: Boolean(probForm.image_2_box?.is_shared_stem),
                      },
                      probForm.question_2 || "(1) preview"
                    );
                    const subSplitMatch = !probForm.question_2.trim()
                      ? /(?:^|\n|\s)(\(\s*\d{1,2}\s*\)\s*[\s\S]+)$/.exec(probForm.question.trim())
                      : null;
                    const canMoveWholeSubPromptBetween =
                      Boolean(editingCommonStemGroup) &&
                      !probForm.question_2.trim() &&
                      /^\(\s*\d{1,2}\s*\)\s*\S/.test(probForm.question.trim());
                    return (
                      <div className="rounded-xl bg-emerald-50/90 border border-emerald-300 px-3 py-2 flex flex-wrap items-center justify-between gap-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-black text-emerald-950">
                            📍 그림 2개 문항 텍스트(question_2) 배치 위치:
                          </span>
                          <button
                            type="button"
                            onClick={() =>
                              setProbForm((prev) => ({
                                ...prev,
                                image_2_box: { ...(prev.image_2_box || {}), q2_between_images: true },
                              }))
                            }
                            className={`px-2.5 py-1 rounded-lg text-xs font-black border transition ${
                              formBetween
                                ? "bg-emerald-600 text-white border-emerald-700 shadow-2xs"
                                : "bg-white hover:bg-emerald-100 text-emerald-900 border-emerald-300"
                            }`}
                          >
                            두 그림 사이 (그림1 → 텍스트 → 그림2)
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setProbForm((prev) => ({
                                ...prev,
                                image_2_box: { ...(prev.image_2_box || {}), q2_between_images: false },
                              }))
                            }
                            className={`px-2.5 py-1 rounded-lg text-xs font-black border transition ${
                              !formBetween
                                ? "bg-slate-800 text-white border-slate-900 shadow-2xs"
                                : "bg-white hover:bg-slate-100 text-slate-700 border-slate-300"
                            }`}
                          >
                            두 그림 아래 (그림1 → 그림2 → 텍스트)
                          </button>
                        </div>
                        {((subSplitMatch && subSplitMatch.index > 0) || canMoveWholeSubPromptBetween) && (
                          <button
                            type="button"
                            onClick={() => {
                              const rawQ = probForm.question.trim();
                              if (canMoveWholeSubPromptBetween) {
                                setProbForm((prev) => ({
                                  ...prev,
                                  question: "",
                                  question_2: rawQ,
                                  image_2_box: { ...(prev.image_2_box || {}), q2_between_images: true },
                                }));
                                setTimeout(() => question2TextareaRef.current?.focus(), 20);
                                return;
                              }
                              if (!subSplitMatch) return;
                              const cutIdx = subSplitMatch.index + (subSplitMatch[0].length - subSplitMatch[1].length);
                              const headQ = rawQ.slice(0, cutIdx).trim();
                              const tailQ = rawQ.slice(cutIdx).trim();
                              if (headQ && tailQ) {
                                setProbForm((prev) => ({
                                  ...prev,
                                  question: headQ,
                                  question_2: tailQ,
                                  image_2_box: { ...(prev.image_2_box || {}), q2_between_images: true },
                                }));
                                setTimeout(() => question2TextareaRef.current?.focus(), 20);
                              }
                            }}
                            className="px-2.5 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-black shadow-2xs"
                            title="상단 발문 뒷부분의 (1)/(2) 소문항 문장을 자동으로 떼어내어 그림 1과 그림 2 사이에 배치합니다."
                          >
                            ✂️ 소문항 문장을 두 그림 사이로 분리
                          </button>
                        )}
                      </div>
                    );
                  })()}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-black text-slate-700">
                      3. 하단 · 중간 추가 발문 (question_2, 선택 — 두 그림 사이 또는 그림 아래에 이어지는 발문·필기선 입력)
                      {parsedFormSubNum > 0 && (
                        <span className="ml-2 font-bold text-indigo-600">
                          · 모든 소문항 앞부분 문장이 같으면 그림 아래 공통 발문으로 1회 묶여 출력됩니다
                        </span>
                      )}
                    </label>
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => toggleExtraBoldInField("question_2", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-900 text-white border border-slate-900 text-xs font-black"
                        title="선택한 텍스트·기호를 더 두꺼운 Extra-Bold([굵게:...])로 강조/해제합니다 (Shift+클릭 시 동일 단어 전체 적용)"
                      >
                        𝐁 굵게
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => toggleImageAlignInField("question_2")}
                        className="px-2.5 py-1 rounded-lg bg-cyan-50 hover:bg-cyan-100 text-cyan-900 border border-cyan-300 text-xs font-black"
                        title="선택한 식·문장(드래그 없이 누르면 현재 줄 또는 마지막 식 줄)을 이미지와 동일한 방식(좌측 70% 영역 중앙 = 35% 중심축)으로 정렬하거나 해제합니다 ([가운데:...])"
                      >
                        ↔ 이미지위치 정렬
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[주황글자:", "]", "★", "question_2", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-orange-50 hover:bg-orange-100 text-[#ea580c] border border-orange-300 text-xs font-black"
                        title="글자·기호 색을 주황색([주황글자:★])으로 변경 (Shift+클릭 시 동일 기호 전체 변경)"
                      >
                        🟠 주황
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[빨강:", "]", "★", "question_2", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-black"
                        title="글자·기호 색을 빨간색([빨강:...])으로 변경 (Shift+클릭 시 동일 기호 전체 변경)"
                      >
                        🔴 빨강
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[파랑:", "]", "★", "question_2", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-black"
                        title="글자·기호 색을 파란색([파랑:...])으로 변경 (Shift+클릭 시 동일 기호 전체 변경)"
                      >
                        🔵 파랑
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => wrapQuestionSelection("[보라:", "]", "♥", "question_2", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-purple-50 hover:bg-purple-100 text-purple-700 border border-purple-200 text-xs font-black"
                        title="글자·기호 색을 보라색([보라:♥])으로 변경 (Shift+클릭 시 동일 기호 전체 변경)"
                      >
                        🟣 보라
                      </button>
                      <button
                        type="button"
                        onClick={() => clearColorHighlightInSelection("question_2")}
                        className="px-2 py-1 rounded-lg bg-white hover:bg-slate-100 text-slate-500 border border-slate-200 text-xs font-bold"
                        title="하단 발문의 글자색·형광 색칠 해제"
                      >
                        색칠 해제
                      </button>
                      <button
                        type="button"
                        onClick={() => insertGuideLineInField("question_2", "___")}
                        className="px-2.5 py-1 rounded-lg bg-teal-100 hover:bg-teal-200 text-teal-900 border border-teal-300 text-xs font-black"
                        title="배지 없이 점선 언더라인만 표시되는 필기 줄(___)을 한 줄 추가합니다 (원하는 줄 수만큼 클릭)"
                      >
                        ➖ 언더라인만 추가(___)
                      </button>
                      <button
                        type="button"
                        onClick={() => applyThreeLineSolutionPreset("question_2")}
                        className="px-2.5 py-1 rounded-lg bg-sky-100 hover:bg-sky-200 text-sky-900 border border-sky-300 text-xs font-black"
                        title="[풀이] 첫 줄 + 언더라인 전용 2줄(총 3줄) + [답] 줄을 한 번에 구성합니다"
                      >
                        📝 [풀이] 3줄+답 세트
                      </button>
                      <button
                        type="button"
                        onClick={() => insertGuideLineInField("question_2", "[예] ")}
                        className="px-2.5 py-1 rounded-lg bg-[#e6f4fc] hover:bg-[#d2ecfa] text-[#0369a1] border border-[#7dd3fc] text-xs font-black"
                        title="하늘색 원형 '예' 배지 + 전체 폭 점선 필기선 위에 예시 답안 문장을 적는 줄([예] ...)을 추가합니다"
                      >
                        🔵 [예] 예시줄
                      </button>
                      <button
                        type="button"
                        onClick={() => insertGuideLineInField("question_2", "[풀이]")}
                        className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 text-xs font-black"
                        title="[풀이] 배지 + 점선 언더라인 줄 추가"
                      >
                        [풀이]
                      </button>
                      <button
                        type="button"
                        onClick={() => insertGuideLineInField("question_2", "[식]")}
                        className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 text-xs font-black"
                        title="[식] 배지 + 점선 언더라인 줄 추가"
                      >
                        [식]
                      </button>
                      <button
                        type="button"
                        onClick={() => insertGuideLineInField("question_2", "[답]")}
                        className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 text-xs font-black"
                        title="[답] 배지 + 점선 언더라인 줄 추가"
                      >
                        [답]
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => insertOrConvertBlankInField("question_2", "▫", e.shiftKey)}
                        className="px-2 py-1 rounded-lg bg-white hover:bg-slate-100 text-slate-800 border border-slate-400 text-xs font-black"
                        title="검은 네모(■)와 1:1로 크기가 같은 정사각형 빈 네모 기호(▫ / [빈네모]) 삽입 (기존 □ 선택 후 클릭 시 기호로 변환, Shift+클릭 시 전체 변환)"
                      >
                        ▫ 빈네모 기호
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertBlankInField("question_2", "■")}
                        className="px-2 py-1 rounded-lg bg-slate-800 hover:bg-slate-900 text-white border border-slate-900 text-xs font-black"
                        title="빈 네모 기호(▫)와 1:1로 크기가 같은 정사각형 검은 네모 기호(■) 삽입"
                      >
                        ▪ 검은네모(■)
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertBlankInField("question_2", "▢")}
                        className="px-2.5 py-1 rounded-lg bg-violet-100 hover:bg-violet-200 text-violet-900 border border-violet-300 text-xs font-black"
                        title="칠판 필기용 모서리가 둥근 큰 네모 빈칸(▢) 삽입 (연속 클릭 시 자동 간격 부여, □ 선택 후 클릭 시 큰 빈칸으로 변환)"
                      >
                        ▢ 둥근 큰빈칸
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertBlankInField("question_2", "[큰빈칸:2]")}
                        className="px-2 py-1 rounded-lg bg-violet-50 hover:bg-violet-100 text-violet-800 border border-violet-200 text-xs font-black"
                        title="두세 자리 수·단위 등을 쓰기 편한 가로로 넓은 둥근 큰 빈칸([큰빈칸:2]) 삽입 (:3, :4로 폭 조절 가능)"
                      >
                        ▭ 넓은 큰빈칸
                      </button>
                      {renderFieldBigBlankBatchButtons("question_2", false)}
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertDfracInField("question_2")}
                        className="px-2 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 text-xs font-black"
                        title="큰 분수($\dfrac{}{}$)를 커서 위치에 삽입합니다 ('3/4' 드래그 후 클릭 시 $\dfrac{3}{4}$로 자동 변환)"
                      >
                        ➗ 분수(\dfrac)
                      </button>
                      {hasConvertibleSmallBlanksInQ2 && (
                        <button
                          type="button"
                          onClick={() => convertAnswerSmallBlanksToBig("question_2")}
                          className="px-2.5 py-1 rounded-lg bg-amber-100 hover:bg-amber-200 text-amber-900 border border-amber-300 text-xs font-black"
                          title="현재 하단 발문의 □ / \square 는 둥근 큰 빈칸(▢)으로, \boxed{\phantom{000}} 이상은 넓은 큰빈칸([큰빈칸:2])으로 한 번에 바꿉니다"
                        >
                          🔄 □→▢ 큰빈칸 일괄변환
                        </button>
                      )}
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertOrConvertBlankInField("question_2", "□")}
                        className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 text-xs font-black"
                        title="문장용 작은 네모 빈칸(□) 삽입"
                      >
                        ⬜ 작은빈칸(□)
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertInlineSymbolOrMiniImage("question_2", "[각도]")}
                        className="px-2 py-1 rounded-lg bg-[#eceaf6] hover:bg-[#dedaf0] text-[#4c4675] border border-[#b8b2d8] text-xs font-black"
                        title="보라색 부채꼴 [각도] 기호 삽입 ([각도:분홍], [각도:파랑], [각도:선] 가능)"
                      >
                        📐 [각도]
                      </button>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={() => insertInlineSymbolOrMiniImage("question_2", "[각도2]")}
                        className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-[#b10242] border border-rose-300 text-xs font-black"
                        title="빨간색 곡선 양방향 화살표 [각도2] 기호 삽입"
                      >
                        🏹 [각도2]
                      </button>
                      <label
                        onMouseDown={(e) => e.stopPropagation()}
                        className="cursor-pointer px-2 py-1 rounded-lg bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-800 border border-fuchsia-200 text-xs font-black"
                        title="기호·도형 이미지 파일을 문장 안에 인라인 미니그림으로 삽입합니다"
                      >
                        {editUploadingSlot === "inline_q2" ? "업로드 중..." : "🖼️ 미니그림"}
                        <input
                          type="file"
                          accept="image/*"
                          className="hidden"
                          onChange={(e) => {
                            const f = e.target.files?.[0];
                            const el = question2TextareaRef.current;
                            const savedRange = el
                              ? {
                                  start: el.selectionStart ?? probForm.question_2.length,
                                  end: el.selectionEnd ?? probForm.question_2.length,
                                  hasSelection: (el.selectionStart ?? 0) < (el.selectionEnd ?? 0),
                                }
                              : undefined;
                            if (f) void uploadInlineMiniImageBlob(f, "question_2", savedRange);
                            e.currentTarget.value = "";
                          }}
                        />
                      </label>
                      <button
                        type="button"
                        onMouseDown={(e) => e.preventDefault()}
                        disabled={editUploadingSlot === "inline_q2"}
                        onClick={() => void pasteClipboardAsInlineMiniImage("question_2")}
                        className="px-2 py-1 rounded-lg bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-800 border border-fuchsia-200 text-xs font-black disabled:opacity-50"
                        title="캡처(Win+Shift+S)한 클립보드 이미지를 문장 안에 인라인 미니그림으로 바로 넣습니다"
                      >
                        📋 캡처→미니그림
                      </button>
                    </div>
                  </div>
                  <div className="text-[11px] font-semibold text-slate-500">
                    💡 필기용 큰 빈칸: <code className="px-1 py-0.5 rounded bg-violet-50 text-violet-800 font-bold">▢</code> / 넓은 칸 <code className="px-1 py-0.5 rounded bg-violet-50 text-violet-800 font-bold">[큰빈칸:2]</code> · 이미지위치 정렬: <code className="px-1 py-0.5 rounded bg-cyan-50 text-cyan-900 font-bold">[가운데:식]</code> · 각도 기호: <code className="px-1 py-0.5 rounded bg-[#eceaf6] text-[#4c4675] font-bold">[각도]</code> (<code className="px-1 py-0.5 rounded bg-slate-100 text-slate-600">[각도:분홍]</code>, <code className="px-1 py-0.5 rounded bg-slate-100 text-slate-600">[각도:선]</code>) · 인라인 그림 크기 조절: <code className="px-1 py-0.5 rounded bg-fuchsia-50 text-fuchsia-800 font-bold">[미니그림:1.5:URL]</code> · 언더라인 줄: <code className="px-1 py-0.5 rounded bg-slate-100 text-teal-800 font-bold">___</code>
                  </div>
                  <textarea
                    ref={question2TextareaRef}
                    rows={4}
                    value={probForm.question_2}
                    onChange={(e) => setProbForm((prev) => ({ ...prev, question_2: e.target.value }))}
                    className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-semibold text-slate-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    placeholder={"그림 아래에 이어지는 질문이나 풀이·답 필기선을 여러 줄로 입력하세요.\n예:\n[풀이]\n___\n___\n[답]"}
                  />
                </div>

                {/* 정답 / 난이도 */}
                <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-extrabold text-slate-600 mb-1">정답</label>
                    <input
                      type="text"
                      value={probForm.answer}
                      onChange={(e) => setProbForm((prev) => ({ ...prev, answer: e.target.value }))}
                      className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs font-bold text-slate-800"
                      placeholder="예: 50조"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-extrabold text-slate-600 mb-1">난이도</label>
                    <select
                      value={probForm.difficulty}
                      onChange={(e) => setProbForm((prev) => ({ ...prev, difficulty: e.target.value }))}
                      className="w-full rounded-xl border border-slate-300 px-3 py-2 text-xs font-bold text-slate-800 bg-white"
                    >
                      {["최하", "하", "중", "상", "최상"].map((d) => (
                        <option key={d} value={d}>
                          난이도 {d}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-extrabold text-slate-500 mb-1">
                    AI 쌍둥이 생성 참고용 그림 내부 텍스트 (visual_desc — 학생 칠판 화면에는 표시되지 않음)
                  </label>
                  <textarea
                    rows={2}
                    value={probForm.visual_desc}
                    onChange={(e) => setProbForm((prev) => ({ ...prev, visual_desc: e.target.value }))}
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-700"
                    placeholder="그림으로 대체해 화면에서 숨긴 수식·표·숫자 정보를 보관합니다."
                  />
                </div>
              </div>

              <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  {sourceMeta?.edition_status !== "PUBLISHED" && (
                    <button
                      type="button"
                      disabled={editSaving || actionBusy}
                      onClick={() =>
                        void setProblemsExcluded(
                          [editingProb],
                          true,
                          String(editingProb.question_number || "").toUpperCase() !== "Q"
                        )
                      }
                      className="px-3.5 py-2 rounded-xl border border-rose-300 bg-rose-50 hover:bg-rose-600 text-rose-700 hover:text-white text-xs font-black transition disabled:opacity-50"
                    >
                      ✂️ 이 문항 교재에서 커트(제외)
                    </button>
                  )}
                  {sourceMeta?.edition_status !== "PUBLISHED" &&
                    canSplitProblemIntoTwoSubproblems(editingProb) && (
                      <button
                        type="button"
                        disabled={editSaving || actionBusy}
                        onClick={() => void splitProblemIntoTwoSubproblems(editingProb)}
                        className="px-3.5 py-2 rounded-xl border border-amber-300 bg-amber-50 hover:bg-amber-500 text-amber-900 hover:text-slate-950 text-xs font-black transition disabled:opacity-50"
                      >
                        🔀 소문항 2개로 분리
                      </button>
                    )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setEditingProb(null)}
                    className="px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-xs font-bold text-slate-700"
                  >
                    취소
                  </button>
                  <button
                    type="button"
                    disabled={editSaving || Boolean(editUploadingSlot)}
                    onClick={saveProblemEdit}
                    className="px-5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-sm disabled:opacity-50"
                  >
                    {editSaving ? "💾 저장 중..." : "💾 DB 저장 및 칠판 즉시 반영"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
    </>
  );
}
