// src/app/(dashboard)/taxonomy-workbench/workbenchTypes.ts
"use client";

import React, { useEffect, useMemo, useRef } from "react";
import { formatText } from "@/app/exam/step2/examUtils";
import { typesetAdminMathInElement } from "@/lib/mathJaxFontConfig";
import { formatQNum, getCleanUrl } from "@/app/(dashboard)/taxonomy-editor/taxonomyUtils";

export type WorkbenchAxis = "curriculum" | "thinking";

export const HOLD_QUEUE_BOOK_KEY = "__WORKBENCH_HOLD_QUEUE__";

export type QueueFilterMode =
  | "ALL"
  | "HELD"
  | "NEEDS_LEAF"
  | "HAS_THK"
  | "NO_THK"
  | "UNCURATED";

export interface WorkbenchCategory {
  category_id: string;
  curriculum_version: string;
  depth1: string;
  depth2: string;
  depth3: string;
  depth4: string;
  depth5: string;
  depth6: string;
  depth7: string;
  full_path: string;
}

export interface WorkbenchItem {
  item_id: string;
  category_id: string;
  depth6: string | null;
  depth8: string | null;
  type: string | null;
}

export interface WorkbenchThinking {
  category_id: string;
  depth1: string;
  depth2: string;
  depth3: string;
  full_path: string;
  sort_order: number;
  is_active: boolean;
}

export interface NodeCountEntry {
  main: number;
  total: number;
}

export interface WorkbenchCountsBundle {
  byCurrLeaf: Record<string, NodeCountEntry>;
  byCurrCat: Record<string, NodeCountEntry>;
  byThk: Record<string, NodeCountEntry>;
}

export interface UndoSnapshotItem {
  questionId: string;
  taxonomy_id: string | null;
  item_id: string | null;
  taxonomy_name: string | null;
  thk_taxonomy_id: string | null;
  thk_taxonomy_name: string | null;
  target_grade_code: string | null;
  raw_source_tags: any;
}

export interface UndoHistoryEntry {
  label: string;
  axis: WorkbenchAxis;
  snapshots: UndoSnapshotItem[];
  createdAt: number;
}

export interface ResolvedCurriculumInfo {
  status: "EXACT_LEAF" | "CATEGORY_ONLY" | "UNKNOWN" | "UNCLASSIFIED";
  rawCode: string;
  effectiveLeafCode: string;
  categoryId: string;
  category: WorkbenchCategory | null;
  item: WorkbenchItem | null;
  leafTitle: string;
  parentTitle: string;
  breadcrumb: string;
  isE12Style: boolean;
}

export interface ResolvedThinkingInfo {
  hasThinking: boolean;
  code: string;
  node: WorkbenchThinking | null;
  leafTitle: string;
  breadcrumb: string;
}

export function sanitizeTaxCodeClient(raw: unknown): string {
  if (!raw) return "";
  const s = String(raw).trim();
  if (!s) return "";
  const upper = s.toUpperCase();
  if (["NULL", "UNDEFINED", "NONE", "미분류", "-"].includes(upper)) return "";
  return upper;
}

