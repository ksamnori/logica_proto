"use client";

import React from "react";
import { supabase } from "@/lib/supabase";
import { getCleanUrl } from "@/utils/examRenderUtils";

export type SplitMode = "auto_band" | "band_2" | "band_3" | "focus_1";
export type SeriesThemeKey = "PRO" | "MAX" | "CHALK_DARK";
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
    checkBadgeBg: string;
    conceptBg: string;
    conceptBorder: string;
    conceptTagBg: string;
  }
> = {
  PRO: {
    name: "초등 로지카 PRO 테마",
    stageBg: "bg-[#f4f7fb]",
    headerBg: "bg-gradient-to-r from-[#172554] via-[#1e3a8a] to-[#1d4ed8]",
    headerText: "text-white",
    cardBg: "bg-white",
    cardBorder: "border-indigo-100",
    bodyText: "text-slate-800",
    badgeBg: "bg-[#1e3a8a]",
    badgeText: "text-white",
    checkBadgeBg: "bg-amber-500 text-white",
    conceptBg: "bg-[#e8f5fe]",
    conceptBorder: "border-sky-300",
    conceptTagBg: "bg-[#0284c7] text-white",
  },
  MAX: {
    name: "초등 로지카 MAX 테마",
    stageBg: "bg-[#f3faf7]",
    headerBg: "bg-gradient-to-r from-[#064e3b] via-[#047857] to-[#0d9488]",
    headerText: "text-white",
    cardBg: "bg-white",
    cardBorder: "border-emerald-100",
    bodyText: "text-slate-800",
    badgeBg: "bg-[#047857]",
    badgeText: "text-white",
    checkBadgeBg: "bg-orange-500 text-white",
    conceptBg: "bg-[#ecfdf5]",
    conceptBorder: "border-emerald-300",
    conceptTagBg: "bg-[#059669] text-white",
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
    checkBadgeBg: "bg-amber-400 text-slate-950",
    conceptBg: "bg-sky-950/60",
    conceptBorder: "border-sky-700",
    conceptTagBg: "bg-sky-500 text-slate-950",
  },
};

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

export const BoardImageScaleContext = React.createContext<BoardImageScaleContextValue>({
  scales: {},
  interactive: false,
});

export interface ProbFormState {
  page_number: string;
  question_number: string;
  sub_num: string;
  hide_badge: boolean;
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

export function hasHideSubNumTag(raw?: string | null): boolean {
  return /\[서브번호숨김\]/.test(String(raw || ""));
}

export function stripNumberVisibilityTags(raw?: string | null): string {
  return String(raw || "")
    .replace(/[ \t]*\[(?:번호숨김|서브번호숨김)\][ \t]*/g, " ")
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .trim();
}

export function applyNumberVisibilityTags(
  rawText: string,
  opts: { hideBadge?: boolean; hideSubNum?: boolean }
): string {
  let out = stripNumberVisibilityTags(rawText);
  const tags: string[] = [];
  if (opts.hideBadge) tags.push("[번호숨김]");
  if (opts.hideSubNum) tags.push("[서브번호숨김]");
  if (tags.length === 0) return out;
  return out ? `${out} ${tags.join(" ")}` : tags.join(" ");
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
