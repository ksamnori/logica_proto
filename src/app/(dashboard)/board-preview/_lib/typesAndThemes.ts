"use client";

import React from "react";
import { supabase } from "@/lib/supabase";
import { getCleanUrl } from "@/utils/examRenderUtils";

export type SplitMode = "auto_band" | "band_2" | "band_3" | "focus_1";
export type SeriesThemeKey = "PRO" | "PRO_WB" | "MAX" | "MAX_WB" | "CHALK_DARK";
export type ConceptViewMode = "card_image" | "reflow_text";
export type InkTool = "pointer" | "pen" | "highlighter" | "eraser";
export type MarkState = "" | "O" | "△" | "X";

export interface PreviewProblem {
  question_id: string;
  staging_id?: number | null;
  content_locked?: boolean;
  page_number: number;
  final_printed_page: string;
  sort_order: number;
  question_number: string;
  sub_num: number;
  sub_sub_num: number;
  corner_name: string;
  major_unit: string;
  sub_unit: string;
  learning_goal: string | null;
  question: string;
  question_2: string | null;
  options: any[] | null;
  answer: string | null;
  explanation: string | null;
  solution: string | null;
  step_1_concept: string | null;
  step_2_approach: string | null;
  step_3_process: string | null;
  step_4_conclusion: string | null;
  difficulty: string;
  problem_type: string;
  taxonomy_id: string | null;
  taxonomy_name: string | null;
  thk_taxonomy_id: string | null;
  thk_taxonomy_name: string | null;
  image_url: string | null;
  image_2_url: string | null;
  image_box?: Record<string, any> | null;
  image_2_box?: Record<string, any> | null;
  question_with_visual_text?: string | null;
  is_shared_stem?: boolean;
  is_shared_stem_2?: boolean;
  visual_desc: string | null;
  book_name: string | null;
}

export interface PreviewNonProblem {
  non_problem_id: string;
  placement_key: string;
  page_number: number;
  final_printed_page: string;
  sort_order: number;
  block_type: string;
  title: string | null;
  content: string;
  corner_name: string;
  major_unit: string;
  sub_unit: string;
  related_question_number: string | null;
  card_image_url: string | null;
  image_url: string | null;
  image_box?: Record<string, any> | null;
  is_hidden?: boolean;
}

export type NpCategoryKey =
  | "CONCEPT_NOTE"
  | "LEARNING_GOAL"
  | "SUB_TOPIC"
  | "CHALLENGE_HINT"
  | "SOLVING_TIP"
  | "CONCEPT_BUBBLE"
  | "REFERENCE";

export type NpVisibilityMap = Record<NpCategoryKey, boolean>;

export const DEFAULT_NP_VISIBILITY: NpVisibilityMap = {
  CONCEPT_NOTE: true,
  LEARNING_GOAL: true,
  SUB_TOPIC: true,
  CHALLENGE_HINT: true,
  SOLVING_TIP: false,
  CONCEPT_BUBBLE: false,
  REFERENCE: false,
};

export const NP_VISIBILITY_META: Array<{ key: NpCategoryKey; label: string; desc: string }> = [
  { key: "CONCEPT_NOTE", label: "개념 노트", desc: "핵심 개념 정리 · 개념 노트 · 공식 상자" },
  { key: "LEARNING_GOAL", label: "학습 목표", desc: "탐구 학습 목표 문장 표시" },
  { key: "SUB_TOPIC", label: "소주제 제목", desc: "1) 요일 구하기, 2) 날짜의 합 등 상위 소주제 캡슐" },
  { key: "CHALLENGE_HINT", label: "도전 힌트", desc: "도전 문제 해결전략 · 길잡이 힌트" },
  { key: "SOLVING_TIP", label: "풀이 팁/가이드", desc: "날개 풀이 팁 · 보조 가이드" },
  { key: "CONCEPT_BUBBLE", label: "개념 말풍선", desc: "캐릭터 말풍선 보충 설명" },
  { key: "REFERENCE", label: "학습 안내/참고", desc: "참고 자료 · 학습 안내" },
];