export function extractCuratedMeta(rawSourceTags: unknown): {
  curated: boolean;
  by?: string;
  at?: string;
} {
  if (!rawSourceTags) return { curated: false };
  let obj: any = rawSourceTags;
  if (typeof rawSourceTags === "string") {
    const trimmed = rawSourceTags.trim();
    if (!trimmed.startsWith("{")) return { curated: false };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return { curated: false };
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { curated: false };
  const tc = obj.taxonomy_curated;
  if (tc && typeof tc === "object" && tc.curated === true) {
    return {
      curated: true,
      by: typeof tc.by === "string" ? tc.by : undefined,
      at: typeof tc.at === "string" ? tc.at : undefined,
    };
  }
  return { curated: false };
}

export function extractHoldMeta(rawSourceTags: unknown): {
  held: boolean;
  by?: string;
  at?: string;
  axis?: WorkbenchAxis;
  source?: string;
  reason?: string;
} {
  if (!rawSourceTags) return { held: false };
  let obj: any = rawSourceTags;
  if (typeof rawSourceTags === "string") {
    const trimmed = rawSourceTags.trim();
    if (!trimmed.startsWith("{")) return { held: false };
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return { held: false };
    }
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { held: false };
  const th = obj.taxonomy_hold;
  if (th && typeof th === "object" && th.held === true) {
    return {
      held: true,
      by: typeof th.by === "string" ? th.by : undefined,
      at: typeof th.at === "string" ? th.at : undefined,
      axis: th.axis === "thinking" ? "thinking" : th.axis === "curriculum" ? "curriculum" : undefined,
      source: typeof th.source === "string" ? th.source : undefined,
      reason: typeof th.reason === "string" ? th.reason : undefined,
    };
  }
  return { held: false };
}

export function resolveQuestionCurriculumMeta(
  q: Record<string, any> | null | undefined,
  catByUpper: Map<string, WorkbenchCategory>,
  itemByUpper: Map<string, WorkbenchItem>,
  itemsByCatUpper: Map<string, WorkbenchItem[]>
): ResolvedCurriculumInfo {
  if (!q) {
    return {
      status: "UNCLASSIFIED",
      rawCode: "",
      effectiveLeafCode: "",
      categoryId: "",
      category: null,
      item: null,
      leafTitle: "미분류",
      parentTitle: "",
      breadcrumb: "교과 분류 정보 없음",
      isE12Style: false,
    };
  }

  const rawItem = sanitizeTaxCodeClient(q.item_id);
  const rawTax = sanitizeTaxCodeClient(q.taxonomy_id);
  const candidateCode =
    rawItem && itemByUpper.has(rawItem)
      ? rawItem
      : rawTax && !rawTax.startsWith("THK-")
        ? rawTax
        : rawItem && !rawItem.startsWith("THK-")
          ? rawItem
          : "";

  if (!candidateCode) {
    return {
      status: "UNCLASSIFIED",
      rawCode: "",
      effectiveLeafCode: "",
      categoryId: "",
      category: null,
      item: null,
      leafTitle: "교과 미분류",
      parentTitle: "",
      breadcrumb: "교과 분류가 지정되지 않았습니다",
      isE12Style: false,
    };
  }

  const hitItem = itemByUpper.get(candidateCode);
  if (hitItem) {
    const cat = catByUpper.get(hitItem.category_id.toUpperCase()) || null;
    const isE12 = !cat?.depth6 || /^E[12]\d/i.test(hitItem.category_id);
    const leafTitle =
      hitItem.depth8 ||
      hitItem.depth6 ||
      cat?.depth7 ||
      cat?.depth5 ||
      hitItem.item_id;
    const parentTitle = isE12
      ? cat?.depth5 || cat?.depth4 || ""
      : cat?.depth7 || cat?.depth6 || "";
    const parts = cat
      ? [
          cat.depth1,
          cat.depth2,
          cat.depth3,
          cat.depth4,
          cat.depth5,
          cat.depth6,
          cat.depth7,
          leafTitle !== cat.depth7 && leafTitle !== cat.depth6 ? leafTitle : "",
        ].filter(Boolean)
      : [leafTitle];

    return {
      status: "EXACT_LEAF",
      rawCode: candidateCode,
      effectiveLeafCode: hitItem.item_id,
      categoryId: hitItem.category_id,
      category: cat,
      item: hitItem,
      leafTitle,
      parentTitle,
      breadcrumb: parts.join(" > "),
      isE12Style: isE12,
    };
  }

  const hitCat = catByUpper.get(candidateCode);
  if (hitCat) {
    const isE12 = !hitCat.depth6 || /^E[12]\d/i.test(hitCat.category_id);
    const childItems = itemsByCatUpper.get(candidateCode) || [];
    const leafTitle =
      hitCat.depth7 || hitCat.depth6 || hitCat.depth5 || hitCat.category_id;
    const parts = [
      hitCat.depth1,
      hitCat.depth2,
      hitCat.depth3,
      hitCat.depth4,
      hitCat.depth5,
      hitCat.depth6,
      hitCat.depth7,
    ].filter(Boolean);

    // 하위 master_item 이 아예 없는 카테고리라면 그 자체가 실질적 말단
    return {
      status: childItems.length > 0 ? "CATEGORY_ONLY" : "EXACT_LEAF",
      rawCode: candidateCode,
      effectiveLeafCode: hitCat.category_id,
      categoryId: hitCat.category_id,
      category: hitCat,
      item: null,
      leafTitle,
      parentTitle: isE12 ? hitCat.depth4 : hitCat.depth6 || hitCat.depth5,
      breadcrumb: parts.join(" > "),
      isE12Style: isE12,
    };
  }

  // 마스터 테이블에 없는 레거시 코드 -> 상위 접두어로 카테고리 역추적
  const segs = candidateCode.replace(/_/g, "-").split("-");
  let fallbackCat: WorkbenchCategory | null = null;
  for (let cut = segs.length - 1; cut >= 3; cut--) {
    const tryCat = catByUpper.get(segs.slice(0, cut).join("-"));
    if (tryCat) {
      fallbackCat = tryCat;
      break;
    }
  }
  const rawName = String(q.taxonomy_name || "").trim();
  return {
    status: "UNKNOWN",
    rawCode: candidateCode,
    effectiveLeafCode: candidateCode,
    categoryId: fallbackCat?.category_id || "",
    category: fallbackCat,
    item: null,
    leafTitle: rawName || candidateCode,
    parentTitle: fallbackCat?.depth7 || fallbackCat?.depth5 || "",
    breadcrumb: fallbackCat
      ? `${[fallbackCat.depth1, fallbackCat.depth2, fallbackCat.depth3, fallbackCat.depth6, fallbackCat.depth7].filter(Boolean).join(" > ")} > [미등록 코드: ${candidateCode}]`
      : rawName || `미등록 분류 (${candidateCode})`,
    isE12Style: Boolean(fallbackCat && (!fallbackCat.depth6 || /^E[12]\d/i.test(fallbackCat.category_id))),
  };
}

export function resolveQuestionThinkingMeta(
  q: Record<string, any> | null | undefined,
  thkByUpper: Map<string, WorkbenchThinking>
): ResolvedThinkingInfo {
  if (!q) {
    return {
      hasThinking: false,
      code: "",
      node: null,
      leafTitle: "사고력 미지정",
      breadcrumb: "순수 교과 전용 (사고력 분류 없음)",
    };
  }

  const rawThk = sanitizeTaxCodeClient(q.thk_taxonomy_id);
  const rawTax = sanitizeTaxCodeClient(q.taxonomy_id);
  const code = rawThk || (rawTax.startsWith("THK-") ? rawTax : "");

  if (!code) {
    return {
      hasThinking: false,
      code: "",
      node: null,
      leafTitle: "교과 전용",
      breadcrumb: "지정된 사고력(THK) 분류 없음",
    };
  }

  const node = thkByUpper.get(code) || null;
  if (node) {
    return {
      hasThinking: true,
      code: node.category_id,
      node,
      leafTitle: node.depth3 || node.category_id,
      breadcrumb: node.full_path || `${node.depth1} > ${node.depth2} > ${node.depth3}`,
    };
  }

  const fallbackName = String(q.thk_taxonomy_name || "").trim();
  return {
    hasThinking: true,
    code,
    node: null,
    leafTitle: fallbackName || code,
    breadcrumb: fallbackName ? `${fallbackName} (${code})` : `미등록 사고력 코드 (${code})`,
  };
}

const EXTRA_OR_EVAL_OR_DERIV_BOOK_CLIENT_RE =
  /(?:추가\s*문제|추가\s*문항|_추가|추가_|쌍둥이|TWIN|유사|SIMILAR|파생|문제은행|주간\s*테스트|중간\s*테스트|분기\s*테스트|단원\s*테스트|단원\s*평가|분기\s*평가|중간\s*평가|입학\s*테스트|진단\s*평가|테스트|평가)/i;

const EXCLUDED_WORKBENCH_EVAL_CLIENT_RE = /(?:중간|분기)\s*(?:평가|테스트)/i;

const DRAFT_WORKBENCH_BOOK_CLIENT_RE =
  /개정\s*초안|개정판\s*초안|단원\s*초안|원고\s*배치|\(\s*(?:\d{4,8}\s*)?초안\s*\)|\[\s*(?:\d{4,8}\s*)?초안\s*\]/i;

/**
 * 분류 정밀 워크벤치에서 제외되는 중간평가·분기평가 여부 판별
 */
export function isExcludedWorkbenchEvalText(raw: unknown): boolean {
  const s = String(raw || "").normalize("NFC").trim();
  return Boolean(s && EXCLUDED_WORKBENCH_EVAL_CLIENT_RE.test(s));
}

/**
 * 전자칠판 가로 재배치용 개정 초안(DRAFT) 교재 여부 판별
 */
export function isWorkbenchDraftBookName(
  rawTitle: unknown,
  draftTitleSet?: Set<string>
): boolean {
  const title = String(rawTitle || "").normalize("NFC").trim();
  if (!title) return false;
  if (draftTitleSet?.has(title)) return true;
  return DRAFT_WORKBENCH_BOOK_CLIENT_RE.test(title);
}

/**
 * 기존 학원(로지카 학원: 초등로지카 PRO/MAX · 중등로지카 코어 등)의 출간/구판 주교재 및 워크북 여부 판별
 * - 전자칠판 가로 재배치 작업 중인 개정 초안(DRAFT) 교재는 노출 대상이므로 false 반환
 */
export function isLegacyAcademyMainOrWorkbookBookName(
  rawTitle: unknown,
  draftTitleSet?: Set<string>
): boolean {
  const title = String(rawTitle || "").normalize("NFC").trim();
  if (!title) return false;
  if (isWorkbenchDraftBookName(title, draftTitleSet)) return false;
  if (!/(?:로지카|LOGICA)/i.test(title)) return false;
  if (EXTRA_OR_EVAL_OR_DERIV_BOOK_CLIENT_RE.test(title)) return false;
  return true;
}

export function isLegacyAcademyMainOrWorkbookRowClient(
  q: Record<string, any> | null | undefined,
  excludedSet?: Set<string>,
  draftTitleSet?: Set<string>
): boolean {
  if (!q) return false;
  const bn = String(q.book_name || "").normalize("NFC").trim();
  const sb = String(q.source_book_name || "").normalize("NFC").trim();
  if (
    isExcludedWorkbenchEvalText(bn) ||
    isExcludedWorkbenchEvalText(sb) ||
    isExcludedWorkbenchEvalText(q.pdf_source)
  ) {
    return true;
  }
  if (
    (bn && isWorkbenchDraftBookName(bn, draftTitleSet)) ||
    (!bn && sb && isWorkbenchDraftBookName(sb, draftTitleSet))
  ) {
    return false;
  }
  const deriv = String(q.derivation_type || q.problem_type || "").trim().toUpperCase();
  const qNum = String(q.question_number || "").trim();
  if (
    ["DERIVED", "AI_GENERATED", "파생", "TWIN", "쌍둥이", "SIMILAR", "유사"].includes(
      deriv
    ) ||
    /-(?:TWIN|SIMILAR|T|S)\d+$/i.test(qNum)
  ) {
    return false;
  }
  if (bn && (excludedSet?.has(bn) || isLegacyAcademyMainOrWorkbookBookName(bn, draftTitleSet))) {
    return true;
  }
  if (!bn && sb && (excludedSet?.has(sb) || isLegacyAcademyMainOrWorkbookBookName(sb, draftTitleSet))) {
    return true;
  }
  if (
    bn &&
    sb &&
    (excludedSet?.has(sb) || isLegacyAcademyMainOrWorkbookBookName(sb, draftTitleSet)) &&
    !EXTRA_OR_EVAL_OR_DERIV_BOOK_CLIENT_RE.test(bn) &&
    !isWorkbenchDraftBookName(bn, draftTitleSet)
  ) {
    return true;
  }
  return false;
}

export function isExtraOrDerivedBookName(rawTitle: unknown): boolean {
  const title = String(rawTitle || "").normalize("NFC").trim();
  return Boolean(title && EXTRA_OR_EVAL_OR_DERIV_BOOK_CLIENT_RE.test(title));
}

export function detectBookGradeLabel(name: string): string {
  const s = String(name || "");
  if (/(?:^|[\s(])([KPSABCDEF])([1-9])?\s*단계/i.test(s)) {
    return "단계형";
  }
  if (
    /(?:고등|고[123]|수학\s*\(?(?:상|하)\)?|공통수학|수1|수2|미적분|확률과\s*통계|기하|대수|H[123])/i.test(
      s
    )
  ) {
    return "고등";
  }
  if (/(?:중등?\s*1|중1|(?:^|[^0-9])7\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|M1)/i.test(s)) return "중1";
  if (/(?:중등?\s*2|중2|(?:^|[^0-9])8\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|M2)/i.test(s)) return "중2";
  if (/(?:중등?\s*3|중3|(?:^|[^0-9])9\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|M3)/i.test(s)) return "중3";
  if (
    /(?:초등?\s*1|초1|(?:^|[^0-9])1\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*1[1-9](?:[^0-9]|$)|1\s*학년|E1)/i.test(
      s
    ) &&
    !s.includes("중")
  ) {
    return "초1";
  }
  if (
    /(?:초등?\s*2|초2|(?:^|[^0-9])2\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*2[1-9](?:[^0-9]|$)|2\s*학년|E2)/i.test(
      s
    ) &&
    !s.includes("중")
  ) {
    return "초2";
  }
  if (
    /(?:초등?\s*3|초3|(?:^|[^0-9])3\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*3[1-9](?:[^0-9]|$)|3\s*학년|E3)/i.test(
      s
    ) &&
    !s.includes("중")
  ) {
    return "초3";
  }
  if (
    /(?:초등?\s*4|초4|(?:^|[^0-9])4\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*4[1-9](?:[^0-9]|$)|4\s*학년|E4)/i.test(
      s
    )
  ) {
    return "초4";
  }
  if (
    /(?:초등?\s*5|초5|(?:^|[^0-9])5\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*5[1-9](?:[^0-9]|$)|5\s*학년|E5)/i.test(
      s
    )
  ) {
    return "초5";
  }
  if (
    /(?:초등?\s*6|초6|(?:^|[^0-9])6\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*6[1-9](?:[^0-9]|$)|6\s*학년|E6)/i.test(
      s
    )
  ) {
    return "초6";
  }
  return "기타";
}

export function getBoxWidthPct(box: unknown): string {
  if (!box || box === "null" || box === "undefined") return "auto";
  let parsed: any = box;
  for (let i = 0; i < 3; i++) {
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        break;
      }
    } else {
      break;
    }
  }
  if (parsed && typeof parsed === "object" && parsed.width) {
    const num = Number(parsed.width);
    if (Number.isFinite(num) && num > 0) {
      return `${Math.max(25, Math.min(100, Math.round(num)))}%`;
    }
  }
  return "auto";
}