export const NP_VISIBILITY_STORAGE_KEY = "logica_board_np_visibility_v2";

export function classifyNonProblemCategory(np: PreviewNonProblem): Exclude<NpCategoryKey, "SUB_TOPIC"> {
  const bt = String(np.block_type || "").toUpperCase();
  const title = String(np.title || "").trim();
  if (bt === "LEARNING_GOAL") return "LEARNING_GOAL";
  if (bt === "CONCEPT_BUBBLE") return "CONCEPT_BUBBLE";
  if (bt === "REFERENCE") return "REFERENCE";
  if (bt === "SOLVING_TIP") {
    if (/도전\s*힌트|길잡이/.test(title) && !/풀이\s*팁/.test(title)) {
      return "CHALLENGE_HINT";
    }
    return "SOLVING_TIP";
  }
  return "CONCEPT_NOTE";
}

export type LogicalUnit =
  | {
      kind: "PROB_GROUP";
      id: string;
      qnum: string;
      hideBadge?: boolean;
      checkboxBadge?: boolean;
      corner: string;
      sortOrder: number;
      subTopicRibbon: string | null;
      inquiryLead: string | null;
      commonStem: string;
      commonQuestion2: string;
      sharedImages: string[];
      members: Array<{
        prob: PreviewProblem;
        subPrompt: string;
        subQuestion2: string;
        subGroupIntro?: string | null;
        ownImages: string[];
      }>;
      hasAnyImage: boolean;
      weight: number;
    }
  | {
      kind: "NON_PROB_BLOCK";
      id: string;
      np: PreviewNonProblem;
      sortOrder: number;
      goalRibbon: string | null;
      goalBadgeQnum?: string | null;
      weight: number;
    };

export interface LandscapeSlide {
  slideIndex: number;
  totalInPage: number;
  bandLabel: string;
  pageNumber: number;
  units: LogicalUnit[];
  itemKeys: string[];
}

export interface StrokePath {
  tool: "pen" | "highlighter";
  color: string;
  width: number;
  points: Array<{ x: number; y: number }>;
}

export const SERIES_THEMES: Record<
  SeriesThemeKey,
  {
    name: string;
    stageBg: string;
    headerBg: string;
    headerText: string;
    cardBg: string;
    cardBorder: string;
    bodyText: string;
    badgeBg: string;
    badgeText: string;
    activeBubbleBg: string;
    pagePillBg: string;
    inquiryText: string;
    checkBadgeBg: string;
    conceptBg: string;
    conceptBorder: string;
    conceptTagBg: string;
    checkboxBoxColor: string;
    checkboxCheckColor: string;
    checkboxFillColor: string;
  }
> = {
  PRO: {
    name: "초등 로지카 PRO 본책 테마",
    stageBg: "bg-[#f2f8fc]",
    headerBg: "bg-gradient-to-r from-[#005f9e] via-[#0072BC] to-[#0a82cf]",
    headerText: "text-white",
    cardBg: "bg-white",
    cardBorder: "border-[#cfe5f6]",
    bodyText: "text-slate-800",
    badgeBg: "bg-[#0072BC]",
    badgeText: "text-white",
    activeBubbleBg: "bg-[#0072BC] text-white",
    pagePillBg: "bg-[#010341] text-white hover:bg-[#131645]",
    inquiryText: "text-[#0072BC]",
    checkBadgeBg: "bg-amber-500 text-white",
    conceptBg: "bg-[#eaf5fc]",
    conceptBorder: "border-[#7cc2e8]",
    conceptTagBg: "bg-[#0072BC] text-white",
    checkboxBoxColor: "#1e2f6d",
    checkboxCheckColor: "#5eb3e8",
    checkboxFillColor: "#ffffff",
  },
  PRO_WB: {
    name: "초등 로지카 PRO 워크북 테마",
    stageBg: "bg-[#eef3f9]",
    headerBg: "bg-gradient-to-r from-[#010341] via-[#073b82] to-[#0072BC]",
    headerText: "text-white",
    cardBg: "bg-white",
    cardBorder: "border-[#c7dbf0]",
    bodyText: "text-slate-800",
    badgeBg: "bg-[#0066ab]",
    badgeText: "text-white",
    activeBubbleBg: "bg-[#0072BC] text-white",
    pagePillBg: "bg-[#010341] text-white hover:bg-[#131645]",
    inquiryText: "text-[#0068ad]",
    checkBadgeBg: "bg-amber-500 text-white",
    conceptBg: "bg-[#e9f4fc]",
    conceptBorder: "border-[#73bbe4]",
    conceptTagBg: "bg-[#0072BC] text-white",
    checkboxBoxColor: "#1e2f6d",
    checkboxCheckColor: "#5eb3e8",
    checkboxFillColor: "#ffffff",
  },
  MAX: {
    name: "초등 로지카 MAX 본책 테마",
    stageBg: "bg-[#f5f4fb]",
    headerBg: "bg-gradient-to-r from-[#524d96] via-[#645FAA] to-[#7772be]",
    headerText: "text-white",
    cardBg: "bg-white",
    cardBorder: "border-[#dcdaf2]",
    bodyText: "text-slate-800",
    badgeBg: "bg-[#645FAA]",
    badgeText: "text-white",
    activeBubbleBg: "bg-[#645FAA] text-white",
    pagePillBg: "bg-[#010341] text-white hover:bg-[#131645]",
    inquiryText: "text-[#544f9b]",
    checkBadgeBg: "bg-amber-500 text-white",
    conceptBg: "bg-[#f1f0fb]",
    conceptBorder: "border-[#b5b1e2]",
    conceptTagBg: "bg-[#645FAA] text-white",
    checkboxBoxColor: "#1e295b",
    checkboxCheckColor: "#e091b9",
    checkboxFillColor: "#ffffff",
  },
  MAX_WB: {
    name: "초등 로지카 MAX 워크북 테마",
    stageBg: "bg-[#f1f1f9]",
    headerBg: "bg-gradient-to-r from-[#010341] via-[#2e2b73] to-[#645FAA]",
    headerText: "text-white",
    cardBg: "bg-white",
    cardBorder: "border-[#d2d0ec]",
    bodyText: "text-slate-800",
    badgeBg: "bg-[#55509c]",
    badgeText: "text-white",
    activeBubbleBg: "bg-[#645FAA] text-white",
    pagePillBg: "bg-[#010341] text-white hover:bg-[#131645]",
    inquiryText: "text-[#504b96]",
    checkBadgeBg: "bg-amber-500 text-white",
    conceptBg: "bg-[#efeffa]",
    conceptBorder: "border-[#aeaadf]",
    conceptTagBg: "bg-[#645FAA] text-white",
    checkboxBoxColor: "#1e295b",
    checkboxCheckColor: "#e091b9",
    checkboxFillColor: "#ffffff",
  },
  CHALK_DARK: {
    name: "전자칠판 다크 칠판 테마",
    stageBg: "bg-[#0f172a]",
    headerBg: "bg-gradient-to-r from-slate-900 via-slate-800 to-indigo-950 border-b border-slate-700",
    headerText: "text-slate-100",
    cardBg: "bg-slate-900/90",
    cardBorder: "border-slate-700",
    bodyText: "text-slate-100",
    badgeBg: "bg-sky-500",
    badgeText: "text-slate-950",
    activeBubbleBg: "bg-sky-500 text-slate-950",
    pagePillBg: "bg-slate-900 text-white hover:bg-slate-800",
    inquiryText: "text-sky-300",
    checkBadgeBg: "bg-amber-400 text-slate-950",
    conceptBg: "bg-sky-950/60",
    conceptBorder: "border-sky-700",
    conceptTagBg: "bg-sky-500 text-slate-950",
    checkboxBoxColor: "#cbd5e1",
    checkboxCheckColor: "#38bdf8",
    checkboxFillColor: "#0f172a",
  },
};