export function difficultyBadgeClass(diff?: string | null): string {
  switch (String(diff || "").trim()) {
    case "최상":
      return "bg-rose-50 text-rose-700 border-rose-200";
    case "상":
      return "bg-orange-50 text-orange-700 border-orange-200";
    case "중":
      return "bg-sky-50 text-sky-700 border-sky-200";
    case "하":
      return "bg-emerald-50 text-emerald-700 border-emerald-200";
    case "최하":
      return "bg-teal-50 text-teal-700 border-teal-200";
    default:
      return "bg-slate-100 text-slate-600 border-slate-200";
  }
}

export function formatLocatorLabel(q: Record<string, any>): string {
  const page = q._tq_page_number ?? q.final_printed_page ?? q.detected_page_num;
  const qNum = formatQNum(
    q._tq_question_number ?? q.question_number,
    q._tq_sub_num ?? q.sub_num
  );
  const pageStr = page && String(page) !== "0" && String(page) !== "99999" ? `p.${page}` : "";
  const numStr = qNum ? `#${qNum}` : "";
  return [pageStr, numStr].filter(Boolean).join(" · ") || "문항";
}

export { getCleanUrl, formatQNum };

export const WorkbenchMathBlock = React.memo(function WorkbenchMathBlock({
  text,
  className,
  placeholder,
}: {
  text: string | null | undefined;
  className?: string;
  placeholder?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const html = useMemo(() => {
    const raw = String(text ?? "").trim();
    if (!raw) return "";
    return formatText(raw);
  }, [text]);

  useEffect(() => {
    if (!html || !ref.current) return;
    if (
      html.includes("$") ||
      html.includes("\\(") ||
      html.includes("\\[") ||
      html.includes("\\frac") ||
      html.includes("\\begin")
    ) {
      void typesetAdminMathInElement(ref.current);
    }
  }, [html]);

  if (!html) {
    return placeholder ? (
      <span className="text-xs italic text-slate-400">{placeholder}</span>
    ) : null;
  }

  return (
    <div
      ref={ref}
      className={className}
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
});