export function detectSeriesTheme(title?: string | null, canonicalKey?: string | null): SeriesThemeKey {
  const hint = `${title || ""} ${canonicalKey || ""}`.toUpperCase();
  const isWorkbook = hint.includes("워크북") || hint.includes("WORKBOOK") || /\bWB\b/.test(hint);
  if (hint.includes("MAX")) return isWorkbook ? "MAX_WB" : "MAX";
  return isWorkbook ? "PRO_WB" : "PRO";
}

export const NP_TYPE_LABEL: Record<string, string> = {
  CONCEPT_NOTE: "개념 노트",
  SOLVING_TIP: "풀이 팁",
  LEARNING_GOAL: "학습 목표",
  CONCEPT_BUBBLE: "개념 말풍선",
  FORMULA_BOX: "공식 정리",
  REFERENCE: "참고 자료",
};

export const DEMO_STUDENTS = ["김하윤", "박서준", "이지안", "최도윤", "정시우", "강서아"];
export const MARK_CYCLE: MarkState[] = ["O", "△", "X", ""];

export async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  return token
    ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

export function normalizeImageScaleKey(rawSrc: string): string {
  const clean = getCleanUrl(rawSrc).split("?")[0].trim();
  const marker = "/question_images/";
  const idx = clean.indexOf(marker);
  if (idx >= 0) {
    try {
      return decodeURIComponent(clean.slice(idx + marker.length));
    } catch {
      return clean.slice(idx + marker.length);
    }
  }
  return clean;
}

export interface BoardImageScaleContextValue {
  scales: Record<string, number>;
  interactive: boolean;
  globalScale?: number;
  onCommitScale?: (imageKey: string, nextValue: number | null) => void;
}

export const DEFAULT_BOARD_IMG_SCALE = 0.8;

export const BoardImageScaleContext = React.createContext<BoardImageScaleContextValue>({
  scales: {},
  interactive: false,
  globalScale: DEFAULT_BOARD_IMG_SCALE,
});

export interface ProbFormState {
  page_number: string;
  question_number: string;
  sub_num: string;
  hide_badge: boolean;
  checkbox_badge: boolean;
  hide_sub_num: boolean;
  inquiry_lead: string;
  common_stem: string;
  question: string;
  question_2: string;
  answer: string;
  explanation: string;
  difficulty: string;
  visual_desc: string;
  image_url: string;
  image_2_url: string;
  image_box: Record<string, any> | null;
  image_2_box: Record<string, any> | null;
}

export function hasHideBadgeTag(raw?: string | null): boolean {
  return /\[번호숨김\]/.test(String(raw || ""));
}

export function hasCheckboxBadgeTag(raw?: string | null): boolean {
  return /\[체크박스\]/.test(String(raw || ""));
}

export function hasForceNumberBadgeTag(raw?: string | null): boolean {
  return /\[번호표시\]/.test(String(raw || ""));
}

export function isAutoConceptCheckBadgeTarget(corner?: string | null, qnum?: string | null): boolean {
  return /^개념\s*확인$/.test(String(corner || "").trim()) && /^(?:\d+|Q)$/i.test(String(qnum || "").trim());
}

export function resolveEffectiveCheckboxBadge(
  raw?: string | null,
  corner?: string | null,
  qnum?: string | null
): boolean {
  const s = String(raw || "");
  if (/\[번호숨김\]/.test(s)) return false;
  if (/\[체크박스\]/.test(s)) return true;
  if (/\[번호표시\]/.test(s)) return false;
  return isAutoConceptCheckBadgeTarget(corner, qnum);
}

export function hasHideSubNumTag(raw?: string | null): boolean {
  return /\[서브번호숨김\]/.test(String(raw || ""));
}

export function stripNumberVisibilityTags(raw?: string | null): string {
  return String(raw || "")
    .replace(/[ \t]*\[(?:번호숨김|서브번호숨김|체크박스|번호표시)\][ \t]*/g, " ")
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .trim();
}

export function applyNumberVisibilityTags(
  rawText: string,
  opts: {
    hideBadge?: boolean;
    checkboxBadge?: boolean;
    isConceptCheckAuto?: boolean;
    hideSubNum?: boolean;
  }
): string {
  const prevRaw = String(rawText || "");
  const out = stripNumberVisibilityTags(prevRaw);
  const tags: string[] = [];
  if (opts.hideBadge) {
    tags.push("[번호숨김]");
  } else if (opts.checkboxBadge !== undefined) {
    if (opts.checkboxBadge) {
      if (!opts.isConceptCheckAuto) tags.push("[체크박스]");
    } else if (opts.isConceptCheckAuto) {
      tags.push("[번호표시]");
    }
  } else {
    if (/\[체크박스\]/.test(prevRaw)) tags.push("[체크박스]");
    else if (/\[번호표시\]/.test(prevRaw)) tags.push("[번호표시]");
  }
  if (opts.hideSubNum) tags.push("[서브번호숨김]");
  if (tags.length === 0) return out;
  return out ? `${out} ${tags.join(" ")}` : tags.join(" ");
}

export function ConceptCheckboxBadgeSvg({
  boxColor = "#1e295b",
  checkColor = "#e091b9",
  fillColor = "#ffffff",
  size = 28,
}: {
  boxColor?: string;
  checkColor?: string;
  fillColor?: string;
  size?: number;
}): React.ReactElement {
  return React.createElement(
    "svg",
    {
      width: size,
      height: size,
      viewBox: "0 0 28 28",
      fill: "none",
      xmlns: "http://www.w3.org/2000/svg",
      "aria-hidden": "true",
      className: "shrink-0 overflow-visible",
    },
    React.createElement("rect", {
      x: "3",
      y: "5",
      width: "19.5",
      height: "19.5",
      rx: "1.2",
      fill: fillColor,
      stroke: boxColor,
      strokeWidth: "1.8",
    }),
    React.createElement("path", {
      d: "M6.7 13.8L12.1 19.6L23.5 4.2",
      stroke: checkColor,
      strokeWidth: "3.6",
      strokeLinecap: "round",
      strokeLinejoin: "round",
    })
  );
}

export interface EditingCommonStemGroup {
  pageNumber: number;
  questionNumber: string;
  initialCommonStem: string;
  memberCount: number;
  memberOwnById: Record<string, { subTopic: string | null; ownText: string }>;
}

export interface NpFormState {
  block_type: string;
  page_number: string;
  sort_order: string;
  title: string;
  content: string;
  card_image_url: string;
  image_box: Record<string, any> | null;
}

export interface MovingImgState {
  sourceQid: string;
  sourceSlot: "img1" | "img2";
  targetPage: number;
  targetQid: string;
  targetSlot: "img1" | "shared_main" | "img2" | "auto";
  mode: "move" | "swap" | "copy";
  inModal?: boolean;
  fromSharedArea?: boolean;
}

export interface LastImgTransferNotice {
  message: string;
  targetPage: number;
}

export interface QuickNumEditState {
  targetQid: string;
  scope: "header" | "sub";
  groupQids: string[];
  page_number: string;
  question_number: string;
  sub_num: string;
  bundleQids: string[];
  syncMarkerInText: boolean;
}

export type EditUploadingSlot = "" | "img1" | "img2" | "np" | "inline_q1" | "inline_q2" | "inline_cs";
