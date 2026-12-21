"use client";

// src/app/(dashboard)/board-preview/page.tsx
// [임시 시뮬레이터] DB(question_db + question_db_n) 적재 문항·비문항 → 전자칠판(16:9 가로 화면) 상하 2~3분할 뷰어
// - A4 세로 교재 1쪽을 세로로 잘게 쪼개지 않고, [상단 / 중단 / 하단] 가로 띠 형태로 2~3개 풀폭 화면으로 분할합니다.
// - 300dpi 크롭 PNG 이미지를 원본 포인트(pt) 비례 실물 크기로 큼직하게 렌더링하여 칠판 확대 없이도 선명하게 보입니다.
// - 빈칸(\square, \boxed), 원문자(\bigcirc), 미크롭 표([표: ...]), 단계 태그([서술형], [방법 1], [식], [답])를 깨짐 없이 조판합니다.

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { applyInlineColorHighlightHtml, getCleanUrl } from "@/utils/examRenderUtils";
import { ensureAdminMathJaxLoaded, typesetAdminMathInElement } from "@/lib/mathJaxFontConfig";
import { normalizeLogicaSvgTypographyAndStyle } from "@/lib/logicaPublisherImageStyle";
import BoardPreviewBookSelector from "@/components/board-preview/BoardPreviewBookSelector";

type SplitMode = "auto_band" | "band_2" | "band_3" | "focus_1";
type SeriesThemeKey = "PRO" | "MAX" | "CHALK_DARK";
type ConceptViewMode = "card_image" | "reflow_text";
type InkTool = "pointer" | "pen" | "highlighter" | "eraser";
type MarkState = "" | "O" | "△" | "X";

interface PreviewProblem {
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

interface PreviewNonProblem {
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

type NpCategoryKey =
  | "CONCEPT_NOTE"
  | "LEARNING_GOAL"
  | "SUB_TOPIC"
  | "CHALLENGE_HINT"
  | "SOLVING_TIP"
  | "CONCEPT_BUBBLE"
  | "REFERENCE";

type NpVisibilityMap = Record<NpCategoryKey, boolean>;

const DEFAULT_NP_VISIBILITY: NpVisibilityMap = {
  CONCEPT_NOTE: true,
  LEARNING_GOAL: true,
  SUB_TOPIC: true,
  CHALLENGE_HINT: true,
  SOLVING_TIP: false,
  CONCEPT_BUBBLE: false,
  REFERENCE: false,
};

const NP_VISIBILITY_META: Array<{ key: NpCategoryKey; label: string; desc: string }> = [
  { key: "CONCEPT_NOTE", label: "개념 노트", desc: "핵심 개념 정리 · 개념 노트 · 공식 상자" },
  { key: "LEARNING_GOAL", label: "학습 목표", desc: "탐구 학습 목표 문장 표시" },
  { key: "SUB_TOPIC", label: "소주제 제목", desc: "1) 요일 구하기, 2) 날짜의 합 등 상위 소주제 캡슐" },
  { key: "CHALLENGE_HINT", label: "도전 힌트", desc: "도전 문제 해결전략 · 길잡이 힌트" },
  { key: "SOLVING_TIP", label: "풀이 팁/가이드", desc: "날개 풀이 팁 · 보조 가이드" },
  { key: "CONCEPT_BUBBLE", label: "개념 말풍선", desc: "캐릭터 말풍선 보충 설명" },
  { key: "REFERENCE", label: "학습 안내/참고", desc: "참고 자료 · 학습 안내" },
];

const NP_VISIBILITY_STORAGE_KEY = "logica_board_np_visibility_v2";

function classifyNonProblemCategory(np: PreviewNonProblem): Exclude<NpCategoryKey, "SUB_TOPIC"> {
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

type LogicalUnit =
  | {
      kind: "PROB_GROUP";
      id: string;
      qnum: string;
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

interface LandscapeSlide {
  slideIndex: number;
  totalInPage: number;
  bandLabel: string;
  pageNumber: number;
  units: LogicalUnit[];
  itemKeys: string[];
}

interface StrokePath {
  tool: "pen" | "highlighter";
  color: string;
  width: number;
  points: Array<{ x: number; y: number }>;
}

const SERIES_THEMES: Record<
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

const NP_TYPE_LABEL: Record<string, string> = {
  CONCEPT_NOTE: "개념 노트",
  SOLVING_TIP: "풀이 팁",
  LEARNING_GOAL: "학습 목표",
  CONCEPT_BUBBLE: "개념 말풍선",
  FORMULA_BOX: "공식 정리",
  REFERENCE: "참고 자료",
};

const DEMO_STUDENTS = ["김하윤", "박서준", "이지안", "최도윤", "정시우", "강서아"];
const MARK_CYCLE: MarkState[] = ["O", "△", "X", ""];

async function authHeaders(): Promise<Record<string, string>> {
  const { data } = await supabase.auth.getSession();
  const token = data?.session?.access_token;
  return token
    ? { Authorization: `Bearer ${token}`, "Content-Type": "application/json" }
    : { "Content-Type": "application/json" };
}

function normalizeImageScaleKey(rawSrc: string): string {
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

interface BoardImageScaleContextValue {
  scales: Record<string, number>;
  interactive: boolean;
  globalScale?: number;
  onCommitScale?: (imageKey: string, nextValue: number | null) => void;
}

const BoardImageScaleContext = React.createContext<BoardImageScaleContextValue>({
  scales: {},
  interactive: false,
});

/**
 * 300dpi 크롭 PNG 이미지를 원본 인디자인 포인트(pt) 비례 크기(기본 1pt ≈ 2.5px, 11pt 본문 ≈ 27px)로
 * 자동 확대 렌더링하되, 구버전 저해상도(96~144dpi) 레거시 이미지가 들어와도 작게 축소되지 않도록 보정합니다.
 * - 세로로 긴 이미지에서 CSS maxHeight + objectFit: contain 때문에 오른쪽에 빈 흰 박스가 남거나 확대가 막히던 문제를 해결했습니다.
 * - 각 이미지 위에서 [➖ / ➕ / ↔ 가로 최대 / ↺] 버튼 또는 우하단 드래그 핸들(↘)로 개별 강제 확대·축소 후 DB에 영구 저장할 수 있습니다.
 */
function SmartCropImg({
  src,
  scale = 1.0,
  maxHeightVh = 54,
  className = "",
  alt = "",
  disableResizeControls = false,
}: {
  src: string;
  scale?: number;
  maxHeightVh?: number;
  className?: string;
  alt?: string;
  disableResizeControls?: boolean;
}) {
  const [naturalDim, setNaturalDim] = useState<{ w: number; h: number } | null>(null);
  const [dragScale, setDragScale] = useState<number | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const ctx = React.useContext(BoardImageScaleContext);

  const cleanSrc = getCleanUrl(src);
  const imageKey = useMemo(() => normalizeImageScaleKey(src), [src]);
  const isHiDpiIngest = cleanSrc.includes("/ingest/");

  const savedCustom = ctx.scales[imageKey];
  const hasSavedCustom = typeof savedCustom === "number" && Number.isFinite(savedCustom);
  const activeCustom: number | null = dragScale !== null ? dragScale : hasSavedCustom ? savedCustom : null;
  const isFitFullWidth = activeCustom === -1 || scale >= 2.3;

  const baseUnscaledWidth = useMemo(() => {
    if (!naturalDim || naturalDim.w <= 0) return undefined;
    if (isHiDpiIngest) {
      const thinStripBoost = naturalDim.h > 0 && naturalDim.h <= 125 ? 1.16 : 1.0;
      return Math.max(80, Math.round(naturalDim.w * 0.62 * thinStripBoost));
    }
    const tinyLegacyBoost = naturalDim.w < 360 ? 1.75 : 1.42;
    return Math.max(80, Math.round(naturalDim.w * tinyLegacyBoost));
  }, [naturalDim, isHiDpiIngest]);

  const targetCssWidth = useMemo(() => {
    if (!baseUnscaledWidth || !naturalDim || isFitFullWidth) return undefined;
    // 개별 수동 배율(activeCustom > 0)이거나 상단 전체 배율이 '그림 최대(1.35)' 이상이면 세로 높이 제한(54vh)을 완전히 해제하여 강제 확대!
    if (activeCustom !== null && activeCustom > 0) {
      return Math.round(baseUnscaledWidth * activeCustom);
    }
    const desiredW = Math.round(baseUnscaledWidth * scale);
    if (scale >= 1.32) {
      return desiredW;
    }
    // 기본 자동 모드에서도 CSS objectFit: contain 대신 실제 가로폭을 비율대로 계산하여 오른쪽 빈 흰 여백 박스가 절대 생기지 않게 하고,
    // 생각 열기처럼 폭이 넓은 통문서 이미지(baseUnscaledWidth >= 650)는 기본 세로 허용치를 72vh로 넉넉히 부여
    const effVh =
      (baseUnscaledWidth >= 650 ? Math.max(maxHeightVh, 72) : maxHeightVh) * Math.min(1, scale / 1.15);
    const vhPx = ((typeof window !== "undefined" ? window.innerHeight : 900) * effVh) / 100;
    const projectedH = (desiredW * naturalDim.h) / Math.max(1, naturalDim.w);
    if (projectedH > vhPx && naturalDim.h > 0) {
      return Math.max(160, Math.round((vhPx * naturalDim.w) / naturalDim.h));
    }
    return desiredW;
  }, [baseUnscaledWidth, naturalDim, activeCustom, scale, maxHeightVh, isFitFullWidth]);

  const canResize = Boolean(ctx.interactive && ctx.onCommitScale && !disableResizeControls && imageKey);

  const getCurrentRenderedRatio = (): number => {
    const base = baseUnscaledWidth || 400;
    if (activeCustom !== null && activeCustom > 0) return activeCustom;
    const rectW = imgRef.current?.getBoundingClientRect().width;
    if (rectW && rectW > 20) {
      return Math.min(4.5, Math.max(0.3, rectW / base));
    }
    return scale;
  };

  const handleStepZoom = (delta: number) => {
    if (!ctx.onCommitScale) return;
    const cur = getCurrentRenderedRatio();
    const next = Math.round(Math.min(4.5, Math.max(0.3, cur + delta)) * 100) / 100;
    ctx.onCommitScale(imageKey, next);
  };

  const handleToggleFitWidth = () => {
    if (!ctx.onCommitScale) return;
    ctx.onCommitScale(imageKey, activeCustom === -1 ? null : -1);
  };

  const handleResetScale = () => {
    if (!ctx.onCommitScale) return;
    ctx.onCommitScale(imageKey, null);
  };

  const handleResizeDragStart = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!canResize || !ctx.onCommitScale) return;
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = imgRef.current?.getBoundingClientRect().width || targetCssWidth || 360;
    const base = baseUnscaledWidth || Math.max(160, startW);
    let latestRatio = Math.round(Math.min(4.5, Math.max(0.3, startW / base)) * 100) / 100;
    setDragScale(latestRatio);

    const onMove = (ev: PointerEvent) => {
      const nextW = Math.max(110, startW + (ev.clientX - startX));
      latestRatio = Math.round(Math.min(4.5, Math.max(0.3, nextW / base)) * 100) / 100;
      setDragScale(latestRatio);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDragScale(null);
      ctx.onCommitScale?.(imageKey, latestRatio);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const imgEl = (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      ref={imgRef}
      src={cleanSrc}
      alt={alt}
      onLoad={(e) => {
        const w = e.currentTarget.naturalWidth;
        const h = e.currentTarget.naturalHeight;
        if (w > 0 && h > 0) setNaturalDim({ w, h });
      }}
      style={
        isFitFullWidth
          ? {
              width: "9999px",
              maxWidth: "100%",
              height: "auto",
              display: "block",
            }
          : targetCssWidth
            ? {
                width: `${targetCssWidth}px`,
                maxWidth: "100%",
                height: "auto",
                display: "block",
              }
            : {
                maxWidth: "100%",
                maxHeight: `${Math.round(maxHeightVh * Math.min(1, scale / 1.15))}vh`,
                height: "auto",
                display: "block",
              }
      }
      className={className}
    />
  );

  if (!canResize) {
    return imgEl;
  }

  const badgeLabel =
    activeCustom === -1
      ? "가로 100%"
      : activeCustom !== null
        ? `${Math.round(activeCustom * 100)}%`
        : null;

  return (
    <div
      className="relative group/crop inline-block w-fit align-top max-w-full"
    >
      {imgEl}

      {/* 마우스 오버 시(또는 수동 배율 적용 중) 우상단 개별 이미지 강제 크기 조절 미니 툴바 */}
      <div
        onClick={(e) => e.stopPropagation()}
        className={`absolute top-1.5 right-1.5 z-10 flex items-center gap-1 rounded-full bg-slate-900/85 text-white px-2 py-0.5 text-[11px] font-extrabold shadow-md backdrop-blur-2xs transition-opacity ${
          dragScale !== null
            ? "opacity-100"
            : activeCustom !== null
              ? "opacity-85 group-hover/crop:opacity-100"
              : "opacity-0 group-hover/crop:opacity-100"
        }`}
      >
        <button
          type="button"
          onClick={() => handleStepZoom(-0.2)}
          className="px-1.5 py-0.5 rounded hover:bg-white/20 leading-none"
          title="이 이미지 축소 (-20%)"
        >
          ➖
        </button>
        <span className="px-1 text-[10.5px] text-sky-300 select-none">
          {badgeLabel || "크기"}
        </span>
        <button
          type="button"
          onClick={() => handleStepZoom(0.25)}
          className="px-1.5 py-0.5 rounded hover:bg-white/20 leading-none"
          title="이 이미지 강제 확대 (+25%, 세로 제한 해제)"
        >
          ➕
        </button>
        <button
          type="button"
          onClick={handleToggleFitWidth}
          className={`px-1.5 py-0.5 rounded leading-none ${
            activeCustom === -1 ? "bg-amber-400 text-slate-950" : "hover:bg-white/20 text-amber-300"
          }`}
          title="칠판 카드 가로 폭 100%에 맞춰 강제 최대 확대"
        >
          ↔ 가로최대
        </button>
        {activeCustom !== null && (
          <button
            type="button"
            onClick={handleResetScale}
            className="px-1.5 py-0.5 rounded hover:bg-rose-500/40 text-slate-300 hover:text-white leading-none"
            title="수동 배율을 해제하고 기본 크기로 되돌립니다"
          >
            ↺
          </button>
        )}
      </div>

      {/* 우하단 모서리 드래그 리사이즈 핸들 */}
      <div
        onPointerDown={handleResizeDragStart}
        title="모서리를 잡고 좌우로 드래그하여 이미지 크기를 자유롭게 늘리거나 줄입니다 (자동 저장)"
        className={`absolute bottom-1 right-1 z-10 w-5 h-5 rounded-md bg-slate-900/80 hover:bg-sky-500 text-white hover:text-slate-950 flex items-center justify-center text-[11px] font-black cursor-nwse-resize shadow-xs select-none transition-opacity ${
          dragScale !== null ? "opacity-100 bg-sky-400 text-slate-950" : "opacity-0 group-hover/crop:opacity-100"
        }`}
      >
        ↘
      </div>
    </div>
  );
}

/** 중첩 대괄호 '[표: [a | b] / [c | d]]' 블록을 깔끔한 HTML 표로 변환 */
function replaceBalancedTableBlocks(input: string, dark: boolean): string {
  if (!input.includes("[표:")) return input;
  let out = "";
  let pos = 0;
  const n = input.length;

  while (pos < n) {
    const idx = input.indexOf("[표:", pos);
    if (idx < 0) {
      out += input.slice(pos);
      break;
    }
    out += input.slice(pos, idx);
    let depth = 0;
    let end = -1;
    for (let k = idx; k < n; k++) {
      if (input[k] === "[") depth++;
      else if (input[k] === "]") {
        depth--;
        if (depth === 0) {
          end = k + 1;
          break;
        }
      }
    }
    if (end < 0) {
      out += input.slice(idx);
      break;
    }

    const inner = input.slice(idx + 3, end - 1).trim();
    const rowMatches = inner.match(/\[[^\[\]]*\]/g);
    if (!rowMatches || rowMatches.length === 0) {
      pos = end;
      continue;
    }
    const borderCol = dark ? "#475569" : "#cbd5e1";
    const headBg = dark ? "#1e293b" : "#f1f5f9";
    const cellBg = dark ? "#0f172a" : "#ffffff";
    let tableHtml = `<div style="margin:10px 0;overflow-x:auto;"><table style="border-collapse:collapse;border:2px solid ${borderCol};background:${cellBg};font-size:0.92em;"><tbody>`;
    rowMatches.forEach((rm, rIdx) => {
      const cells = rm
        .slice(1, -1)
        .split("|")
        .map((c) => c.trim());
      tableHtml += "<tr>";
      cells.forEach((c) => {
        const bg = rIdx === 0 ? headBg : cellBg;
        const fw = rIdx === 0 ? "800" : "600";
        const disp = c === "□" ? "@@BLANK_1@@" : c === "▢" ? "@@BIG_BLANK_1@@" : c;
        tableHtml += `<td style="border:1.5px solid ${borderCol};background:${bg};padding:6px 14px;text-align:center;font-weight:${fw};min-width:2.4em;">${disp}</td>`;
      });
      tableHtml += "</tr>";
    });
    tableHtml += "</tbody></table></div>";
    out += tableHtml;
    pos = end;
  }
  return out;
}

const CIRCLED_NUMS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";
const CIRCLED_JAMO_KEYS = "ㄱㄴㄷㄹㅁㅂㅅㅇㅈㅊㅋㅌㅍㅎ";
const CIRCLED_JAMO_VALS = "㉠㉡㉢㉣㉤㉥㉦㉧㉨㉩㉪㉫㉬㉭";
const CIRCLED_SYLL_KEYS = "가나다라마바사아자차카타파하";
const CIRCLED_SYLL_VALS = "㉮㉯㉰㉱㉲㉳㉴㉵㉶㉷㉸㉹㉺㉻";

function convertCircledToken(rawInner: string): string {
  const t = String(rawInner || "").trim();
  if (!t) return "○";
  if (/^\d+$/.test(t)) {
    const n = parseInt(t, 10);
    if (n === 0) return "⓪";
    if (n >= 1 && n <= 20) return CIRCLED_NUMS[n - 1];
  }
  if (t.length === 1) {
    const jIdx = CIRCLED_JAMO_KEYS.indexOf(t);
    if (jIdx >= 0) return CIRCLED_JAMO_VALS[jIdx];
    const sIdx = CIRCLED_SYLL_KEYS.indexOf(t);
    if (sIdx >= 0) return CIRCLED_SYLL_VALS[sIdx];
    const code = t.charCodeAt(0);
    if (code >= 65 && code <= 90) return String.fromCodePoint(0x24b6 + (code - 65));
    if (code >= 97 && code <= 122) return String.fromCodePoint(0x24d0 + (code - 97));
  }
  return `(${t})`;
}

function stripEmptyPairedDollarSpans(input: string): string {
  if (!input.includes("$")) return input;
  let out = "";
  let i = 0;
  const n = input.length;
  while (i < n) {
    if (input[i] === "\\" && i + 1 < n && input[i + 1] === "$") {
      out += "\\$";
      i += 2;
      continue;
    }
    if (input[i] === "$") {
      if (i + 1 < n && input[i + 1] === "$") {
        const closeDisp = input.indexOf("$$", i + 2);
        if (closeDisp >= 0) {
          const inner = input.slice(i + 2, closeDisp);
          out += inner.trim().length > 0 ? input.slice(i, closeDisp + 2) : " ";
          i = closeDisp + 2;
          continue;
        }
      }
      let j = i + 1;
      let closeIdx = -1;
      while (j < n) {
        if (input[j] === "\\" && j + 1 < n && input[j + 1] === "$") {
          j += 2;
          continue;
        }
        if (input[j] === "$") {
          closeIdx = j;
          break;
        }
        j++;
      }
      if (closeIdx >= 0) {
        const inner = input.slice(i + 1, closeIdx);
        out += inner.trim().length > 0 ? input.slice(i, closeIdx + 1) : " ";
        i = closeIdx + 1;
        continue;
      }
    }
    out += input[i];
    i++;
  }
  return out;
}

function repairArrayPreambleBraces(input: string): string {
  if (!input.includes("\\begin{array}{")) return input;
  const marker = "\\begin{array}{";
  let out = "";
  let pos = 0;
  while (pos < input.length) {
    const idx = input.indexOf(marker, pos);
    if (idx < 0) {
      out += input.slice(pos);
      break;
    }
    const braceStart = idx + marker.length - 1;
    out += input.slice(pos, braceStart + 1);
    let depth = 1;
    let k = braceStart + 1;
    let repaired = false;
    while (k < input.length && depth > 0) {
      const ch = input[k];
      if (ch === "\\" && k + 1 < input.length) {
        const nextCh = input[k + 1];
        if (nextCh === "{" || nextCh === "}") {
          k += 2;
          continue;
        }
        if (nextCh === "\\" && depth === 1) {
          out += input.slice(braceStart + 1, k) + "}";
          pos = k;
          repaired = true;
          break;
        }
      }
      if (ch === "{") {
        depth++;
      } else if (ch === "}") {
        depth--;
        if (depth === 0) {
          out += input.slice(braceStart + 1, k + 1);
          pos = k + 1;
          repaired = true;
          break;
        }
      } else if (ch === "&" && depth === 1) {
        out += input.slice(braceStart + 1, k) + "}";
        pos = k;
        repaired = true;
        break;
      }
      k++;
    }
    if (!repaired) {
      out += input.slice(braceStart + 1, k);
      pos = k;
    }
  }
  return out;
}

const KNOWN_DOUBLE_ESCAPED_CMD_RE =
  /\\\\+(?=(?:times|div|d?frac|tfrac|square|boxed|bigcirc|circ|odot|heartsuit|diamondsuit|spadesuit|clubsuit|triangle|blacktriangle|triangledown|angle|overline|underline|sqrt|cdot|cdots|ldots|dots|vdots|rightarrow|leftarrow|leftrightarrow|Rightarrow|Leftarrow|xrightarrow|xleftarrow|phantom|text|mathrm|mathbf|le|leq|ge|geq|ne|neq|pm|mp|sim|approx|cancel|bcancel|enclose)\b)/g;

const MATH_SPAN_TOKEN_RE =
  /\$\$[\s\S]+?\$\$|\\\[[\s\S]+?\\\]|\\\([\s\S]+?\\\)|\$(?:\\.|[^$\\])+\$/g;

function sanitizeProseOutsideMath(seg: string): string {
  if (!seg) return seg;
  let t = seg;
  t = t.replace(KNOWN_DOUBLE_ESCAPED_CMD_RE, "\\");
  t = t.replace(/(\d+(?:\.\d+)?)\s*\^\s*(?:\{\s*\\circ\s*\}|\\circ\b)/g, (_m, deg: string) => `$${deg}^{\\circ}$`);
  t = t.replace(/\^\s*(?:\{\s*\\circ\s*\}|\\circ\b)/g, "°");
  t = t.replace(/([+-]?\d*\\(?:d|t)?frac\{[^{}]+\}\{[^{}]+\})/g, (frac) =>
    `$${frac.replace(/\\frac(?![a-zA-Z])/g, "\\dfrac")}$`
  );
  t = t
    .replace(/\\times\b/g, "×")
    .replace(/\\div\b/g, "÷")
    .replace(/\\cdots\b/g, "⋯")
    .replace(/\\ldots\b/g, "…")
    .replace(/\\dots\b/g, "…")
    .replace(/\\cdot\b/g, "·")
    .replace(/\\rightarrow\b/g, "→")
    .replace(/\\longrightarrow\b/g, "⟶")
    .replace(/\\leftarrow\b/g, "←")
    .replace(/\\leftrightarrow\b/g, "↔")
    .replace(/\\Rightarrow\b/g, "⇒")
    .replace(/\\blacktriangle\b/g, "▲")
    .replace(/\\triangle\b/g, "△")
    .replace(/\\angle\b/g, "∠")
    .replace(/\\circ\b/g, "°")
    .replace(/\\pm\b/g, "±")
    .replace(/\\neq?\b/g, "≠")
    .replace(/\\leq?\b/g, "≤")
    .replace(/\\geq?\b/g, "≥")
    .replace(/\\approx\b/g, "≈")
    .replace(/\\sim\b/g, "∼");
  return t;
}

const INLINE_MATH_COLOR_MAP: Record<string, string> = {
  주황글자: "#f7941d",
  주황색: "#f7941d",
  주황: "#f7941d",
  색칠: "#f7941d",
  노랑: "#ca8a04",
  빨강: "#dc2626",
  파랑: "#2563eb",
  초록: "#059669",
  보라: "#9333ea",
  분홍: "#db2777",
};

function sanitizeInsideMathSpan(span: string): string {
  let m = span;
  const hasEnv = /\\begin\s*\{/.test(m);
  if (!hasEnv) {
    m = m.replace(KNOWN_DOUBLE_ESCAPED_CMD_RE, "\\");
  } else {
    m = m.replace(/\\\\\\+(?=[A-Za-z])/g, "\\");
    m = m.replace(/([${(+\-=<>0-9])\\\\(?=(?:d?frac|tfrac|times|div|heartsuit|diamondsuit|odot|circ)\b)/g, "$1\\");
  }
  m = m.replace(/\\frac(?![a-zA-Z])/g, "\\dfrac").replace(/\\dd+frac(?![a-zA-Z])/g, "\\dfrac");
  for (let pass = 0; pass < 3; pass++) {
    const prevM = m;
    m = m
      .replace(
        /(?<!\*)\*\*([^\*\n]+?)\*\*(?!\*)/g,
        (_m, inner: string) => `{\\class{logica-extra-bold}{${inner}}}`
      )
      .replace(
        /\[(?:굵게|볼드):([^\[\]\n]+)\]/g,
        (_m, inner: string) => `{\\class{logica-extra-bold}{${inner}}}`
      )
      .replace(
        /\[(주황글자|주황색|주황|색칠|노랑|빨강|파랑|초록|보라|분홍):([^\[\]\n]+)\]/g,
        (_m, k: string, inner: string) => `{\\color{${INLINE_MATH_COLOR_MAP[k] || "#f7941d"}}{${inner}}}`
      )
      .replace(
        /\[(?:색상:)?(#[0-9a-fA-F]{3}(?:[0-9a-fA-F]{3})?):([^\[\]\n]+)\]/g,
        (_m, hex: string, inner: string) => `{\\color{${hex}}{${inner}}}`
      );
    if (m === prevM) break;
  }
  m = m.replace(/(^|[^\\])%/g, "$1\\%");
  return m;
}

function preSanitizeBoardLatex(raw: string): string {
  let s = raw;
  s = s.replace(/[\u20A9\u00A5\uFF3C](?=[A-Za-z]+|[\[\]()$%{}_^])/g, "\\");
  s = s.replace(/\^\s*[\r\n]+\s*circ\b/g, "^\\circ");
  s = s.replace(/\\square(km|cm|mm|kg|mL|m|g|L)\b/g, "\\square\\text{ $1}");
  s = s.replace(/\\(pi|bigstar|star|circ)(km|cm|mm)\b/g, "\\$1\\text{ $2}");
  s = s.replace(/\\(?:textcircled|circled)\s*\{([^{}]*)\}/g, (_m, inner: string) => convertCircledToken(inner));
  s = s
    .replace(/\\CIRCLE\b/g, "●")
    .replace(/\\hexagon\b/g, "⬡")
    .replace(/\\blackstar\b/g, "\\bigstar")
    .replace(/\\wasythinast\b/g, "\\ast")
    .replace(/\\textcent\b/g, "\\text{¢}");
  s = stripEmptyPairedDollarSpans(s);
  s = repairArrayPreambleBraces(s);

  {
    let wrapped = "";
    let last = 0;
    MATH_SPAN_TOKEN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    const bareEnvRe = /\\begin\{(array|aligned|cases|matrix|pmatrix|bmatrix|vmatrix)\}[\s\S]*?\\end\{\1\}/g;
    while ((match = MATH_SPAN_TOKEN_RE.exec(s)) !== null) {
      const before = s.slice(last, match.index);
      wrapped += before.replace(bareEnvRe, (envBlock) => `$${envBlock}$`);
      wrapped += match[0];
      last = match.index + match[0].length;
    }
    wrapped += s.slice(last).replace(bareEnvRe, (envBlock) => `$${envBlock}$`);
    s = wrapped;
  }

  let result = "";
  let cursor = 0;
  MATH_SPAN_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = MATH_SPAN_TOKEN_RE.exec(s)) !== null) {
    result += sanitizeProseOutsideMath(s.slice(cursor, m.index));
    result += sanitizeInsideMathSpan(m[0]);
    cursor = m.index + m[0].length;
  }
  result += sanitizeProseOutsideMath(s.slice(cursor));
  return result;
}

/**
 * 수식($...$) 내부 최상위(중괄호 깊이 0)의 \square 및 \boxed{\phantom{...}} 는 칠판 네모 빈칸 토큰으로 분리하고,
 * 분수(\frac{\square}{5})나 세로셈(\begin{array}...\end{array}) 내부의 \square 는 MathJax가 그릴 수 있도록 \boxed{\phantom{0}} 로 치환
 */
const SMALL_BLANK_PROMPT_TAIL_RE = /^\s*(?:안에|안의|안은|안이|안(?![가-힣])|에\s*알맞은|표(?![가-힣]))/;

/**
 * 발문 안내용('□ 안에', '□표') 및 세로셈(\begin{array})을 제외한
 * 답안 필기용 작은 빈칸(□, $\square$, \square, 분수 내부 \square / \boxed{\phantom{...}})을 필기용 둥근 큰 빈칸(▢)으로 안전하게 변환합니다.
 */
function normalizePairedShapeSquares(raw: string): string {
  if (!raw) return raw;
  let s = raw
    .replace(/\[(?:빈\s*네모|흰\s*네모|작은\s*네모|네모\s*기호)\]/g, "▫")
    .replace(/\[(?:검은\s*네모|색칠\s*네모)\]/g, "■");

  if (!/[■▪◾]/.test(s) && !s.includes("\\blacksquare")) {
    return s;
  }

  const WSQ = "(?:\\$\\s*\\\\square\\s*\\$|\\\\square\\b|□)";
  const BSQ = "(?:\\$\\s*\\\\blacksquare\\s*\\$|\\\\blacksquare\\b|[■▪◾])";

  s = s.replace(new RegExp(`(${WSQ})(?=\\s*(?:와|과|나|이나|,|·|/)\\s*${BSQ})`, "g"), "▫");
  s = s.replace(new RegExp(`(${BSQ}\\s*(?:와|과|나|이나|,|·|/)\\s*)(?:${WSQ})`, "g"), "$1▫");

  for (let pass = 0; pass < 5; pass++) {
    const prev = s;
    s = s.replace(new RegExp(`((?:${BSQ}|▫)[ \\t]+)(?:${WSQ})(?![ \\t]*[=+\\-×÷<>])`, "g"), "$1▫");
    s = s.replace(
      new RegExp(`(^|[^=+\\-×÷<> \\t])([ \\t]*)(?:${WSQ})([ \\t]+(?:${BSQ}|▫))`, "gm"),
      "$1$2▫$3"
    );
    if (s === prev) break;
  }

  s = s.replace(
    new RegExp(
      `(^|[^=+\\-×÷<>→⇒ \\t])([ \\t]*)(?:${WSQ})(?=\\s*\\d+\\s*개|(?:가|는|은|를|을|의|도|만)(?=[\\s,.:;?!)\\]]|$))`,
      "gm"
    ),
    "$1$2▫"
  );

  return s;
}

function replaceConvertibleSmallBlanksWithBig(raw: string): string {
  if (!raw) return raw;
  // 0) 검은 네모(■)와 짝을 이루는 도형 기호용 빈 네모(▫)는 답안 빈칸이 아니므로 먼저 보호
  let s = normalizePairedShapeSquares(raw);
  // 1) 단독 수식 빈칸($\square$, $\boxed{\phantom{...}}$) 우선 변환
  s = s.replace(
    /\$\s*(?:\\square|\\boxed\{\\phantom\{([^{}]*)\}\})\s*\$/g,
    (m, ph: string | undefined, offset: number, full: string) => {
      if (SMALL_BLANK_PROMPT_TAIL_RE.test(full.slice(offset + m.length))) return m;
      return (ph || "").length >= 4 ? "[큰빈칸:2]" : "▢";
    }
  );

  // 2) 수식 블록 내부(\dfrac{\square}{6} 등 분수 내부 포함, \begin{array} 세로셈 제외) vs 수식 바깥 분리 변환
  let out = "";
  let last = 0;
  MATH_SPAN_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  const replaceOutside = (chunk: string, baseOffset: number, fullStr: string) =>
    chunk.replace(/\\square\b|□/g, (m, localOff: number) => {
      const after = fullStr.slice(baseOffset + localOff + m.length);
      if (SMALL_BLANK_PROMPT_TAIL_RE.test(after)) return m;
      return "▢";
    });

  while ((match = MATH_SPAN_TOKEN_RE.exec(s)) !== null) {
    out += replaceOutside(s.slice(last, match.index), last, s);
    const span = match[0];
    if (
      span.startsWith("$") &&
      !span.startsWith("$$") &&
      !/\\begin\s*\{/.test(span) &&
      !span.includes("\n") &&
      (span.includes("\\square") || span.includes("□") || span.includes("\\boxed{\\phantom{"))
    ) {
      const inner = span
        .slice(1, -1)
        .replace(/\\boxed\{\\phantom\{([^{}]*)\}\}/g, (_bm, ph: string) =>
          (ph || "").length >= 4 ? "[큰빈칸:2]" : "▢"
        )
        .replace(/\\square(?![A-Za-z])/g, "▢")
        .replace(/□/g, "▢");
      out += `$${inner}$`;
    } else {
      out += span;
    }
    last = match.index + span.length;
  }
  out += replaceOutside(s.slice(last), last, s);
  return out;
}

function hasConvertibleSmallBlanks(raw: string): boolean {
  if (!raw || (!raw.includes("□") && !raw.includes("\\square") && !raw.includes("\\boxed"))) return false;
  return replaceConvertibleSmallBlanksWithBig(raw) !== raw;
}

let pdfJs3LoadPromise: Promise<any> | null = null;

function ensurePdfJs3Loaded(): Promise<any> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("브라우저 환경에서만 PDF 렌더링이 가능합니다."));
  }
  if ((window as any).pdfjsLib) {
    return Promise.resolve((window as any).pdfjsLib);
  }
  if (pdfJs3LoadPromise) return pdfJs3LoadPromise;

  pdfJs3LoadPromise = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js";
    script.async = true;
    script.onload = () => {
      const lib = (window as any).pdfjsLib;
      if (!lib) {
        pdfJs3LoadPromise = null;
        reject(new Error("PDF.js 라이브러리를 초기화하지 못했습니다."));
        return;
      }
      lib.GlobalWorkerOptions.workerSrc =
        "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
      resolve(lib);
    };
    script.onerror = () => {
      pdfJs3LoadPromise = null;
      reject(new Error("PDF.js 스크립트 로드에 실패했습니다."));
    };
    document.head.appendChild(script);
  });
  return pdfJs3LoadPromise;
}

function extractRecoverableStrippedVisualText(
  questionWithVisual: string | null | undefined,
  curQuestion: string,
  curQuestion2: string
): string {
  const full = String(questionWithVisual || "").trim();
  if (!full) return "";
  const qNorm = curQuestion.replace(/\s+/g, " ").trim();
  const fullNorm = full.replace(/\s+/g, " ").trim();
  if (!fullNorm || fullNorm === qNorm) return "";

  let remainder = "";
  if (qNorm && fullNorm.startsWith(qNorm)) {
    remainder = fullNorm.slice(qNorm.length).trim();
  } else {
    const qNoTrailingMarker = qNorm.replace(/\s*\(\s*\d+\s*\)\s*$/, "").trim();
    if (qNoTrailingMarker.length >= 6 && fullNorm.startsWith(qNoTrailingMarker)) {
      remainder = fullNorm.slice(qNoTrailingMarker.length).trim();
    }
  }
  if (!remainder || remainder.startsWith("[표:") || remainder.length > 130) return "";

  const cleanedNoSubPrefix = remainder.replace(/^\(\s*\d+\s*\)\s*/, "").trim();
  const candidate = replaceConvertibleSmallBlanksWithBig(cleanedNoSubPrefix || remainder)
    .replace(/\s+/g, " ")
    .trim();
  if (!candidate) return "";

  const plainCheck = candidate.replace(/[▢□$\s\\a-zA-Z{}]/g, "");
  if (
    (plainCheck.length >= 2 && curQuestion.includes(plainCheck)) ||
    (plainCheck.length >= 2 && curQuestion2.includes(plainCheck)) ||
    (curQuestion2.trim() && curQuestion2.replace(/\s+/g, " ").includes(candidate))
  ) {
    return "";
  }
  return candidate;
}

interface PdfPtRect {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface PdfTextSpanBox extends PdfPtRect {
  str: string;
}

type CropDragHandle = "move" | "draw" | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

function PdfRetargetCropPanel({
  slot,
  problem,
  pageNumForCrop,
  sourceMeta,
  initialBox,
  recoverableText,
  onApplyCrop,
  onInsertStemFigure,
  onClose,
}: {
  slot: "img1" | "img2";
  problem: PreviewProblem;
  pageNumForCrop: number;
  sourceMeta: Record<string, any> | null;
  initialBox: Record<string, any> | null;
  recoverableText: string;
  onApplyCrop: (
    slot: "img1" | "img2",
    publicUrl: string,
    nextBox: Record<string, any>,
    separatedTextForQ2?: string
  ) => void;
  onInsertStemFigure?: (tagType: "도형" | "오른쪽도형", publicUrl: string) => void;
  onClose: () => void;
}) {
  const [loading, setLoading] = useState(true);
  const [applying, setApplying] = useState(false);
  const [errMsg, setErrMsg] = useState<string | null>(null);
  const [pageSize, setPageSize] = useState<{ w: number; h: number }>({ w: 637.8, h: 850.39 });
  const [activePdfPage, setActivePdfPage] = useState<number>(
    () => Number(initialBox?.page) || pageNumForCrop || problem.page_number || 1
  );
  const [pageLabel, setPageLabel] = useState<string>(
    () => String(Number(initialBox?.page) || pageNumForCrop || problem.page_number || 1)
  );
  const [figureBoxes, setFigureBoxes] = useState<Array<PdfPtRect & { type?: string }>>([]);
  const [blankRects, setBlankRects] = useState<PdfPtRect[]>([]);
  const [textSpans, setTextSpans] = useState<PdfTextSpanBox[]>([]);
  const [cropBox, setCropBox] = useState<PdfPtRect>({ x1: 80, y1: 140, x2: 320, y2: 280 });
  const [originBox, setOriginBox] = useState<PdfPtRect>({ x1: 80, y1: 140, x2: 320, y2: 280 });
  const [previewDataUrl, setPreviewDataUrl] = useState<string>("");
  const [attachStrippedToQ2, setAttachStrippedToQ2] = useState<boolean>(false);

  const hiDpiCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const scrollWrapRef = useRef<HTMLDivElement | null>(null);
  const overlayRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    handle: CropDragHandle;
    startPtX: number;
    startPtY: number;
    startBox: PdfPtRect;
  } | null>(null);

  const DPI = 300;
  const PT_TO_PX = DPI / 72;

  const clampRect = useCallback(
    (r: PdfPtRect, pw = pageSize.w, ph = pageSize.h): PdfPtRect => {
      const minX = Math.max(0, Math.min(pw - 8, Math.min(r.x1, r.x2)));
      const maxX = Math.min(pw, Math.max(minX + 8, Math.max(r.x1, r.x2)));
      const minY = Math.max(0, Math.min(ph - 8, Math.min(r.y1, r.y2)));
      const maxY = Math.min(ph, Math.max(minY + 8, Math.max(r.y1, r.y2)));
      return {
        x1: Math.round(minX * 100) / 100,
        y1: Math.round(minY * 100) / 100,
        x2: Math.round(maxX * 100) / 100,
        y2: Math.round(maxY * 100) / 100,
      };
    },
    [pageSize.w, pageSize.h]
  );

  useEffect(() => {
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      setErrMsg(null);
      try {
        const qs = new URLSearchParams({
          mode: "pdf_crop_context",
          page_number: String(activePdfPage || pageNumForCrop || problem.page_number),
          question_id: problem.question_id || "",
        });
        if (sourceMeta?.book_id) qs.set("book_id", String(sourceMeta.book_id));
        if (sourceMeta?.batch_id) qs.set("batch_id", String(sourceMeta.batch_id));
        if (problem.staging_id) qs.set("staging_id", String(problem.staging_id));

        const [ctxRes, pdfjsLib] = await Promise.all([
          fetch(`/api/board-preview?${qs.toString()}`, { headers: await authHeaders() }),
          ensurePdfJs3Loaded(),
        ]);
        const ctxJson = await ctxRes.json();
        if (!ctxRes.ok || !ctxJson?.success || !ctxJson?.pdf_base64) {
          throw new Error(ctxJson?.error || "원본 PDF 페이지를 불러올 수 없습니다.");
        }
        if (cancelled) return;

        const binStr = atob(ctxJson.pdf_base64);
        const pdfData = new Uint8Array(binStr.length);
        for (let i = 0; i < binStr.length; i++) pdfData[i] = binStr.charCodeAt(i);

        const pdfDoc = await pdfjsLib.getDocument({
          data: pdfData,
          cMapUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/cmaps/",
          cMapPacked: true,
          standardFontDataUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/standard_fonts/",
        }).promise;
        const page = await pdfDoc.getPage(1);
        if (cancelled) return;

        const vp1 = page.getViewport({ scale: 1.0 });
        const pw = Number(ctxJson.page_width) || vp1.width || 637.8;
        const ph = Number(ctxJson.page_height) || vp1.height || 850.39;

        const hiVp = page.getViewport({ scale: PT_TO_PX });
        const offCanvas = document.createElement("canvas");
        offCanvas.width = Math.round(hiVp.width);
        offCanvas.height = Math.round(hiVp.height);
        const offCtx = offCanvas.getContext("2d");
        if (!offCtx) throw new Error("캔버스 컨텍스트를 생성할 수 없습니다.");
        offCtx.fillStyle = "#ffffff";
        offCtx.fillRect(0, 0, offCanvas.width, offCanvas.height);
        await page.render({ canvasContext: offCtx, viewport: hiVp }).promise;
        if (cancelled) return;

        const spans: PdfTextSpanBox[] = [];
        try {
          const tc = await page.getTextContent();
          for (const item of tc?.items || []) {
            const txt = String(item?.str ?? "");
            if (!txt.trim()) continue;
            const tr = pdfjsLib.Util.transform(vp1.transform, item.transform);
            const fontH = Math.hypot(tr[2], tr[3]) || Math.abs(Number(item.height)) || 11;
            const sx1 = Number(tr[4]);
            const syBase = Number(tr[5]);
            const sw = Math.max(2, Number(item.width) || txt.length * fontH * 0.55);
            spans.push({
              x1: sx1,
              y1: syBase - fontH * 0.88,
              x2: sx1 + sw,
              y2: syBase + fontH * 0.22,
              str: txt,
            });
          }
        } catch {
          /* 텍스트 레이어가 없어도 드래그 및 coords.json 기반 타겟팅 동작 */
        }

        hiDpiCanvasRef.current = offCanvas;
        setPageSize({ w: pw, h: ph });
        setPageLabel(String(ctxJson.page_name || pageNumForCrop));
        const figs: Array<PdfPtRect & { type?: string }> = Array.isArray(ctxJson.figure_boxes)
          ? ctxJson.figure_boxes
          : [];
        const rects: PdfPtRect[] = Array.isArray(ctxJson.blank_rects) ? ctxJson.blank_rects : [];
        setFigureBoxes(figs);
        setBlankRects(rects);
        setTextSpans(spans);

        const isSameAsInitialBoxPage =
          !initialBox?.page || Number(initialBox.page) === Number(activePdfPage);
        let initRect: PdfPtRect;
        if (
          isSameAsInitialBoxPage &&
          initialBox &&
          Number.isFinite(Number(initialBox.x1)) &&
          Number.isFinite(Number(initialBox.y1)) &&
          Number.isFinite(Number(initialBox.x2)) &&
          Number.isFinite(Number(initialBox.y2)) &&
          Number(initialBox.x2) > Number(initialBox.x1) + 4 &&
          Number(initialBox.y2) > Number(initialBox.y1) + 4
        ) {
          initRect = {
            x1: Number(initialBox.x1),
            y1: Number(initialBox.y1),
            x2: Number(initialBox.x2),
            y2: Number(initialBox.y2),
          };
        } else if (figs.length > 0) {
          const f0 = figs[0];
          initRect = { x1: f0.x1 - 4, y1: f0.y1 - 4, x2: f0.x2 + 4, y2: f0.y2 + 4 };
        } else {
          initRect = { x1: 75, y1: 140, x2: Math.min(pw - 60, 480), y2: 310 };
        }
        const safeInit = {
          x1: Math.max(0, Math.min(pw - 10, initRect.x1)),
          y1: Math.max(0, Math.min(ph - 10, initRect.y1)),
          x2: Math.min(pw, Math.max(initRect.x1 + 10, initRect.x2)),
          y2: Math.min(ph, Math.max(initRect.y1 + 10, initRect.y2)),
        };
        setOriginBox(safeInit);
        setCropBox(safeInit);
        setLoading(false);

        requestAnimationFrame(() => {
          const disp = displayCanvasRef.current;
          if (disp && hiDpiCanvasRef.current) {
            disp.width = hiDpiCanvasRef.current.width;
            disp.height = hiDpiCanvasRef.current.height;
            const dCtx = disp.getContext("2d");
            if (dCtx) dCtx.drawImage(hiDpiCanvasRef.current, 0, 0);
          }
          const wrap = scrollWrapRef.current;
          if (wrap && disp) {
            const centerRatio = ((safeInit.y1 + safeInit.y2) * 0.5) / ph;
            const targetScroll = centerRatio * wrap.scrollHeight - wrap.clientHeight * 0.45;
            wrap.scrollTop = Math.max(0, targetScroll);
          }
        });
      } catch (e: any) {
        if (!cancelled) {
          setErrMsg(e?.message || "원본 PDF 로드 실패");
          setLoading(false);
        }
      }
    };
    void load();
    return () => {
      cancelled = true;
    };
  }, [
    activePdfPage,
    pageNumForCrop,
    problem.page_number,
    problem.question_id,
    problem.staging_id,
    sourceMeta,
    initialBox,
    PT_TO_PX,
  ]);

  // 선택 영역 변경 시 실시간 300dpi 크롭 미리보기 갱신
  useEffect(() => {
    const srcCanvas = hiDpiCanvasRef.current;
    if (!srcCanvas || loading) return;
    const sx = Math.max(0, Math.round(cropBox.x1 * PT_TO_PX));
    const sy = Math.max(0, Math.round(cropBox.y1 * PT_TO_PX));
    const sw = Math.max(12, Math.min(srcCanvas.width - sx, Math.round((cropBox.x2 - cropBox.x1) * PT_TO_PX)));
    const sh = Math.max(12, Math.min(srcCanvas.height - sy, Math.round((cropBox.y2 - cropBox.y1) * PT_TO_PX)));
    const pv = document.createElement("canvas");
    pv.width = sw;
    pv.height = sh;
    const pCtx = pv.getContext("2d");
    if (!pCtx) return;
    pCtx.fillStyle = "#ffffff";
    pCtx.fillRect(0, 0, sw, sh);
    pCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
    setPreviewDataUrl(pv.toDataURL("image/png"));
  }, [cropBox, loading, PT_TO_PX]);

  // 인디자인 PDF에서 (1)~(9)의 숫자가 외곽선 벡터로 분리되어 '(' 와 ')' 만 텍스트 레이어에 남는 경우까지 모두 감지
  const findNearestParenSubMarker = (base: PdfPtRect): PdfPtRect | null => {
    const boxW = base.x2 - base.x1;
    const midX = (base.x1 + base.x2) * 0.5;
    const colMinX = boxW > 280 ? 42 : midX < pageSize.w * 0.5 ? 42 : pageSize.w * 0.49;
    const colMaxX = boxW > 280 ? pageSize.w - 38 : midX < pageSize.w * 0.5 ? pageSize.w * 0.515 : pageSize.w - 38;

    const candidates: PdfPtRect[] = [];
    for (const sp of textSpans) {
      const t = sp.str.trim();
      if (/^\(\s*\d{1,2}\s*\)$/.test(t)) {
        candidates.push({ x1: sp.x1, y1: sp.y1, x2: sp.x2, y2: sp.y2 });
      }
    }
    const opens = textSpans.filter((s) => s.str.includes("("));
    const closes = textSpans.filter((s) => s.str.includes(")"));
    for (const ob of opens) {
      for (const cb of closes) {
        if (Math.abs(cb.y1 - ob.y1) <= 3.0 && cb.x1 - ob.x1 >= 4.0 && cb.x2 - ob.x1 <= 30.0) {
          candidates.push({
            x1: ob.x1,
            y1: Math.min(ob.y1, cb.y1),
            x2: cb.x2,
            y2: Math.max(ob.y2, cb.y2),
          });
        }
      }
    }

    const valid = candidates.filter(
      (mk) =>
        mk.x1 >= colMinX &&
        mk.x2 <= Math.min(colMaxX, base.x1 + 45) &&
        mk.x1 >= base.x1 - 88 &&
        mk.y1 >= base.y1 - 72 &&
        mk.y2 <= base.y2 + 12
    );
    if (valid.length === 0) return null;
    valid.sort(
      (a, b) =>
        Math.abs(a.x1 - base.x1) +
        Math.abs(a.y1 - base.y1) -
        (Math.abs(b.x1 - base.x1) + Math.abs(b.y1 - base.y1))
    );
    return valid[0];
  };

  // 0) 원클릭: 우측·하단은 그대로 두고 좌상단 서브번호 '(1)'~'(6)' 만 잘림 없이 포함하도록 타겟팅
  const handleAutoIncludeSubMarkerOnly = () => {
    const mk = findNearestParenSubMarker(cropBox);
    if (!mk) {
      setCropBox((b) => clampRect({ ...b, x1: b.x1 - 18, y1: b.y1 - 12 }));
      return;
    }
    setCropBox((b) =>
      clampRect({
        x1: Math.min(b.x1, mk.x1 - 3.6),
        y1: Math.min(b.y1, mk.y1 - 3.2),
        x2: Math.max(b.x2, mk.x2 + 2.5),
        y2: Math.max(b.y2, mk.y2 + 2.5),
      })
    );
  };

  // 1) 원클릭: 소문항 번호((1)/(2)) + 도형 + 옆/아래 식·빈칸까지 잘림 없이 전체 포함 타겟팅
  const handleAutoTargetFullExpression = () => {
    const base = cropBox;
    const boxW = base.x2 - base.x1;
    const midX = (base.x1 + base.x2) * 0.5;
    const colMinX = boxW > 270 ? 48 : midX < pageSize.w * 0.5 ? 48 : pageSize.w * 0.5;
    const colMaxX = boxW > 270 ? pageSize.w - 42 : midX < pageSize.w * 0.5 ? pageSize.w * 0.515 : pageSize.w - 38;

    let nx1 = base.x1;
    let ny1 = base.y1;
    let nx2 = base.x2;
    let ny2 = base.y2;

    // (a) 좌상단 소문항 번호 '(1)'~'(6)' 포함 (숫자가 외곽선 벡터인 경우도 포함)
    const subMk = findNearestParenSubMarker(base);
    if (subMk) {
      nx1 = Math.min(nx1, subMk.x1);
      ny1 = Math.min(ny1, subMk.y1);
      nx2 = Math.max(nx2, subMk.x2);
      ny2 = Math.max(ny2, subMk.y2);
    }

    // (b) 같은 행(우측 인라인) 또는 바로 아래(<= 20pt) 빈칸 사각형(Rectangle) 포함
    for (const r of blankRects) {
      if (r.x1 < colMinX || r.x2 > colMaxX) continue;
      const sameRow = r.y2 >= ny1 - 4 && r.y1 <= ny2 + 4;
      const rightBelow =
        r.y1 >= ny2 - 4 && r.y1 <= ny2 + 20 && r.x1 >= nx1 - 24 && r.x2 <= Math.max(nx2 + 45, colMaxX);
      if (sameRow || rightBelow) {
        nx1 = Math.min(nx1, r.x1);
        ny1 = Math.min(ny1, r.y1);
        nx2 = Math.max(nx2, r.x2);
        ny2 = Math.max(ny2, r.y2);
      }
    }

    // (c) 확장된 y 밴드와 같은 행에 있는 인라인 텍스트('예각 : ... 개', '㉠=...°' 등) 및 경계에 걸친 글자 전체 포함
    for (let pass = 0; pass < 2; pass++) {
      for (const sp of textSpans) {
        if (sp.x1 < colMinX - 4 || sp.x2 > colMaxX + 4) continue;
        const sameBand =
          sp.y2 >= ny1 + 1 &&
          sp.y1 <= ny2 - 1 &&
          sp.x1 >= nx1 - 12 &&
          sp.x2 <= colMaxX;
        const ix1 = Math.max(nx1, sp.x1);
        const iy1 = Math.max(ny1, sp.y1);
        const ix2 = Math.min(nx2, sp.x2);
        const iy2 = Math.min(ny2, sp.y2);
        const partiallySliced = ix2 > ix1 + 0.3 && iy2 > iy1 + 0.3;
        if (sameBand || partiallySliced) {
          nx1 = Math.min(nx1, sp.x1);
          ny1 = Math.min(ny1, sp.y1);
          nx2 = Math.max(nx2, sp.x2);
          ny2 = Math.max(ny2, sp.y2);
        }
      }
    }

    setAttachStrippedToQ2(false);
    setCropBox(clampRect({ x1: nx1 - 3.8, y1: ny1 - 3.5, x2: nx2 + 4.0, y2: ny2 + 3.5 }));
  };

  // 2) 원클릭: 글자('예', '둔', '(2)' 등) 침범 없이 순수 도형만 타이트하게 타겟팅 (+생략된 식은 하단 발문으로 복원)
  const handleAutoTargetPureFigure = () => {
    const base = cropBox;
    const candidates = figureBoxes.filter((f) => {
      const w = f.x2 - f.x1;
      const h = f.y2 - f.y1;
      if (w < 32 && h < 32) return false;
      const ix1 = Math.max(base.x1, f.x1);
      const iy1 = Math.max(base.y1, f.y1);
      const ix2 = Math.min(base.x2, f.x2);
      const iy2 = Math.min(base.y2, f.y2);
      if (ix2 <= ix1 || iy2 <= iy1) return false;
      const inter = (ix2 - ix1) * (iy2 - iy1);
      const fArea = Math.max(1, w * h);
      return inter / fArea >= 0.3 && w <= (base.x2 - base.x1) * 1.65 && h <= (base.y2 - base.y1) * 1.65;
    });

    let fx1 = base.x1;
    let fy1 = base.y1;
    let fx2 = base.x2;
    let fy2 = base.y2;

    if (candidates.length > 0) {
      fx1 = Math.min(...candidates.map((c) => c.x1));
      fy1 = Math.min(...candidates.map((c) => c.y1));
      fx2 = Math.max(...candidates.map((c) => c.x2));
      fy2 = Math.max(...candidates.map((c) => c.y2));
    }

    let padLeft = 3.2;
    let padRight = 3.2;
    let padTop = 3.2;
    let padBottom = 3.2;
    for (const sp of textSpans) {
      const cx = (sp.x1 + sp.x2) * 0.5;
      const cy = (sp.y1 + sp.y2) * 0.5;
      const insideFigure = cx >= fx1 + 1 && cx <= fx2 - 1 && cy >= fy1 + 1 && cy <= fy2 - 1;
      if (insideFigure) continue;
      if (sp.y2 >= fy1 - 3 && sp.y1 <= fy2 + 3) {
        if (sp.x1 >= fx2 - 1 && sp.x1 - fx2 < padRight + 1) {
          padRight = Math.max(0.8, sp.x1 - fx2 - 1.2);
        }
        if (sp.x2 <= fx1 + 1 && fx1 - sp.x2 < padLeft + 1) {
          padLeft = Math.max(0.8, fx1 - sp.x2 - 1.2);
        }
      }
      if (sp.x2 >= fx1 - 3 && sp.x1 <= fx2 + 3) {
        if (sp.y1 >= fy2 - 1 && sp.y1 - fy2 < padBottom + 1) {
          padBottom = Math.max(0.8, sp.y1 - fy2 - 1.2);
        }
        if (sp.y2 <= fy1 + 1 && fy1 - sp.y2 < padTop + 1) {
          padTop = Math.max(0.8, fy1 - sp.y2 - 1.2);
        }
      }
    }

    if (recoverableText) setAttachStrippedToQ2(true);
    setCropBox(
      clampRect({
        x1: fx1 - padLeft,
        y1: fy1 - padTop,
        x2: fx2 + padRight,
        y2: fy2 + padBottom,
      })
    );
  };

  const clientToPdfPt = (clientX: number, clientY: number): { x: number; y: number } => {
    const el = overlayRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    const rx = r.width > 0 ? (clientX - r.left) / r.width : 0;
    const ry = r.height > 0 ? (clientY - r.top) / r.height : 0;
    return {
      x: Math.max(0, Math.min(pageSize.w, rx * pageSize.w)),
      y: Math.max(0, Math.min(pageSize.h, ry * pageSize.h)),
    };
  };

  const startPointerDrag = (e: React.PointerEvent<HTMLElement>, handle: CropDragHandle) => {
    e.preventDefault();
    e.stopPropagation();
    const pt = clientToPdfPt(e.clientX, e.clientY);
    const startBox =
      handle === "draw" ? { x1: pt.x, y1: pt.y, x2: pt.x + 8, y2: pt.y + 8 } : { ...cropBox };
    dragRef.current = {
      handle,
      startPtX: pt.x,
      startPtY: pt.y,
      startBox,
    };
    if (handle === "draw") {
      setCropBox(clampRect(startBox));
    }
    try {
      overlayRef.current?.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const st = dragRef.current;
    if (!st) return;
    const pt = clientToPdfPt(e.clientX, e.clientY);
    const dx = pt.x - st.startPtX;
    const dy = pt.y - st.startPtY;
    const b = st.startBox;

    if (st.handle === "move") {
      const w = b.x2 - b.x1;
      const h = b.y2 - b.y1;
      const nx1 = Math.max(0, Math.min(pageSize.w - w, b.x1 + dx));
      const ny1 = Math.max(0, Math.min(pageSize.h - h, b.y1 + dy));
      setCropBox(clampRect({ x1: nx1, y1: ny1, x2: nx1 + w, y2: ny1 + h }));
      return;
    }

    if (st.handle === "draw") {
      setCropBox(clampRect({ x1: st.startPtX, y1: st.startPtY, x2: pt.x, y2: pt.y }));
      return;
    }

    let { x1, y1, x2, y2 } = b;
    if (st.handle.includes("w")) x1 = Math.min(x2 - 8, b.x1 + dx);
    if (st.handle.includes("e")) x2 = Math.max(x1 + 8, b.x2 + dx);
    if (st.handle.includes("n")) y1 = Math.min(y2 - 8, b.y1 + dy);
    if (st.handle.includes("s")) y2 = Math.max(y1 + 8, b.y2 + dy);
    setCropBox(clampRect({ x1, y1, x2, y2 }));
  };

  const handlePointerEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    try {
      overlayRef.current?.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  };

  const handleConfirmApply = async () => {
    const srcCanvas = hiDpiCanvasRef.current;
    if (!srcCanvas) return;
    setApplying(true);
    try {
      const sx = Math.max(0, Math.round(cropBox.x1 * PT_TO_PX));
      const sy = Math.max(0, Math.round(cropBox.y1 * PT_TO_PX));
      const sw = Math.max(12, Math.min(srcCanvas.width - sx, Math.round((cropBox.x2 - cropBox.x1) * PT_TO_PX)));
      const sh = Math.max(12, Math.min(srcCanvas.height - sy, Math.round((cropBox.y2 - cropBox.y1) * PT_TO_PX)));

      const outCanvas = document.createElement("canvas");
      outCanvas.width = sw;
      outCanvas.height = sh;
      const outCtx = outCanvas.getContext("2d");
      if (!outCtx) throw new Error("출력 캔버스 생성 실패");
      outCtx.fillStyle = "#ffffff";
      outCtx.fillRect(0, 0, sw, sh);
      outCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

      const dataUrl = outCanvas.toDataURL("image/png");
      const fileName = `recrop_p${pageLabel}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`;

      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "upload_image",
          imageBase64: dataUrl,
          fileName,
          contentType: "image/png",
          hiDpiIngest: true,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json?.publicUrl) {
        throw new Error(json?.error || "300dpi 재크롭 이미지 업로드에 실패했습니다.");
      }

      const nextBox: Record<string, any> = {
        ...(initialBox && typeof initialBox === "object" ? initialBox : {}),
        x1: cropBox.x1,
        y1: cropBox.y1,
        x2: cropBox.x2,
        y2: cropBox.y2,
        width: Math.round((cropBox.x2 - cropBox.x1) * 100) / 100,
        height: Math.round((cropBox.y2 - cropBox.y1) * 100) / 100,
        page: pageLabel,
        page_width: pageSize.w,
        page_height: pageSize.h,
        dpi: DPI,
        file: json.storagePath || `ingest/${fileName}`,
        norm: [
          Number((cropBox.x1 / pageSize.w).toFixed(4)),
          Number((cropBox.y1 / pageSize.h).toFixed(4)),
          Number((cropBox.x2 / pageSize.w).toFixed(4)),
          Number((cropBox.y2 / pageSize.h).toFixed(4)),
        ],
      };

      onApplyCrop(
        slot,
        json.publicUrl,
        nextBox,
        attachStrippedToQ2 && recoverableText ? recoverableText : undefined
      );
    } catch (e: any) {
      alert(e?.message || "원본 PDF 재타겟팅 적용 중 오류가 발생했습니다.");
    } finally {
      setApplying(false);
    }
  };

  const handleUploadAndInsertStemTag = async (tagType: "도형" | "오른쪽도형") => {
    if (!onInsertStemFigure) return;
    const srcCanvas = hiDpiCanvasRef.current;
    if (!srcCanvas) return;
    setApplying(true);
    try {
      const sx = Math.max(0, Math.round(cropBox.x1 * PT_TO_PX));
      const sy = Math.max(0, Math.round(cropBox.y1 * PT_TO_PX));
      const sw = Math.max(12, Math.min(srcCanvas.width - sx, Math.round((cropBox.x2 - cropBox.x1) * PT_TO_PX)));
      const sh = Math.max(12, Math.min(srcCanvas.height - sy, Math.round((cropBox.y2 - cropBox.y1) * PT_TO_PX)));

      const outCanvas = document.createElement("canvas");
      outCanvas.width = sw;
      outCanvas.height = sh;
      const outCtx = outCanvas.getContext("2d");
      if (!outCtx) throw new Error("출력 캔버스 생성 실패");
      outCtx.fillStyle = "#ffffff";
      outCtx.fillRect(0, 0, sw, sh);
      outCtx.drawImage(srcCanvas, sx, sy, sw, sh, 0, 0, sw, sh);

      const dataUrl = outCanvas.toDataURL("image/png");
      const fileName = `stemfig_p${pageLabel}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.png`;

      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "upload_image",
          imageBase64: dataUrl,
          fileName,
          contentType: "image/png",
          hiDpiIngest: true,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json?.publicUrl) {
        throw new Error(json?.error || "300dpi 본문 도형 업로드에 실패했습니다.");
      }
      onInsertStemFigure(tagType, json.publicUrl);
    } catch (e: any) {
      alert(e?.message || "본문 도형 삽입 중 오류가 발생했습니다.");
    } finally {
      setApplying(false);
    }
  };

  const leftPct = (cropBox.x1 / pageSize.w) * 100;
  const topPct = (cropBox.y1 / pageSize.h) * 100;
  const widthPct = ((cropBox.x2 - cropBox.x1) / pageSize.w) * 100;
  const heightPct = ((cropBox.y2 - cropBox.y1) / pageSize.h) * 100;

  return (
    <div className="rounded-xl border-2 border-indigo-400 bg-white p-3.5 space-y-3 shadow-md">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 pb-2.5">
        <div className="flex items-center gap-2 flex-wrap">
          <span className="px-2.5 py-0.5 rounded-md bg-indigo-600 text-white text-xs font-black">
            🎯 원본 PDF 300dpi 정밀 재타겟팅 ({slot === "img1" ? "메인 이미지" : "보조 이미지"} · p.{pageLabel})
          </span>
          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 overflow-hidden">
            <button
              type="button"
              disabled={loading || activePdfPage <= 1}
              onClick={() => setActivePdfPage((p) => Math.max(1, p - 1))}
              className="px-2 py-0.5 text-[11px] font-extrabold text-slate-700 hover:bg-slate-200 disabled:opacity-40"
              title="인디자인 양면 펼침 등으로 도형이 이전 쪽에 있을 때 이전 PDF 쪽을 엽니다"
            >
              ◀ 이전 쪽
            </button>
            <span className="px-2 py-0.5 text-[11px] font-black text-indigo-700 border-x border-slate-200 bg-white">
              p.{activePdfPage}
            </span>
            <button
              type="button"
              disabled={loading}
              onClick={() => setActivePdfPage((p) => p + 1)}
              className="px-2 py-0.5 text-[11px] font-extrabold text-slate-700 hover:bg-slate-200 disabled:opacity-40"
              title="인디자인 양면 펼침 등으로 도형이 다음 쪽(예: 62쪽 문항의 63쪽 도형)에 있을 때 다음 PDF 쪽을 엽니다"
            >
              다음 쪽 ▶
            </button>
          </div>
          <span className="text-[11px] font-semibold text-slate-500">
            파란 테두리·모서리를 드래그하거나 아래 원클릭 자동 타겟팅 버튼을 누르세요
          </span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-extrabold"
        >
          ✕ 접기
        </button>
      </div>

      {loading ? (
        <div className="py-12 text-center text-xs font-bold text-indigo-700 animate-pulse">
          원본 벡터 PDF 페이지(p.{activePdfPage})를 300dpi로 불러오는 중입니다...
        </div>
      ) : errMsg ? (
        <div className="rounded-lg bg-rose-50 border border-rose-200 p-3 text-xs font-bold text-rose-700">
          ⚠️ {errMsg}
        </div>
      ) : (
        <>
          {/* 원클릭 스마트 자동 타겟팅 + 미세 확장 툴바 */}
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={handleAutoIncludeSubMarkerOnly}
              className="px-2.5 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-700 text-white text-xs font-black shadow-2xs"
              title="우측·하단 경계는 유지하고 좌상단의 잘리거나 빠진 서브번호 '(1)'~'(6)' 만 온전히 포함하도록 잡습니다"
            >
              🔢 서브번호 포함 타겟팅
            </button>
            <button
              type="button"
              onClick={handleAutoTargetFullExpression}
              className="px-2.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-2xs"
              title="소문항 번호((1)/(2)) + 도형 + 같은 줄/바로 아래의 잘린 식·빈칸('예각 : □개' 등)까지 글자 잘림 없이 한 번에 감쌉니다"
            >
              🎯 식·빈칸·번호까지 전체 포함
            </button>
            <button
              type="button"
              onClick={handleAutoTargetPureFigure}
              className="px-2.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black shadow-2xs"
              title="주변 글자('예', '둔', '(2)' 등)가 끼어들지 않게 순수 도형만 타이트하게 잡고, 잘린 식은 하단 텍스트로 분리합니다"
            >
              🎯 순수 도형만 타겟팅{recoverableText ? " (+식 텍스트 분리)" : ""}
            </button>
            <div className="h-4 w-px bg-slate-200 mx-0.5" />
            <button
              type="button"
              onClick={() => setCropBox((b) => clampRect({ ...b, x1: b.x1 - 16 }))}
              className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold"
            >
              ◀ 좌 확장
            </button>
            <button
              type="button"
              onClick={() => setCropBox((b) => clampRect({ ...b, x2: b.x2 + 24 }))}
              className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold"
            >
              우 확장 ▶
            </button>
            <button
              type="button"
              onClick={() => setCropBox((b) => clampRect({ ...b, y1: b.y1 - 14 }))}
              className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold"
            >
              ▲ 상 확장
            </button>
            <button
              type="button"
              onClick={() => setCropBox((b) => clampRect({ ...b, y2: b.y2 + 20 }))}
              className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-700 text-[11px] font-extrabold"
            >
              ▼ 하 확장
            </button>
            <button
              type="button"
              onClick={() => {
                setAttachStrippedToQ2(false);
                setCropBox(originBox);
              }}
              className="px-2 py-1 rounded-md bg-white hover:bg-slate-100 border border-slate-200 text-slate-500 text-[11px] font-bold"
            >
              ↺ 초기 영역
            </button>
          </div>

          {recoverableText && (
            <label className="flex items-center gap-2 rounded-lg bg-amber-50 border border-amber-200 px-3 py-1.5 text-xs font-bold text-amber-900 cursor-pointer">
              <input
                type="checkbox"
                checked={attachStrippedToQ2}
                onChange={(e) => setAttachStrippedToQ2(e.target.checked)}
                className="rounded border-amber-400 text-indigo-600"
              />
              <span>
                크롭 적용 시 원본에서 생략된 식·빈칸(<code className="px-1 rounded bg-white border">{recoverableText}</code>)을{" "}
                <strong>3. 하단 추가 발문</strong>에 함께 채우기 (도형만 크롭할 때 유용)
              </span>
            </label>
          )}

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
            {/* 좌측: 원본 PDF 페이지 드래그 뷰어 */}
            <div
              ref={scrollWrapRef}
              className="lg:col-span-8 max-h-[380px] overflow-y-auto rounded-xl border border-slate-300 bg-slate-200 p-2"
            >
              <div
                ref={overlayRef}
                onPointerDown={(e) => startPointerDrag(e, "draw")}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onPointerCancel={handlePointerEnd}
                className="relative w-full bg-white shadow-sm cursor-crosshair select-none touch-none overflow-hidden"
              >
                <canvas ref={displayCanvasRef} className="w-full h-auto block pointer-events-none" />

                {/* 크롭 선택 박스 + 8방향 드래그 핸들 */}
                <div
                  onPointerDown={(e) => startPointerDrag(e, "move")}
                  style={{
                    left: `${leftPct}%`,
                    top: `${topPct}%`,
                    width: `${widthPct}%`,
                    height: `${heightPct}%`,
                    boxShadow: "0 0 0 9999px rgba(15, 23, 42, 0.42)",
                  }}
                  className="absolute border-2 border-indigo-500 cursor-move"
                >
                  {(
                    [
                      ["nw", "-top-1.5 -left-1.5 cursor-nwse-resize"],
                      ["n", "-top-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize"],
                      ["ne", "-top-1.5 -right-1.5 cursor-nesw-resize"],
                      ["e", "top-1/2 -right-1.5 -translate-y-1/2 cursor-ew-resize"],
                      ["se", "-bottom-1.5 -right-1.5 cursor-nwse-resize"],
                      ["s", "-bottom-1.5 left-1/2 -translate-x-1/2 cursor-ns-resize"],
                      ["sw", "-bottom-1.5 -left-1.5 cursor-nesw-resize"],
                      ["w", "top-1/2 -left-1.5 -translate-y-1/2 cursor-ew-resize"],
                    ] as const
                  ).map(([hKey, posCls]) => (
                    <div
                      key={hKey}
                      onPointerDown={(e) => startPointerDrag(e, hKey)}
                      className={`absolute w-3 h-3 rounded-xs bg-white border-2 border-indigo-600 shadow-xs ${posCls}`}
                    />
                  ))}
                </div>
              </div>
            </div>

            {/* 우측: 실시간 300dpi 크롭 결과 미리보기 + 확정 버튼 */}
            <div className="lg:col-span-4 rounded-xl border border-indigo-200 bg-indigo-50/50 p-3 space-y-2.5">
              <div className="flex items-center justify-between">
                <span className="text-xs font-black text-indigo-900">🔍 300dpi 크롭 미리보기</span>
                <span className="text-[10px] font-mono font-bold text-slate-500">
                  {Math.round(cropBox.x2 - cropBox.x1)}×{Math.round(cropBox.y2 - cropBox.y1)}pt
                </span>
              </div>
              <div className="rounded-lg border border-slate-200 bg-white p-2.5 min-h-[120px] max-h-[230px] overflow-auto flex items-center justify-center">
                {previewDataUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={previewDataUrl} alt="300dpi 크롭 미리보기" className="max-w-full max-h-[205px] object-contain" />
                ) : (
                  <span className="text-xs text-slate-400">영역을 선택하세요</span>
                )}
              </div>
              <button
                type="button"
                disabled={applying}
                onClick={() => void handleConfirmApply()}
                className="w-full py-2 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-sm disabled:opacity-50"
              >
                {applying ? "300dpi 크롭 업로드 중..." : "✅ 이 영역으로 300dpi 고화질 적용"}
              </button>
              {onInsertStemFigure && (
                <div className="grid grid-cols-2 gap-1.5">
                  <button
                    type="button"
                    disabled={applying}
                    onClick={() => void handleUploadAndInsertStemTag("도형")}
                    className="py-1.5 px-2 rounded-lg bg-white hover:bg-emerald-50 border border-emerald-300 text-emerald-800 text-[11px] font-black shadow-2xs disabled:opacity-50"
                    title="메인/보조 슬롯을 덮어쓰지 않고 1. 문제 텍스트 커서 위치에 독립 [도형:URL] 카드로 추가합니다 (발문 안에 그림이 2개 이상일 때 유용)"
                  >
                    ➕ 본문 [도형] 삽입
                  </button>
                  <button
                    type="button"
                    disabled={applying}
                    onClick={() => void handleUploadAndInsertStemTag("오른쪽도형")}
                    className="py-1.5 px-2 rounded-lg bg-white hover:bg-sky-50 border border-sky-300 text-sky-800 text-[11px] font-black shadow-2xs disabled:opacity-50"
                    title="'오른쪽 그림에서...' 문단 바로 뒤에 넣으면 왼쪽에 발문 텍스트, 오른쪽에 300dpi 순수 도형을 나란히 배치합니다"
                  >
                    ◫ [오른쪽도형] 삽입
                  </button>
                </div>
              )}
              <p className="text-[11px] leading-snug text-slate-500 font-medium">
                적용 후 하단 <strong>💾 DB 저장 및 칠판 즉시 반영</strong>을 누르면 교재와 문제은행에 영구 저장됩니다.
              </p>
            </div>
          </div>
        </>
      )}
    </div>
  );
}

function buildMjxBigBlankTex(rawWeight?: string | number): string {
  const n = Math.max(
    0.8,
    Math.min(8, typeof rawWeight === "number" ? rawWeight : parseFloat(String(rawWeight || "1")) || 1)
  );
  const wMjx = (n <= 1 ? 1.92 * n : Math.min(12.8, 1.92 + (n - 1) * 1.68)).toFixed(2);
  return `{\\vcenter{\\class{logica-mjx-bigblank}{\\boxed{\\phantom{\\rule{${wMjx}em}{1.66em}}}}}}`;
}

function normalizeMathBlanksBeforeEscape(raw: string): string {
  // 0) 검은 네모(■)와 짝을 이루는 도형 기호용 빈 네모(▫) 선분리 및 명시적 둥근 큰 빈칸 태그 선변환
  let s = normalizePairedShapeSquares(raw)
    .replace(
      /\[(?:큰\s*빈칸|둥근\s*큰?\s*빈칸|큰\s*네모|필기\s*빈칸|필기칸)(?:\s*:\s*([1-8](?:\.[0-9])?))?\]/g,
      (_m, wStr?: string) => `@@BIG_BLANK_${wStr || "1"}@@`
    )
    .replace(
      /\[넓은\s*큰?\s*빈칸(?:\s*:\s*([1-8](?:\.[0-9])?))?\]/g,
      (_m, wStr?: string) => `@@BIG_BLANK_${wStr || "2"}@@`
    );

  // 1) 단독 수식 빈칸, 도형 기호 네모($▫$, $\blacksquare$), 둥근 큰 빈칸($▢$) 및 원형 부등호 빈칸($\bigcirc$, $○$)
  s = s.replace(/\$\s*(?:▫|◽)\s*\$/g, "@@SYM_WSQ@@");
  s = s.replace(/\$\s*(?:\\blacksquare|[■▪◾])\s*\$/g, "@@SYM_BSQ@@");
  s = s.replace(/\$\s*\\boxed\{\\phantom\{([0\s]*)\}\}\s*\$/g, (_m, ph: string) => {
    const len = Math.max(1, Math.min(6, (ph || "").length || 2));
    return `@@BLANK_${len}@@`;
  });
  s = s.replace(/\$\s*\\square\s*\$/g, "@@BLANK_1@@");
  s = s.replace(/\$\s*▢\s*\$/g, "@@BIG_BLANK_1@@");
  s = s.replace(/\$\s*(?:\\bigcirc|○)\s*\$(?=\s*표)/g, "○");
  s = s.replace(/\$\s*(?:\\bigcirc|○)\s*\$/g, "@@CIRCLE_BLANK@@");

  // 2) 일반 수식($$...$$ 또는 $...$) 안에 섞여 있는 \square / \boxed{\phantom{...}} / \bigcirc / □ / ▢ 처리
  s = s.replace(/\$\$([\s\S]+?)\$\$|\$([^$]+)\$/g, (full, dispBody?: string, inlBody?: string) => {
    const isDisp = dispBody !== undefined;
    const mathBody = isDisp ? dispBody! : inlBody!;
    if (
      !mathBody.includes("\\square") &&
      !mathBody.includes("\\blacksquare") &&
      !mathBody.includes("\\boxed") &&
      !mathBody.includes("\\bigcirc") &&
      !mathBody.includes("○") &&
      !mathBody.includes("□") &&
      !mathBody.includes("▢") &&
      !mathBody.includes("▫") &&
      !mathBody.includes("◽") &&
      !mathBody.includes("■") &&
      !mathBody.includes("▪") &&
      !mathBody.includes("◾") &&
      !mathBody.includes("@@BIG_BLANK_")
    ) {
      return full;
    }
    if (isDisp || /\\begin\s*\{/.test(mathBody) || mathBody.includes("\n")) {
      const safeEnvBody = mathBody
        .replace(/@@BIG_BLANK_([0-9.]+)@@/g, (_m, wStr: string) => buildMjxBigBlankTex(wStr))
        .replace(/[▫◽]/g, "{\\square}")
        .replace(/[■▪◾]/g, "{\\blacksquare}")
        .replace(/\\square\b/g, "\\boxed{\\phantom{0}}")
        .replace(/□/g, "\\boxed{\\phantom{0}}")
        .replace(/▢/g, () => buildMjxBigBlankTex(1));
      return isDisp ? `$$${safeEnvBody}$$` : `$${safeEnvBody}$`;
    }

    const body = mathBody
      .replace(/\\bigcirc/g, "○")
      .replace(/[■▪◾]/g, "{\\blacksquare}")
      .replace(/[▫◽]/g, "{\\square}");
    let depth = 0;
    let buf = "";
    const segments: string[] = [];
    const pushMathOrProseOpSegment = (rawBuf: string) => {
      const trimmed = rawBuf.trim();
      if (!trimmed) return;
      if (
        /^(?:\^\s*(?:\{\s*\\circ\s*\}|\\circ\b)|\\times\b|\\div\b|\\pm\b|\\leq?\b|\\geq?\b|\\neq?\b|[+\-=<>×÷°\s])+$/.test(
          trimmed
        )
      ) {
        segments.push(
          trimmed
            .replace(/\^\s*(?:\{\s*\\circ\s*\}|\\circ\b)/g, "°")
            .replace(/\\times\b/g, "×")
            .replace(/\\div\b/g, "÷")
            .replace(/\\pm\b/g, "±")
            .replace(/\\leq?\b/g, "≤")
            .replace(/\\geq?\b/g, "≥")
            .replace(/\\neq?\b/g, "≠")
        );
      } else {
        segments.push(`$${trimmed}$`);
      }
    };
    let i = 0;
    while (i < body.length) {
      const ch = body[i];
      if (ch === "{") {
        depth++;
        buf += ch;
        i++;
        continue;
      }
      if (ch === "}") {
        depth = Math.max(0, depth - 1);
        buf += ch;
        i++;
        continue;
      }
      if (ch === "○" && depth === 0) {
        pushMathOrProseOpSegment(buf);
        buf = "";
        segments.push("@@CIRCLE_BLANK@@");
        i++;
        continue;
      }
      if (body.startsWith("@@BIG_BLANK_", i)) {
        const endTok = body.indexOf("@@", i + 12);
        if (endTok > i + 12) {
          const wStr = body.slice(i + 12, endTok);
          if (depth === 0) {
            pushMathOrProseOpSegment(buf);
            buf = "";
            segments.push(`@@BIG_BLANK_${wStr}@@`);
          } else {
            buf += buildMjxBigBlankTex(wStr);
          }
          i = endTok + 2;
          continue;
        }
      }
      if (ch === "▢") {
        if (depth === 0) {
          pushMathOrProseOpSegment(buf);
          buf = "";
          segments.push("@@BIG_BLANK_1@@");
        } else {
          buf += buildMjxBigBlankTex(1);
        }
        i++;
        continue;
      }
      if (ch === "□") {
        if (depth === 0) {
          pushMathOrProseOpSegment(buf);
          buf = "";
          segments.push("@@BLANK_1@@");
        } else {
          buf += "\\boxed{\\phantom{0}}";
        }
        i++;
        continue;
      }
      if (body.startsWith("\\boxed{\\phantom{", i)) {
        const closePhantom = body.indexOf("}}", i + 16);
        if (closePhantom >= 0) {
          const ph = body.slice(i + 16, closePhantom);
          const len = Math.max(1, Math.min(6, ph.length || 2));
          if (depth === 0) {
            pushMathOrProseOpSegment(buf);
            buf = "";
            segments.push(`@@BLANK_${len}@@`);
          } else {
            buf += `\\boxed{\\phantom{${ph || "0"}}}`;
          }
          i = closePhantom + 2;
          continue;
        }
      }
      if (body.startsWith("\\square", i) && !/[A-Za-z]/.test(body[i + 7] || "")) {
        if (depth === 0) {
          pushMathOrProseOpSegment(buf);
          buf = "";
          segments.push("@@BLANK_1@@");
        } else {
          buf += "\\boxed{\\phantom{0}}";
        }
        i += 7;
        continue;
      }
      buf += ch;
      i++;
    }
    pushMathOrProseOpSegment(buf);
    return segments.join(" ");
  });

  // 수식 바깥에 단독으로 남은 \bigcirc, \square, □ 정리
  let out = "";
  let last = 0;
  MATH_SPAN_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  const replaceOutsideBlanks = (chunk: string) =>
    chunk
      .replace(/\\bigcirc(?=\s*표)/g, "○")
      .replace(/\\bigcirc/g, "@@CIRCLE_BLANK@@")
      .replace(/[▫◽]/g, "@@SYM_WSQ@@")
      .replace(/\\blacksquare\b|[■▪◾]/g, "@@SYM_BSQ@@")
      .replace(/\\square\b/g, "@@BLANK_1@@")
      .replace(/□/g, "@@BLANK_1@@")
      .replace(/▢/g, "@@BIG_BLANK_1@@");

  while ((m = MATH_SPAN_TOKEN_RE.exec(s)) !== null) {
    out += replaceOutsideBlanks(s.slice(last, m.index));
    out += m[0];
    last = m.index + m[0].length;
  }
  out += replaceOutsideBlanks(s.slice(last));
  return out;
}

const PROSE_MATH_OP_DISPLAY: Record<string, string> = {
  PLUS: "+",
  MINUS: "−",
  MUL: "×",
  DIV: "÷",
  EQ: "=",
  NE: "≠",
  LE: "≤",
  GE: "≥",
  PM: "±",
  LT: "&lt;",
  GT: "&gt;",
  ARR_R: "→",
  ARR_DR: "⇒",
};

function tokenizeProseMathOperators(escaped: string): string {
  if (!escaped) return escaped;
  let t = escaped;

  const angleLabelVault: string[] = [];
  t = t.replace(/&lt;([가-힣]{1,10}(?:[ \t]*\d+)?)&gt;/g, (m) => {
    const idx = angleLabelVault.length;
    angleLabelVault.push(m);
    return `@@ALBL_${idx}@@`;
  });

  t = t.replace(/－/g, "−");

  // 1-a) 빈칸·수식·도형기호·각도(°)에 인접한 뺄셈 하이픈(-) -> 수학 뺄셈(−)
  t = t.replace(
    /((?:@@(?:BIG_)?BLANK_[0-9.]+@@|@@CIRCLE_BLANK@@|@@SYM_[WB]SQ@@|@@MJX_\d+@@|°))[ \t]*-[ \t]*(?=[0-9(]|[㉠-㉭㉮-㉻①-⑳]|@@(?:BIG_)?BLANK_[0-9.]+@@|@@CIRCLE_BLANK@@|@@SYM_[WB]SQ@@|@@MJX_\d+@@)/g,
    "$1 − "
  );
  t = t.replace(
    /((?:[0-9)]|[㉠-㉭㉮-㉻①-⑳]))[ \t]*-[ \t]*(?=@@(?:BIG_)?BLANK_[0-9.]+@@|@@CIRCLE_BLANK@@|@@SYM_[WB]SQ@@|@@MJX_\d+@@)/g,
    "$1 − "
  );

  // 1-b) 단위('7시간 14분 4초-2시간 53분 19초', '5m 40cm-2m 15cm' 등) 뒤의 뺄셈
  t = t.replace(
    /(\d[ \t]*(?:초|분|시|시간|일|개월|년|cm|mm|km|m|kg|g|t|mL|L|개|명|권|장|칸|배|원|살|마리|송이|자루))[ \t]*-[ \t]*(?=\d|@@(?:BIG_)?BLANK_[0-9.]+@@|@@SYM_[WB]SQ@@|@@MJX_\d+@@|[㉠-㉭㉮-㉻])/g,
    "$1 − "
  );

  // 1-c) 좌우 공백이 명시된 이항 뺄셈 ('45 - 18', '㉠ - ㉡', '(12 + 5) - 8')
  t = t.replace(
    /((?:[0-9)\]}°]|[㉠-㉭㉮-㉻]))[ \t]+-[ \t]+(?=[0-9(\[{]|[㉠-㉭㉮-㉻]|@@(?:BIG_)?BLANK_[0-9.]+@@|@@CIRCLE_BLANK@@|@@SYM_[WB]SQ@@|@@MJX_\d+@@)/g,
    "$1 − "
  );

  // 1-d) 등호(=)가 포함된 가로셈 식 내부의 붙여 쓴 뺄셈 ('15-7=8', '180-40-45=□', '㉠=180-45')
  t = t.replace(
    /\b\d+(?:\.\d+)?(?:[ \t]*[+\-×÷−][ \t]*\d+(?:\.\d+)?)+(?=[ \t]*(?:°[ \t]*)?(?<!=)=(?!=))/g,
    (chain) => chain.replace(/-/g, "−")
  );
  t = t.replace(
    /((?<!=)=(?!=)[ \t]*)\d+(?:\.\d+)?(?:[ \t]*[+\-×÷−][ \t]*\d+(?:\.\d+)?)+\b/g,
    (full, eqPre: string) => full.slice(0, eqPre.length) + full.slice(eqPre.length).replace(/-/g, "−")
  );
  t = t.replace(
    /([㉠-㉭㉮-㉻])[ \t]*-[ \t]*([㉠-㉭㉮-㉻]|\d+)(?=[ \t]*(?:°[ \t]*)?(?<!=)=(?!=))/g,
    "$1 − $2"
  );
  t = t.replace(
    /((?<!=)=(?!=)[ \t]*)([㉠-㉭㉮-㉻]|\d+)[ \t]*-[ \t]*([㉠-㉭㉮-㉻])/g,
    "$1$2 − $3"
  );

  // 1-e) 소문항 단독 가로셈 줄 ('(1) 452-178', '② 100-37-15')
  t = t.replace(
    /(^|\n)([ \t]*(?:\(\d+\)|[①-⑳])[ \t]*)(\d+(?:[ \t]*[+\-×÷−][ \t]*\d+)+)(?=[ \t]*(?:\n|$))/g,
    (_m, bol: string, subPre: string, expr: string) => `${bol}${subPre}${expr.replace(/-/g, "−")}`
  );

  // 1-f) 발문 내 기호 나열 ('+, - 기호', '+와 -를')
  t = t.replace(/(\+[ \t]*,[ \t]*)-(?=[ \t]*(?:,|기호|연산|를|을|와|과|\s|$))/g, "$1−");
  t = t.replace(/(\+(?:와|과)[ \t]+)-(?=(?:를|을|의|기호|\s|,|\.|$))/g, "$1−");

  // 2) 연산자·부등호·화살표 토큰화
  t = t.replace(
    /(?:(?<=\S)[ \t]*)?(&lt;|&gt;|(?<!=)=(?!=)|\+|−|×|÷|≠|≤|≥|±|→|⇒)[ \t]*/g,
    (_m, sym: string) => {
      switch (sym) {
        case "+": return "@@MOP_PLUS@@";
        case "−": return "@@MOP_MINUS@@";
        case "×": return "@@MOP_MUL@@";
        case "÷": return "@@MOP_DIV@@";
        case "=": return "@@MOP_EQ@@";
        case "≠": return "@@MOP_NE@@";
        case "≤": return "@@MOP_LE@@";
        case "≥": return "@@MOP_GE@@";
        case "±": return "@@MOP_PM@@";
        case "&lt;": return "@@MOP_LT@@";
        case "&gt;": return "@@MOP_GT@@";
        case "→": return "@@MOP_ARR_R@@";
        case "⇒": return "@@MOP_ARR_DR@@";
        default: return sym;
      }
    }
  );

  // 3) 각도 기호(°) 토큰화
  t = t.replace(/(@@BIG_BLANK_[0-9.]+@@)[ \t]*°(?![CF]\b)/g, "$1@@BIG_DEG@@");
  t = t.replace(/(@@BLANK_\d+@@)[ \t]*°(?![CF]\b)/g, "$1@@BOX_DEG@@");
  t = t.replace(/°/g, "@@PROSE_DEG@@");

  if (angleLabelVault.length > 0) {
    t = t.replace(/@@ALBL_(\d+)@@/g, (_m, idxStr: string) => angleLabelVault[Number(idxStr)] ?? "");
  }
  return t;
}

/**
 * 깨짐 없는 칠판 전용 수식·빈칸·표·배지 렌더러
 * (수식 블록을 플레이스홀더로 격리한 뒤 HTML/줄바꿈/배지 변환을 수행하고 마지막에 복원하여 수식 훼손 원천 차단)
 */
function renderBoardMathHtml(raw: string | null | undefined, dark = false): string {
  if (!raw) return "";
  let s = String(raw);

  // 잔여 노이즈 태그, 빈 수식 꼬리($ $), 인라인 일러스트 링크 표기(⟨자_100.ai⟩ 등) 제거 (첫 줄 앞쪽 의도적 들여쓰기 공백은 보존)
  s = s
    .replace(/\s*\$\s*\$\s*$/g, "")
    .replace(/⟨[^⟩]*⟩/g, " ")
    .replace(/\[(?:도형|서브번호표시)\]/g, " ")
    .replace(/[◀◁]\s*\|?\s*[▶▷]/g, "□")
    .replace(/^[\r\n]+|\s+$/g, "");

  // 0) 깨진 LaTeX 구문 선행 보정
  s = preSanitizeBoardLatex(s);

  // 1) 빈칸/원기호 정규화 (HTML 태그가 아닌 [[BLANK_N]] 플레이스홀더 사용)
  s = normalizeMathBlanksBeforeEscape(s);

  // 2) \text{한글} 정리 (중첩 포함, \begin{array} 열 서식은 보존) 및 인라인 분수($\frac{...}{...}$) 뒤 조사 불필요 공백 밀착 보정
  while (/\\text\s*\{\s*\\text\s*\{/.test(s)) {
    s = s.replace(/\\text\s*\{\s*\\text\s*\{([^{}]+)\}\s*\}/g, "\\text{$1}");
  }
  s = s.replace(/\$\$[\s\S]+?\$\$|\$[^$]+\$/g, (span) => {
    if (/\\begin\s*\{/.test(span)) return span;
    return span.replace(/\\text\s*\{([^{}]*[가-힣]+[^{}]*)\}/g, "$1");
  });
  s = s.replace(/\\text\s*\{([^{}]*[가-힣]+[^{}]*)\}/g, "$1");
  s = s.replace(
    /(\$[^$\n]*\\d?frac\{[^$\n]+\$)[ \t\u2000-\u200b]+(?=(?:은|는|을|를|의|와|과|로|으로|만큼(?:을|은|이|의|씩)?|보다|씩)(?=[\s,.:;?!)\]]|$)|(?:이|가)(?=\s+(?!(?:그림|도형|삼각형|사각형|막대|수직선|달력|문제|조건)\b)|[,.:;?!)\]]|$))/g,
    "$1"
  );

  // 2-b) 수식 블록 플레이스홀더 보호
  const mathVault: string[] = [];
  s = s.replace(MATH_SPAN_TOKEN_RE, (mathSpan) => {
    const idx = mathVault.length;
    mathVault.push(mathSpan);
    return `@@MJX_${idx}@@`;
  });

  // 2-c) 인라인 이미지/도형 태그([미니그림:URL], [도형:URL] 등) 및 URL 내부의 '-', '=', '&' 보호
  const inlineMediaVault: string[] = [];
  s = s.replace(
    /\[(?:미니\s*그림|인라인\s*그림|작은\s*그림|기호\s*그림|오른쪽\s*(?:도형|그림)|우측\s*(?:도형|그림)|도형|그림):(?:[0-9]+(?:\.[0-9]+)?:)?[^\[\]\s]+\]|https?:\/\/[^\s\[\]<>]+/g,
    (mediaTag) => {
      const idx = inlineMediaVault.length;
      inlineMediaVault.push(mediaTag);
      return `@@IMV_${idx}@@`;
    }
  );

  // 3) 원본 화살표·부등호(<, >) 안전 이스케이프 및 본문 수학기호·각도 자동 토큰화 (HTML 주입 전!)
  s = s.replace(/(?<!-)->(?!>)/g, "→").replace(/(?<!=)=>(?!>)/g, "⇒");
  s = s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  s = tokenizeProseMathOperators(s);

  if (inlineMediaVault.length > 0) {
    s = s.replace(/@@IMV_(\d+)@@/g, (_m, idxStr: string) => {
      const rawTag = inlineMediaVault[Number(idxStr)] ?? "";
      return rawTag.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    });
  }

  // 4) [표: ...] 블록을 실제 HTML 표로 변환
  s = replaceBalancedTableBlocks(s, dark);

  // 4-b) 글자 색칠·형광 강조([색칠:...], ==...==, [노랑:...], [빨강:...], [파랑:...], [초록:...]) 변환
  s = applyInlineColorHighlightHtml(s, dark);

  // 5) 줄바꿈 처리 (CRLF 정규화 포함)
  s = s.replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(/\n/g, "<br/>");

  // 6) 단계/개념 리본 및 서술형/식/나눗셈식/문제/답 화살표 라벨 배지 변환
  const badgeBase =
    "display:inline-block;vertical-align:middle;padding:1px 9px;margin:0 4px 0 0;border-radius:999px;font-size:0.76em;font-weight:800;line-height:1.45;";

  // 구버전 DB에 대괄호 없이 들어간 단독 식/원리 가이드 라벨('...4와 같습니다. 나눗셈식 [답]', '(6) 57×9 계산 원리' 등)도 배지 토큰으로 보정
  s = s.replace(
    /((?:^|<br\/>|[.?!])\s*)(나눗셈식|곱셈식|덧셈식|뺄셈식|계산\s*원리|계산\s*방법|풀이\s*과정|해결\s*방법)(?=\s*(?:<br\/>|\[|$))/g,
    "$1[$2]"
  );
  s = s.replace(
    /((?:(?:\$|@@MJX_\d+@@))\s+)(계산\s*원리|계산\s*방법|풀이\s*과정|해결\s*방법)\s*$/g,
    "$1<br/>[$2]"
  );

  s = s.replace(
    /\[서술형\]/g,
    `<span style="${badgeBase}background:#059669;color:#ffffff;">서술형</span>`
  );

  // '[방법 1] 뺄셈식으로 구하기', '(1) [방법 1] 자연수 부분은 자연수 부분끼리, 분수 부분은 분수 부분끼리 계산하기' 등 리본형 소제목 줄 조판
  s = s.replace(
    /((?:^|<br\/>)[ \t]*)?((?:\(\d+\)|[①-⑳])[ \t]*)?\[((?:방법|규칙|단계|조건)\s*\d+|[가-힣]{1,8}(?:의\s*)?개념\s*\d+)\]((?:(?!@@|<br\/>|\[|<)[^\n]){0,100})/g,
    (
      fullMatch,
      lineStartPre: string | undefined,
      subNumPre: string | undefined,
      rawLbl: string,
      rawTrail: string,
      offset: number,
      fullStr: string
    ) => {
      const lbl = rawLbl.replace(/\s+/g, " ").trim();
      const isSecond = /2\s*$/.test(lbl);
      const isConcept = /개념/.test(lbl);
      const ribbonBg = isConcept
        ? isSecond
          ? dark ? "#1e3a5f" : "#93b8d8"
          : dark ? "#134e4a" : "#8ec5b9"
        : isSecond
          ? dark ? "#831843" : "#eab8c4"
          : dark ? "#7c2d12" : "#f5cfa8";
      const ribbonFg = dark ? "#f8fafc" : "#1e293b";
      const titleBg = isConcept
        ? isSecond
          ? dark ? "rgba(56,189,248,0.18)" : "#dceaf7"
          : dark ? "rgba(45,212,191,0.18)" : "#d7eee8"
        : isSecond
          ? dark ? "rgba(244,114,182,0.18)" : "#f6e2e7"
          : dark ? "rgba(251,146,60,0.18)" : "#fae6cf";
      const ribbonStyle =
        `display:inline-block;vertical-align:middle;padding:2px 10px 2px 14px;` +
        `clip-path:polygon(0 0,100% 0,100% 100%,0 100%,6px 50%);border-radius:0 5px 5px 0;` +
        `font-size:0.70em;font-weight:900;line-height:1.45;background:${ribbonBg};color:${ribbonFg};`;
      if (/^(?:과|와|은|는|이|가|을|를|의|로|으로|처럼|에서|이나|나)(?=[\s,.:;?!)\]<]|$)/.test(rawTrail)) {
        return `${lineStartPre || ""}${subNumPre || ""}<span style="${ribbonStyle}">${lbl}</span>${rawTrail}`;
      }
      const trail = rawTrail.trim();
      const titleHtml = trail
        ? `<span style="display:inline-block;vertical-align:middle;padding:1px 10px;border-radius:5px;background:${titleBg};font-weight:800;line-height:1.45;">${trail}</span>`
        : "";
      const leadBr = lineStartPre !== undefined ? lineStartPre : offset > 0 ? "<br/>" : "";
      const subHtml = subNumPre ? `<span>${subNumPre.trim()}</span>` : "";
      const afterStr = fullStr.slice(offset + fullMatch.length);
      const trailBr = trail && afterStr && !/^\s*(?:<br\/>|<div|$)/.test(afterStr) ? "<br/>" : "";
      const topGap = leadBr ? "margin-top:8px;" : "margin-top:2px;";
      return `${leadBr}<span style="display:inline-flex;align-items:center;gap:6px;flex-wrap:wrap;vertical-align:middle;${topGap}margin-bottom:2px;margin-right:${trail ? "0" : "6px"};">${subHtml}<span style="${ribbonStyle}">${lbl}</span>${titleHtml}</span>${trailBr}`;
    }
  );

  s = s.replace(
    /\[(보기|조건)\]/g,
    (_m, lbl: string) => `<span style="${badgeBase}background:#ea580c;color:#ffffff;">${lbl}</span>`
  );
  s = s.replace(
    /(?:<br\/>)?\s*\[어림하기\]/g,
    `<br/><span style="${badgeBase}margin-top:6px;background:${dark ? "#7c2d12" : "#fed7aa"};color:${dark ? "#ffedd5" : "#9a3412"};">어림하기</span> `
  );
  s = s.replace(
    /(?:<br\/>)?\s*\[재어\s*보기\]/g,
    `<br/><span style="${badgeBase}margin-top:6px;background:${dark ? "#0c4a6e" : "#bae6fd"};color:${dark ? "#e0f2fe" : "#075985"};">재어 보기</span> `
  );
  s = s.replace(
    /\[쓰기\]/g,
    `<span style="${badgeBase}background:${dark ? "#14532d" : "#dcfce7"};color:${dark ? "#dcfce7" : "#166534"};">쓰기</span> `
  );
  s = s.replace(
    /\[읽기\]/g,
    `<span style="${badgeBase}background:${dark ? "#881337" : "#ffe4e6"};color:${dark ? "#ffe4e6" : "#9f1239"};">읽기</span> `
  );

  // 인라인 [각도2] 빨간 곡선 양방향 화살표 기호 (인디자인 원본 베지어 벡터 추출본)
  s = s.replace(/\[각도2(?:\s*:\s*([^\[\]]+))?\]/g, (_m, rawOpt?: string) => {
    const opt = String(rawOpt || "").trim();
    const col =
      opt === "파랑" || opt === "하늘"
        ? dark ? "#60a5fa" : "#2563eb"
        : opt === "초록"
          ? dark ? "#34d399" : "#15803d"
          : opt === "보라"
            ? dark ? "#c4b5fd" : "#6d28d9"
            : opt === "주황"
              ? dark ? "#fb923c" : "#ea580c"
              : dark
                ? "#fb7185"
                : "#b10242";
    return (
      `<span style="display:inline-block;vertical-align:-0.11em;margin:0 0.08em 0 0.12em;line-height:1;">` +
      `<svg viewBox="0 0 18.2 15.4" style="display:block;height:0.96em;width:auto;overflow:visible;" aria-label="각도 화살표">` +
      `<path d="M 16.70 13.23 C 12.82 6.72 9.34 3.75 2.21 1.14" fill="none" stroke="${col}" stroke-width="0.76" stroke-linecap="round"/>` +
      `<path d="M 17.59 14.71 L 17.05 11.91 C 17.05 11.91 16.70 13.23 15.38 12.91 Z" fill="${col}"/>` +
      `<path d="M 0.58 0.54 L 2.76 2.38 C 2.76 2.38 2.21 1.14 3.43 0.55 Z" fill="${col}"/>` +
      `</svg></span>`
    );
  });

  // 인라인 [각도] 부채꼴/각 기호 및 문장 내 삽입형 미니 이미지([미니그림:URL], [미니그림:1.5:URL]) 렌더링
  // ((6-a) 빈 가이드 줄 판별 전에 먼저 HTML 태그로 치환하여 '[풀이] [각도]는...' 문장이 빈 줄로 오인되지 않도록 처리)
  s = s.replace(/\[각도(?:\s*:\s*([^\[\]]+))?\]/g, (_m, rawOpt?: string) => {
    const opt = String(rawOpt || "").trim();
    if (opt === "선" || opt === "호") {
      const rayCol = dark ? "#e2e8f0" : "#334155";
      const arcCol = dark ? "#f472b6" : "#b84a6a";
      return (
        `<span style="display:inline-block;vertical-align:-0.13em;margin:0 0.08em 0 0.14em;line-height:1;">` +
        `<svg viewBox="0 0 37 24" style="display:block;height:0.96em;width:auto;overflow:visible;" aria-label="각도">` +
        `<path d="M17 22 A15 15 0 0 0 14.6 13.8" fill="none" stroke="${arcCol}" stroke-width="2.2" stroke-linecap="round"/>` +
        `<path d="M29.5 4 L2 22 L35 22" fill="none" stroke="${rayCol}" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>` +
        `</svg></span>`
      );
    }
    const fillCol =
      opt === "분홍" || opt === "빨강"
        ? dark ? "#f472b6" : "#c85a7c"
        : opt === "파랑" || opt === "하늘"
          ? dark ? "#60a5fa" : "#4b83c3"
          : opt === "주황"
            ? dark ? "#fb923c" : "#e07b39"
            : opt === "초록"
              ? dark ? "#34d399" : "#4d9a73"
              : opt === "노랑"
                ? dark ? "#facc15" : "#eab308"
                : dark
                  ? "#9d97cc"
                  : "#7a75a1";
    return (
      `<span style="display:inline-block;vertical-align:-0.13em;margin:0 0.08em 0 0.14em;line-height:1;">` +
      `<svg viewBox="0 0 37 24" style="display:block;height:0.96em;width:auto;overflow:visible;" aria-label="각도">` +
      `<path d="M1 22.5 L29.5 4 A34 34 0 0 1 35 22.5 Z" fill="${fillCol}"/>` +
      `</svg></span>`
    );
  });

  s = s.replace(
    /\[(?:미니\s*그림|인라인\s*그림|작은\s*그림|기호\s*그림):(?:([0-9]+(?:\.[0-9]+)?):)?([^\[\]\s]+)\]/g,
    (_m, scaleStr: string | undefined, rawUrlEscaped: string) => {
      const unescapedUrl = rawUrlEscaped.replace(/&amp;/g, "&");
      const cleanUrl = getCleanUrl(unescapedUrl);
      if (!/^https?:\/\//i.test(cleanUrl)) return "";
      const safeSrc = cleanUrl.replace(/"/g, "&quot;").replace(/</g, "%3C").replace(/>/g, "%3E");
      const mult = scaleStr ? Math.min(5.0, Math.max(0.5, parseFloat(scaleStr) || 1)) : 1;
      const hEm = 1.18 * mult;
      const vAlignEm = -0.18 * Math.min(2.2, mult);
      return `<img src="${safeSrc}" alt="기호" style="display:inline-block;height:${hEm.toFixed(2)}em;width:auto;vertical-align:${vAlignEm.toFixed(2)}em;margin:0 0.1em;object-fit:contain;" />`;
    }
  );

  // 발문 중간/우측 배치용 300dpi 독립 도형 카드([도형:URL], [그림:URL], [오른쪽도형:URL], [도형:0.9:URL]) 마커 변환
  s = s.replace(
    /(?:<br\/>)?[ \t]*\[(오른쪽\s*(?:도형|그림)|우측\s*(?:도형|그림)|도형|그림):(?:([0-9]+(?:\.[0-9]+)?):)?([^\[\]\s]+)\][ \t]*(?:<br\/>)?/g,
    (_m, rawKind: string, scaleStr: string | undefined, rawUrlEscaped: string) => {
      const unescapedUrl = rawUrlEscaped.replace(/&amp;/g, "&");
      const cleanUrl = getCleanUrl(unescapedUrl);
      if (!/^https?:\/\//i.test(cleanUrl)) return "";
      const mode = /^(?:오른쪽|우측)/.test(rawKind.trim()) ? "right" : "block";
      const mult = scaleStr ? Math.min(3.0, Math.max(0.35, parseFloat(scaleStr) || 1)) : 1;
      return `<!--@@BOARD_FIG:${mode}:${mult}:${encodeURIComponent(cleanUrl)}@@-->`;
    }
  );

  const arrowGuideColor = (lbl: string): string => {
    const clean = lbl.replace(/\s+/g, "");
    if (clean === "나눗셈식" || clean === "덧셈식" || clean === "뺄셈식") return "#7d6e5d";
    if (clean === "곱셈식" || clean === "방법" || clean === "계산방법" || clean === "해결방법") return "#6b9342";
    if (
      clean === "나눗셈" ||
      clean === "곱셈" ||
      clean === "덧셈" ||
      clean === "뺄셈" ||
      clean === "계산원리"
    ) {
      return "#7973b2";
    }
    if (clean === "답") return "#7692a4";
    return "#2f6b82";
  };

  const makeArrowBadgeSpan = (lbl: string): string =>
    `<span style="display:inline-block;flex-shrink:0;vertical-align:middle;padding:2px 15px 2px 10px;border-radius:5px 0 0 5px;clip-path:polygon(0 0,calc(100% - 7px) 0,100% 50%,calc(100% - 7px) 100%,0 100%);font-size:0.72em;font-weight:800;line-height:1.45;letter-spacing:-0.01em;background:${arrowGuideColor(lbl)};color:#ffffff;">${lbl}</span>`;

  // (6-a-0) '[예] 각 ㄴㄱㄷ의 크기와 ...' 또는 '[예시] ...' — 원본 교재 스타일 하늘색 원형 '예' 배지 + 전체 폭 점선 필기선 위에 예시 문장 조판
  const dotBorder = dark ? "rgba(148,163,184,0.45)" : "rgba(148,163,184,0.75)";
  const makeExampleCircleBadgeSpan = (lbl = "예"): string =>
    `<span style="display:inline-flex;align-items:center;justify-content:center;flex-shrink:0;width:1.46em;height:1.46em;border-radius:9999px;font-size:0.74em;font-weight:800;line-height:1;background:#58aee0;color:#ffffff;margin-bottom:2px;">${lbl}</span>`;

  s = s.replace(
    /(?:^|<br\/>)[ \t]*\[(예|예시)\][ \t]*([\s\S]*?)(?=<br\/>|<div|$)/g,
    (_m, exLbl: string, exBodyRaw: string) => {
      const exBody = (exBodyRaw || "").trim();
      const shortLbl = exLbl.trim() === "예시" ? "예" : exLbl.trim();
      return (
        `<div style="display:flex;align-items:flex-end;gap:9px;margin-top:12px;margin-bottom:4px;padding-left:10px;">` +
        `${makeExampleCircleBadgeSpan(shortLbl)}` +
        `<span data-board-guide-line="1" style="flex:1;min-width:120px;min-height:1.22em;padding:0 4px 2px 2px;border-bottom:2px dashed ${dotBorder};">${exBody}</span>` +
        `</div>`
      );
    }
  );

  // (6-a) 뒤에 작성 내용이 비어 있는 판서용 가이드 줄('[문제]', '[식]', '[풀이]', '[답]', '[풀이:3]', '[풀이 3줄]') 및
  //       배지 없이 언더라인만 표시하는 줄('___', '[___]', '[언더라인]', '[밑줄]', '[필기선]', '[언더라인:2]')을 점선 필기선으로 조판
  const GUIDE_LINE_LABELS_PAT =
    "문제|식|나눗셈식|곱셈식|덧셈식|뺄셈식|풀이|답|이유|설명|방법|계산\\s*원리|계산\\s*방법|계산\\s*과정|풀이\\s*과정|풀이\\s*방법|해결\\s*방법|해결\\s*과정|구하는\\s*방법|생각한\\s*이유|생각한\\s*방법|틀린\\s*이유|바른\\s*계산|바르게\\s*계산하기|확인하기|검산하기|어림한\\s*값|계산한\\s*값";
  const UNDERLINE_ONLY_TAG_PAT = "답[ \\t]*(?:언더라인|밑줄|필기선)|_{2,}|언더라인|밑줄|필기선|빈줄";
  const LINE_COUNT_SUFFIX_PAT = "(?:[ \\t]*:[ \\t]*([1-9]|10)[ \\t]*줄?|[ \\t]+([1-9]|10)[ \\t]*줄)?";

  const makeGuideLineWithBadgeDiv = (lbl: string, leftPad: string): string =>
    `<div style="display:flex;align-items:flex-end;gap:10px;margin-top:12px;margin-bottom:4px;${leftPad}">${makeArrowBadgeSpan(lbl)}<span data-board-guide-line="1" style="flex:1;min-width:120px;height:1.15em;border-bottom:2px dashed ${dotBorder};"></span></div>`;

  const makeGuideUnderlineOnlyDiv = (leftPad = "padding-left:10px;"): string =>
    `<div style="display:flex;align-items:flex-end;margin-top:12px;margin-bottom:4px;${leftPad}"><span data-board-guide-line="1" style="flex:1;min-width:120px;height:1.22em;border-bottom:2px dashed ${dotBorder};"></span></div>`;

  const combinedGuideOrUnderlineRe = new RegExp(
    `(?:<br\\/>)?[ \\t]*\\[(${GUIDE_LINE_LABELS_PAT})${LINE_COUNT_SUFFIX_PAT}\\](?:[ \\t]*_{3,})?(?=[ \\t]*(?:<br\\/>|\\[|<div|$))` +
      `|(?:<br\\/>)?[ \\t]*\\[(${UNDERLINE_ONLY_TAG_PAT})${LINE_COUNT_SUFFIX_PAT}\\](?:[ \\t]*_{3,})?(?=[ \\t]*(?:<br\\/>|\\[|<div|$))` +
      `|(?:^|<br\\/>)[ \\t]*(_{3,})[ \\t]*(?=<br\\/>|\\[|<div|$)`,
    "g"
  );

  s = s.replace(
    combinedGuideOrUnderlineRe,
    (
      _m,
      guideLbl?: string,
      guideCntColon?: string,
      guideCntSpace?: string,
      ulineTag?: string,
      ulineCntColon?: string,
      ulineCntSpace?: string
    ) => {
      if (guideLbl) {
        const isAns = guideLbl.trim() === "답";
        const leftPad = isAns ? "padding-left:42%;" : "padding-left:10px;";
        const totalLines = Math.max(1, Math.min(10, parseInt(guideCntColon || guideCntSpace || "1", 10) || 1));
        let html = makeGuideLineWithBadgeDiv(guideLbl, leftPad);
        for (let k = 1; k < totalLines; k++) {
          html += makeGuideUnderlineOnlyDiv(leftPad);
        }
        return html;
      }
      if (ulineTag) {
        const isAns = /^답/.test(ulineTag.trim());
        const leftPad = isAns ? "padding-left:42%;" : "padding-left:10px;";
        const totalLines = Math.max(1, Math.min(10, parseInt(ulineCntColon || ulineCntSpace || "1", 10) || 1));
        return makeGuideUnderlineOnlyDiv(leftPad).repeat(totalLines);
      }
      return makeGuideUnderlineOnlyDiv("padding-left:10px;");
    }
  );
  s = s.replace(/(data-board-guide-line="1"><\/span><\/div>)<br\/>(?!<div)/g, "$1");

  // (6-b) 뒤에 본문/수식이 이어지는 일반 가이드 라벨 배지
  s = s.replace(
    new RegExp(
      `(?:<br\\/>)?\\s*\\[(${GUIDE_LINE_LABELS_PAT}|나눗셈|곱셈|덧셈|뺄셈|특징|규칙|물건|장소|편리한\\s*점|같은\\s*점|다른\\s*점)\\]`,
      "g"
    ),
    (_m, lbl: string, offset: number, fullStr: string) => {
      const needBr = offset > 0 && !fullStr.slice(0, offset).endsWith("</div>");
      return `${needBr ? "<br/>" : ""}<span style="display:inline-block;margin-top:8px;margin-right:6px;">${makeArrowBadgeSpan(lbl)}</span> `;
    }
  );

  // 7) [[BLANK_N]] 및 필기용 둥근 큰 빈칸(@@BIG_BLANK_N@@ / ▢) 치환
  // - 줄 맨 앞(또는 <br/> 직후)에 빈칸 정렬용으로 입력한 연속 공백(2칸 이상)을 보존하고, 연속된 큰 빈칸 사이에는 여유 간격을 자동 부여
  s = s.replace(/(^|<br\/>)( {2,})(?=@@(?:BIG_)?BLANK_[0-9.]+@@)/g, (_m, pre: string, sp: string) => {
    return `${pre}${sp.replace(/ /g, "&nbsp;")}`;
  });
  s = s.replace(/(@@BIG_BLANK_[0-9.]+@@)( +)(?=@@BIG_BLANK_[0-9.]+@@)/g, (_m, tok: string, sp: string) => {
    const gapEm = Math.min(6.4, 0.92 + Math.max(0, sp.length - 1) * 0.30);
    return `${tok}<span style="display:inline-block;width:${gapEm.toFixed(2)}em;"></span>`;
  });
  s = s.replace(/(@@BLANK_\d+@@)( {2,})(?=@@BLANK_\d+@@)/g, (_m, tok: string, sp: string) => {
    const gapEm = Math.min(8.0, sp.length * 0.34);
    return `${tok}<span style="display:inline-block;width:${gapEm.toFixed(2)}em;"></span>`;
  });

  const boxStyle = dark
    ? "display:inline-block;vertical-align:-0.33em;height:1.26em;margin:0 0.14em;border:2.2px solid #94a3b8;border-radius:6px;background:rgba(255,255,255,0.08);"
    : "display:inline-block;vertical-align:-0.33em;height:1.26em;margin:0 0.14em;border:2.2px solid #475569;border-radius:6px;background:#ffffff;box-shadow:inset 0 1px 2px rgba(15,23,42,0.08);";

  s = s.replace(/(?:@@BLANK_(\d+)@@|\[\[BLANK_(\d+)\]\])/g, (_m, a?: string, b?: string) => {
    const n = parseInt(a || b || "1", 10) || 1;
    const wEm = n <= 1 ? 1.36 : Math.min(4.8, 1.1 + n * 0.58);
    return `<span style="${boxStyle}min-width:${wEm.toFixed(2)}em;"></span>`;
  });

  // 원본 교재의 답안 기입용 둥근 모서리 큰 네모 빈칸(▢ / [큰빈칸] / [큰빈칸:2] 등 — 기존 대비 80% 크기: 2.50em/4.56em × 2.18em)
  // - margin-bottom(0.21em)을 반영한 vertical-align(-0.94em)으로 등호(=)·뺄셈(−)·원문자(㉡)와 박스 수직 중심축(+0.36em)을 정확히 일치시킴
  const bigBoxStyle = dark
    ? "display:inline-block;vertical-align:-0.94em;height:2.18em;margin:0.21em 0.22em;border:2.4px solid #94a3b8;border-radius:0.45em;background:rgba(255,255,255,0.10);"
    : "display:inline-block;vertical-align:-0.94em;height:2.18em;margin:0.21em 0.22em;border:2.4px solid #64748b;border-radius:0.45em;background:#ffffff;box-shadow:0 1px 2px rgba(15,23,42,0.06),inset 0 1px 2px rgba(15,23,42,0.05);";

  s = s.replace(
    /(?:@@BIG_BLANK_([0-9]+(?:\.[0-9]+)?)@@|\[\[BIG_BLANK_([0-9]+(?:\.[0-9]+)?)\]\])/g,
    (_m, a?: string, b?: string) => {
      const n = Math.max(0.8, Math.min(8, parseFloat(a || b || "1") || 1));
      const wEm = n <= 1 ? 2.50 * n : Math.min(16.0, 2.50 + (n - 1) * 2.06);
      return `<span style="${bigBoxStyle}min-width:${wEm.toFixed(2)}em;"></span>`;
    }
  );

  const circleStyle = dark
    ? "display:inline-block;vertical-align:-0.34em;width:1.28em;height:1.28em;margin:0 0.14em;border:2.2px solid #94a3b8;border-radius:9999px;background:rgba(255,255,255,0.08);"
    : "display:inline-block;vertical-align:-0.34em;width:1.28em;height:1.28em;margin:0 0.14em;border:2.2px solid #475569;border-radius:9999px;background:#ffffff;box-shadow:inset 0 1px 2px rgba(15,23,42,0.08);";
  s = s.replace(/(?:@@CIRCLE_BLANK@@|\[\[CIRCLE_BLANK\]\])/g, `<span style="${circleStyle}"></span>`);

  // 빈 네모 기호(▫ / [빈네모])와 검은 네모 기호(■ / [검은네모]): 외곽 크기(0.78em × 0.78em)·모서리·수직 중심을 1:1로 완전 일치
  const symSquareBase =
    "display:inline-block;box-sizing:border-box;width:0.78em;height:0.78em;vertical-align:-0.09em;margin:0 0.08em;border-radius:1.5px;";
  s = s.replace(
    /@@SYM_WSQ@@/g,
    `<span class="logica-sym-wsq" style="${symSquareBase}border:max(1.6px,0.095em) solid currentColor;background:${dark ? "transparent" : "#ffffff"};"></span>`
  );
  s = s.replace(
    /@@SYM_BSQ@@/g,
    `<span class="logica-sym-bsq" style="${symSquareBase}border:max(1.6px,0.095em) solid currentColor;background:currentColor;"></span>`
  );

  // 각도 기호(°) 및 본문 수학 연산자(+, −, ×, ÷, =, <, >, ≠, ≤, ≥, ±, →) 렌더링
  // - $...$ 수식 바깥($ 사이의 연산자·등호·부등호 포함)에서도 MathJax 수식 내부(<mjx-mo>)와 1:1로 동일한 선 굵기·크기가 되도록 MathJax_Main-Regular(LogicaBoardMath/MJXTEX) 글리프 사용
  const mathGlyphFont = "'Pretendard','SUITE','NanumSquare','Segoe UI Symbol',sans-serif";
  const mathOpTexFont = "'LogicaBoardMath','MJXTEX','Cambria Math','Latin Modern Math','STIX Two Math',serif";
  s = s.replace(
    /@@BIG_DEG@@/g,
    `<span class="logica-big-blank-deg" style="display:inline-block;font-family:${mathGlyphFont};font-size:1.18em;font-weight:800;line-height:1;vertical-align:0.47em;margin:0 0.04em 0 -0.12em;">°</span>`
  );
  s = s.replace(
    /@@BOX_DEG@@/g,
    `<span class="logica-deg-sym" style="display:inline-block;font-family:${mathGlyphFont};font-size:1.12em;font-weight:800;line-height:1;vertical-align:0.04em;margin:0 0.03em 0 -0.05em;">°</span>`
  );
  s = s.replace(
    /@@PROSE_DEG@@/g,
    `<span class="logica-deg-sym" style="display:inline-block;font-family:${mathGlyphFont};font-size:1.12em;font-weight:800;line-height:1;vertical-align:0.02em;margin:0 0.03em 0 0.02em;">°</span>`
  );

  s = s.replace(
    /@@MOP_(PLUS|MINUS|MUL|DIV|EQ|NE|LE|GE|PM|LT|GT|ARR_R|ARR_DR)@@/g,
    (match, opKey: string, offset: number, fullStr: string) => {
      const prevChar = offset > 0 ? fullStr[offset - 1] : "";
      const afterStr = fullStr.slice(offset + match.length);
      const isWrappedInParens =
        /^[(\[{〈《「『'"]$/.test(prevChar) && /^[)\]}〉》」』'"]/.test(afterStr);
      const hasTrailingPunct = /^[,.;:!?]/.test(afterStr);
      const hasTrailingParticle =
        /^(?:은|는|이|가|을|를|의|와|과|이나|나)(?:[\s,.:;?!)\]<]|$)/.test(afterStr);

      const disp = PROSE_MATH_OP_DISPLAY[opKey] || opKey;
      const opMargin = isWrappedInParens
        ? "0 0.03em"
        : hasTrailingPunct
          ? "0 0.02em 0 0.24em"
          : hasTrailingParticle
            ? "0 0.05em 0 0.24em"
            : "0 0.16em";
      return `<span class="logica-math-op" style="display:inline-block;font-family:${mathOpTexFont};font-size:1.16em;font-weight:400;-webkit-text-stroke:0.35px currentColor;line-height:1;vertical-align:-0.02em;margin:${opMargin};">${disp}</span>`;
    }
  );

  if (mathVault.length > 0) {
    s = s.replace(/@@MJX_(\d+)@@/g, (_m, idxStr: string) => {
      const span = mathVault[Number(idxStr)] ?? "";
      return span.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    });
  }

  return s;
}

type BoardStemParsedSegment =
  | { kind: "html"; html: string }
  | { kind: "fig"; url: string; mult: number }
  | { kind: "right_row"; leftHtml: string; url: string; mult: number };

function parseBoardHtmlWithStemFigures(html: string): BoardStemParsedSegment[] | null {
  if (!html.includes("<!--@@BOARD_FIG:")) return null;
  const trimEdgeBrs = (src: string) => src.replace(/^(?:<br\/>\s*)+|(?:\s*<br\/>)+$/g, "").trim();
  const re = /<!--@@BOARD_FIG:(block|right):([0-9.]+):([^@]+)@@-->/g;
  const textParts: string[] = [];
  const figs: Array<{ mode: "block" | "right"; mult: number; url: string }> = [];
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    textParts.push(html.slice(lastIdx, m.index));
    let decodedUrl = m[3];
    try {
      decodedUrl = decodeURIComponent(m[3]);
    } catch {
      /* keep raw */
    }
    figs.push({
      mode: m[1] === "right" ? "right" : "block",
      mult: parseFloat(m[2]) || 1,
      url: decodedUrl,
    });
    lastIdx = m.index + m[0].length;
  }
  textParts.push(html.slice(lastIdx));
  if (figs.length === 0) return null;

  const segments: BoardStemParsedSegment[] = [];
  let pendingText = trimEdgeBrs(textParts[0] || "");

  for (let i = 0; i < figs.length; i++) {
    const fig = figs[i];
    const nextRaw = trimEdgeBrs(textParts[i + 1] || "");
    if (fig.mode === "right") {
      if (pendingText) {
        segments.push({ kind: "right_row", leftHtml: pendingText, url: fig.url, mult: fig.mult });
        pendingText = nextRaw;
      } else {
        const paraSplitIdx = nextRaw.indexOf("<br/><br/>");
        if (paraSplitIdx >= 0) {
          const leftPart = trimEdgeBrs(nextRaw.slice(0, paraSplitIdx));
          const restPart = trimEdgeBrs(nextRaw.slice(paraSplitIdx + 10));
          segments.push({ kind: "right_row", leftHtml: leftPart, url: fig.url, mult: fig.mult });
          pendingText = restPart;
        } else {
          segments.push({ kind: "right_row", leftHtml: nextRaw, url: fig.url, mult: fig.mult });
          pendingText = "";
        }
      }
    } else {
      if (pendingText) {
        segments.push({ kind: "html", html: pendingText });
      }
      segments.push({ kind: "fig", url: fig.url, mult: fig.mult });
      pendingText = nextRaw;
    }
  }
  if (pendingText) {
    segments.push({ kind: "html", html: pendingText });
  }
  return segments;
}

/**
 * React 19 에서 부모 재렌더 시 새 `{ __html }` 객체가 전달되어 MathJax `<mjx-container>` 가 초기화되는 현상을 방지하는 메모이즈 수식 블록
 */
const PreviewMathHtml = React.memo(function PreviewMathHtml({
  html,
  className,
  as = "div",
}: {
  html: string;
  className?: string;
  as?: "div" | "span";
}) {
  const ref = useRef<HTMLElement>(null);
  const scaleCtx = React.useContext(BoardImageScaleContext);
  const parsedSegments = useMemo(
    () => (as === "span" ? null : parseBoardHtmlWithStemFigures(html)),
    [html, as]
  );
  const innerHtml = useMemo(() => ({ __html: html }), [html]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (html.includes("$") || html.includes("\\(") || html.includes("\\[") || html.includes("\\begin{")) {
      void typesetAdminMathInElement(el);
    }
  }, [html]);

  if (as === "span") {
    return <span ref={ref as React.RefObject<HTMLSpanElement>} className={className} dangerouslySetInnerHTML={innerHtml} />;
  }
  if (parsedSegments) {
    const baseScale = scaleCtx.globalScale ?? 0.95;
    return (
      <div ref={ref as React.RefObject<HTMLDivElement>} className={`${className || ""} space-y-2.5`}>
        {parsedSegments.map((seg, idx) => {
          if (seg.kind === "html") {
            return <div key={idx} dangerouslySetInnerHTML={{ __html: seg.html }} />;
          }
          if (seg.kind === "fig") {
            return (
              <div key={idx} className="pt-1 pb-0.5 w-full flex justify-start">
                <div
                  className="w-fit max-w-full flex justify-center"
                  style={{ minWidth: "min(100%, calc(93.33% - 72px))" }}
                >
                  <SmartCropImg
                    src={seg.url}
                    scale={baseScale * seg.mult}
                    className="rounded-xl bg-white p-2.5 border border-slate-200/90"
                  />
                </div>
              </div>
            );
          }
          return (
            <div key={idx} className="flex flex-col md:flex-row md:items-start justify-between gap-5">
              <div className="flex-1 min-w-0" dangerouslySetInnerHTML={{ __html: seg.leftHtml }} />
              <div className="shrink-0 max-w-full flex items-start">
                <SmartCropImg
                  src={seg.url}
                  scale={baseScale * seg.mult}
                  className="rounded-xl bg-white p-2.5 border border-slate-200/90"
                />
              </div>
            </div>
          );
        })}
      </div>
    );
  }
  return <div ref={ref as React.RefObject<HTMLDivElement>} className={className} dangerouslySetInnerHTML={innerHtml} />;
});

/**
 * 본문 맨 앞줄에 구버전 병합으로 '2) 날짜의 합\n...' 같은 상위 소주제 캡슐 헤더가 붙어 있는 경우 분리합니다.
 * (실제 질문 문장이 아닌 1~2자리 번호 + ')' + 짧은 소주제 제목 줄만 상위 헤더로 분리)
 */
function extractLeadingSubTopicHeader(rawText: string): { subTopic: string | null; restText: string } {
  const src = String(rawText || "");
  const m = src.match(/^\s*(\d{1,2}\)\s+[^\r\n]{1,42})\r?\n+([\s\S]+)$/);
  if (!m) return { subTopic: null, restText: src };
  const header = m[1].trim();
  if (/(?:세요|시오|합니까|입니까|인가요|봅시다|\?)\s*$/.test(header)) {
    return { subTopic: null, restText: src };
  }
  return { subTopic: header, restText: m[2].trim() };
}

/**
 * 구버전 병합 문항(예: p.79 #1)처럼 파란색 대표 탐구 안내문('~알아봅시다. □ 안에 알맞은 수를 써넣으세요.')과
 * 검은색 본문 발문('율이네 집에서... 물음에 답하세요.')이 한 텍스트 안에 줄바꿈으로 합쳐진 경우 첫 문단을 파란 대표 발문으로 분리합니다.
 */
function splitInquiryLeadFromCommonStem(
  stem: string,
  hasExplicitLead: boolean
): { extractedLead: string | null; restStem: string } {
  const trimmed = String(stem || "").trim();
  if (hasExplicitLead || !trimmed.includes("\n")) {
    return { extractedLead: null, restStem: trimmed };
  }
  const m = trimmed.match(/^([^\r\n]+)\r?\n+([\s\S]+)$/);
  if (!m) return { extractedLead: null, restStem: trimmed };
  const firstPara = m[1].trim();
  const restParas = m[2].trim();
  const looksLikeInquiryLead =
    /(?:알아봅시다|읽어\s*봅시다|생각해\s*봅시다|찾아봅시다|비교해\s*봅시다|더하고\s*뺍니다|계산합니다|나타냅니다|이해해\s*봅시다)/.test(
      firstPara
    );
  const restIsCompleteStem =
    !/^\s*\[(?:오른쪽\s*(?:도형|그림)|우측\s*(?:도형|그림)|도형|그림):/.test(restParas) &&
    /[가-힣]{4,}/.test(restParas) &&
    /(?:답하세요|답하시오|구하세요|써넣으세요|봅시다|나타내세요|그리세요|고르세요|찾으세요|\?)\s*$/.test(restParas);
  if (looksLikeInquiryLead && restIsCompleteStem) {
    return { extractedLead: firstPara, restStem: restParas };
  }
  return { extractedLead: null, restStem: trimmed };
}

/**
 * 구버전 잠금 문항(Vision OCR)과 신규 IDML 문항 간 수식 감싸기 차이('$17$개' vs '17개', '$\square$' vs '□', '$\bigcirc$' vs '○')가 있어도
 * 동일한 공통 발문으로 정확히 인식·병합하기 위한 비교용 정규화 함수
 */
function normalizeStemForComparison(raw: string): string {
  return String(raw || "")
    .replace(/\[(?:오른쪽\s*(?:도형|그림)|우측\s*(?:도형|그림)|도형|그림)\s*:\s*[^\]]+\]|\[서브번호표시\]/g, " ")
    .replace(/\[(?:검은\s*네모|색칠\s*네모)\]|[▪◾]/g, "■")
    .replace(
      /\$\s*\\boxed\{\\phantom\{[0\s]*\}\}\s*\$|\$\s*\\square\s*\$|\\square\b|▢|[▫◽]|\[(?:빈\s*네모|흰\s*네모|작은\s*네모|네모\s*기호|큰\s*빈칸|둥근\s*빈칸|넓은\s*빈칸|큰\s*네모|필기\s*빈칸|필기칸|각도2?|미니\s*그림|인라인\s*그림|작은\s*그림|기호\s*그림)(?:\s*:\s*[^\]]+)?\]/g,
      "□"
    )
    .replace(/\[(?:굵게|볼드|색칠|주황글자|주황색|주황|노랑|빨강|파랑|초록|보라|분홍|(?:색상:)?#[0-9a-fA-F]{3,6}):([^\[\]\n]+)\]/g, "$1")
    .replace(/(?<!\*)\*\*([^\*\n]+?)\*\*(?!\*)/g, "$1")
    .replace(/==([^=\n]+)==/g, "$1")
    .replace(/\$\s*(?:\\bigcirc|○)\s*\$|\\bigcirc\b/g, "○")
    .replace(/\$\s*([0-9]+(?:[.,][0-9]+)?|[A-Za-z]|[ㄱ-ㅎ가-힣]|[+\-=<>×÷])\s*\$/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function scoreRichInlineStemTags(s: string): number {
  let score = 0;
  const figRe = /\[(?:오른쪽\s*(?:도형|그림)|우측\s*(?:도형|그림)|도형|그림):[^\]]+\]/g;
  while (figRe.exec(s) !== null) score += 2;
  const re =
    /\[(?:각도2?|미니\s*그림|인라인\s*그림|작은\s*그림|기호\s*그림|굵게|볼드|색칠|주황글자|주황색|주황|노랑|빨강|파랑|초록|보라|분홍|(?:색상:)?#[0-9a-fA-F]{3,6}|큰\s*빈칸|둥근\s*빈칸|넓은\s*빈칸)(?::[^\]]*)?\]|▢|==[^=\n]+==|\*\*[^\*\n]+?\*\*/g;
  while (re.exec(s) !== null) score++;
  return score;
}

function pickRichestStemCandidate(candidates: string[]): string {
  let best = candidates[0] || "";
  let bestScore = scoreRichInlineStemTags(best);
  for (let i = 1; i < candidates.length; i++) {
    const sc = scoreRichInlineStemTags(candidates[i]);
    if (sc > bestScore) {
      best = candidates[i];
      bestScore = sc;
    }
  }
  return best;
}

/** 하단 추가 발문(question_2) 또는 소소문항(①②③) 공통 접두어가 실제 공통 지시문인지 판별 ([식]/[답]/[풀이]/___ 및 '두 수의 차 :' 등 답안 라벨 제외) */
function isHoistableCommonQuestion2Prefix(raw: string): boolean {
  const trimmed = String(raw || "").trim();
  if (!trimmed) return false;
  if (/_{3,}/.test(trimmed)) return false;
  if (/^\s*(?:\[\s*(?:풀이|식|답|예|설명|이유)\s*\]|(?:풀이|식|답|이유|설명)\s*:)/.test(trimmed)) {
    return false;
  }
  if (/:\s*$/.test(trimmed) && !/(?:다음|아래|같습니다|고르|찾으|써넣|구하|계산|나타내|그리|답하)/.test(trimmed)) {
    return false;
  }
  const plainForHangul = normalizeStemForComparison(trimmed).replace(/\[[^\]]*\]|\$[^$]*\$/g, " ");
  const hangulMatches = plainForHangul.match(/[가-힣]/g);
  return (hangulMatches ? hangulMatches.length : 0) >= 4;
}

/**
 * 소문항((1),(2),(3)) 또는 소소문항((2) 아래 ①,②,③) 텍스트 배열에서
 * 공통 지시문(예: '같은 방법으로 다음 식을 계산하세요.' 또는 '(2) 같은 방법으로 다음 식을 계산하세요.')과 개별 항목 본문을 분리
 */
function splitSharedInstructionFromTexts(
  members: Array<Pick<PreviewProblem, "sub_num" | "sub_sub_num">>,
  rawTexts: string[]
): {
  sharedPrefix: string;
  remainders: string[];
} {
  const texts = rawTexts.map((t) => String(t || "").replace(/\s*\[서브번호표시\]\s*/g, " ").trim());
  if (members.length === 0) {
    return { sharedPrefix: "", remainders: [] };
  }
  if (members.length === 1) {
    const p = members[0];
    const sNum = Number(p?.sub_num) || 0;
    const ssNum = Number(p?.sub_sub_num) || 0;
    const txt = texts[0] || "";
    if (txt) {
      if (ssNum >= 1 && ssNum <= 20) {
        const reCircled = new RegExp(`(?:^|\\n|\\s)(${CIRCLED_NUMS[ssNum - 1]})`);
        const mCircled = reCircled.exec(txt);
        if (mCircled) {
          const off = mCircled.index + (mCircled[0].length - mCircled[1].length);
          const pref = txt.slice(0, off).trim();
          if (isHoistableCommonQuestion2Prefix(pref)) {
            return { sharedPrefix: pref, remainders: [txt.slice(off).trim()] };
          }
        }
      }
      if (sNum > 0) {
        const circledAlt = ssNum === 0 && sNum >= 1 && sNum <= 20 ? `|${CIRCLED_NUMS[sNum - 1]}` : "";
        const reSingle = new RegExp(
          `(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\]${circledAlt})`
        );
        const mSingle = reSingle.exec(txt);
        if (mSingle) {
          const off = mSingle.index + (mSingle[0].length - mSingle[1].length);
          const pref = txt.slice(0, off).trim();
          if (isHoistableCommonQuestion2Prefix(pref)) {
            return { sharedPrefix: pref, remainders: [txt.slice(off).trim()] };
          }
        }
      }
    }
    return { sharedPrefix: "", remainders: [txt] };
  }

  if (!texts.every((t) => t.length > 0)) {
    return { sharedPrefix: "", remainders: texts };
  }

  const normWs = normalizeStemForComparison;
  const answerGuideLineRe =
    /\r?\n\s*(?:\[\s*(?:풀이|식|답|예|설명|이유)\s*\]|_{3,}|(?:풀이|식|답|이유|설명)\s*:)/;

  // (A) 모든 항목의 텍스트가 동일한 경우 (뒤에 [식]/[답]/___ 필기 가이드 줄이 붙어 있으면 지시문만 끌어올리고 필기칸은 각 항목에 유지)
  const firstNorm = normWs(texts[0] || "");
  if (firstNorm.length > 0 && texts.every((t) => normWs(t) === firstNorm)) {
    const guideSplit = answerGuideLineRe.exec(texts[0]);
    if (guideSplit && guideSplit.index > 0) {
      const head = texts[0].slice(0, guideSplit.index).trim();
      if (isHoistableCommonQuestion2Prefix(head)) {
        const heads = texts.map((t) => {
          const gs = answerGuideLineRe.exec(t);
          return gs ? t.slice(0, gs.index).trim() : head;
        });
        const tails = texts.map((t) => {
          const gs = answerGuideLineRe.exec(t);
          return gs ? t.slice(gs.index).trim() : "";
        });
        return {
          sharedPrefix: pickRichestStemCandidate(heads),
          remainders: tails,
        };
      }
    }
    if (isHoistableCommonQuestion2Prefix(texts[0])) {
      return {
        sharedPrefix: pickRichestStemCandidate(texts),
        remainders: members.map(() => ""),
      };
    }
    return { sharedPrefix: "", remainders: texts };
  }

  // (B-1) 원문자 소소문항(①, ②, ③...) 마커가 있고 그 앞 문장('(2) 같은 방법으로 다음 식을 계산하세요.' 등)이 일치하는 경우
  const circledIndices: number[] = [];
  for (let idx = 0; idx < members.length; idx++) {
    const ssNum = Number(members[idx].sub_sub_num) || 0;
    const cChar = ssNum >= 1 && ssNum <= 20 ? CIRCLED_NUMS[ssNum - 1] : idx < 20 ? CIRCLED_NUMS[idx] : "";
    if (!cChar) {
      circledIndices.push(-1);
      continue;
    }
    const reC = new RegExp(`(?:^|\\n|\\s)(${cChar})`);
    const mC = reC.exec(texts[idx]);
    if (!mC) circledIndices.push(-1);
    else circledIndices.push(mC.index + (mC[0].length - mC[1].length));
  }
  if (circledIndices.every((idx) => idx > 0)) {
    const prefix0 = texts[0].slice(0, circledIndices[0]).trim();
    const prefix0Norm = normWs(prefix0);
    if (
      isHoistableCommonQuestion2Prefix(prefix0) &&
      texts.every((t, i) => normWs(t.slice(0, circledIndices[i])) === prefix0Norm)
    ) {
      const prefixes = texts.map((t, i) => t.slice(0, circledIndices[i]).trim());
      return {
        sharedPrefix: pickRichestStemCandidate(prefixes),
        remainders: texts.map((t, i) => t.slice(circledIndices[i]).trim()),
      };
    }
  }

  // (B-2) 각 소문항 안에 서로 다른 '(1)', '(2)', '(3)' (또는 [방법 1]) 마커가 있고 그 앞 공통 문장이 일치하는 경우
  const distinctSubNums = new Set(members.map((m) => Number(m.sub_num) || 0));
  if (distinctSubNums.size === members.length && !distinctSubNums.has(0)) {
    const subMarkerIndices: number[] = [];
    for (let idx = 0; idx < members.length; idx++) {
      const sNum = Number(members[idx].sub_num) || 0;
      const circled = sNum >= 1 && sNum <= 20 ? `|${CIRCLED_NUMS[sNum - 1]}` : "";
      const re = new RegExp(
        `(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\]${circled})`
      );
      const match = re.exec(texts[idx]);
      if (!match) subMarkerIndices.push(-1);
      else subMarkerIndices.push(match.index + (match[0].length - match[1].length));
    }
    if (subMarkerIndices.every((idx) => idx > 0)) {
      const prefix0 = texts[0].slice(0, subMarkerIndices[0]).trim();
      const prefix0Norm = normWs(prefix0);
      if (
        isHoistableCommonQuestion2Prefix(prefix0) &&
        texts.every((t, i) => normWs(t.slice(0, subMarkerIndices[i])) === prefix0Norm)
      ) {
        const prefixes = texts.map((t, i) => t.slice(0, subMarkerIndices[i]).trim());
        return {
          sharedPrefix: pickRichestStemCandidate(prefixes),
          remainders: texts.map((t, i) => t.slice(subMarkerIndices[i]).trim()),
        };
      }
    }
  }

  // (C) 소문항 번호 없이 줄바꿈/마침표 뒤에 개별 식·문장이 이어지는 어절 단위 공통 접두어 병합
  const tokenized = texts.map((t) => {
    const list: Array<{ tok: string; start: number; end: number }> = [];
    const reTok = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = reTok.exec(t)) !== null) {
      list.push({ tok: m[0], start: m.index, end: m.index + m[0].length });
    }
    return list;
  });
  const minToks = Math.min(...tokenized.map((arr) => arr.length));
  let commonTokCnt = 0;
  while (
    commonTokCnt < minToks &&
    tokenized.every((arr) => normWs(arr[commonTokCnt].tok) === normWs(tokenized[0][commonTokCnt].tok))
  ) {
    const tok0 = tokenized[0][commonTokCnt].tok;
    if (/^(?:_{3,}|\[\s*(?:풀이|식|답|예|설명|이유)\s*\])$/.test(tok0)) break;
    commonTokCnt++;
  }

  if (commonTokCnt > 0) {
    let safeTokCnt = 0;
    for (let k = commonTokCnt - 1; k >= 0; k--) {
      const endPos0 = tokenized[0][k].end;
      const followedByNewlineAll = texts.every((t, idx) =>
        /^[^\S\r\n]*\r?\n/.test(t.slice(tokenized[idx][k].end))
      );
      if (/[.?!…:]$/.test(tokenized[0][k].tok) || followedByNewlineAll) {
        safeTokCnt = k + 1;
        break;
      }
      if (k === commonTokCnt - 1 && tokenized.some((arr) => arr.length === commonTokCnt) && endPos0 >= 8) {
        safeTokCnt = commonTokCnt;
        break;
      }
    }
    if (safeTokCnt > 0) {
      const stemCandidates = texts.map((t, idx) => t.slice(0, tokenized[idx][safeTokCnt - 1].end).trim());
      const stemText = pickRichestStemCandidate(stemCandidates);
      if (isHoistableCommonQuestion2Prefix(stemText)) {
        return {
          sharedPrefix: stemText,
          remainders: texts.map((t, idx) => t.slice(tokenized[idx][safeTokCnt - 1].end).trim()),
        };
      }
    }
  }

  return { sharedPrefix: "", remainders: texts };
}

/** 다중 소문항의 하단 추가 발문(question_2)에서 공통 하단 발문과 소문항별 하단 본문을 분리 */
function splitCommonQuestion2AndSubPrompts(members: PreviewProblem[]): {
  commonQuestion2: string;
  subQuestion2s: string[];
} {
  const { sharedPrefix, remainders } = splitSharedInstructionFromTexts(
    members,
    members.map((m) => m?.question_2 || "")
  );
  return { commonQuestion2: sharedPrefix, subQuestion2s: remainders };
}

/**
 * 한 슬라이드 구간(PROB_GROUP)에 실제로 묶인 소문항/소소문항 묶음(예: p.8 구간 2의 (2) ①, ②, ③) 기준으로
 * 하단 추가 발문(question_2) 또는 소소문항 발문(subPrompt)의 공통 지시문을 추출합니다.
 */
function refineSlideUnitSubPrompts(
  entries: Array<{ prob: PreviewProblem; baseSubPrompt: string; ownImages: string[] }>,
  hasSubCards: boolean
): {
  commonQuestion2: string;
  members: Array<{
    prob: PreviewProblem;
    subPrompt: string;
    subQuestion2: string;
    subGroupIntro: string | null;
    ownImages: string[];
  }>;
} {
  if (!hasSubCards || entries.length === 0) {
    return {
      commonQuestion2: "",
      members: entries.map((e) => ({
        prob: e.prob,
        subPrompt: "",
        subQuestion2: e.prob.question_2 || "",
        subGroupIntro: null,
        ownImages: e.ownImages,
      })),
    };
  }

  const unitProbs = entries.map((e) => e.prob);
  const q2Split = splitSharedInstructionFromTexts(
    unitProbs,
    unitProbs.map((p) => p.question_2 || "")
  );
  let unitCommonQ2 = q2Split.sharedPrefix;
  const subQ2s = [...q2Split.remainders];
  const subPrompts = entries.map((e) => e.baseSubPrompt);
  const subGroupIntros: Array<string | null> = entries.map(() => null);

  // question_2가 비어 있고 본문 subPrompt 안에 '(2) 같은 방법으로 다음 식을 계산하세요. ① ...' 처럼 공통 소문항 발문이 반복되는 경우(예: PRO 3-1 1단원 p.8)
  if (!unitCommonQ2 && entries.length >= 2 && subQ2s.every((t) => !t)) {
    const spSplit = splitSharedInstructionFromTexts(unitProbs, subPrompts);
    if (spSplit.sharedPrefix && spSplit.remainders.every((r) => r.length > 0)) {
      unitCommonQ2 = spSplit.sharedPrefix;
      for (let i = 0; i < subPrompts.length; i++) {
        subPrompts[i] = spSplit.remainders[i];
      }
    }
  }

  // 한 슬라이드에 (1)과 (2) ①②③ 이 함께 병합된 경우: 연속된 동일 sub_num 묶음(2개 이상)의 공통 발문을 첫 항목 바로 위에 1회만 출력
  if (!unitCommonQ2 && entries.length >= 3) {
    let start = 0;
    while (start < entries.length) {
      const grpSubNum = Number(unitProbs[start].sub_num) || 0;
      let end = start + 1;
      while (end < entries.length && grpSubNum > 0 && (Number(unitProbs[end].sub_num) || 0) === grpSubNum) {
        end++;
      }
      if (grpSubNum > 0 && end - start >= 2 && (start > 0 || end < entries.length)) {
        const subSliceProbs = unitProbs.slice(start, end);
        const subSliceQ2 = splitSharedInstructionFromTexts(
          subSliceProbs,
          subQ2s.slice(start, end)
        );
        if (subSliceQ2.sharedPrefix) {
          subGroupIntros[start] = subSliceQ2.sharedPrefix;
          for (let k = start; k < end; k++) {
            subQ2s[k] = subSliceQ2.remainders[k - start];
          }
        } else if (subQ2s.slice(start, end).every((t) => !t)) {
          const subSliceSp = splitSharedInstructionFromTexts(
            subSliceProbs,
            subPrompts.slice(start, end)
          );
          if (subSliceSp.sharedPrefix && subSliceSp.remainders.every((r) => r.length > 0)) {
            subGroupIntros[start] = subSliceSp.sharedPrefix;
            for (let k = start; k < end; k++) {
              subPrompts[k] = subSliceSp.remainders[k - start];
            }
          }
        }
      }
      start = end;
    }
  }

  return {
    commonQuestion2: unitCommonQ2,
    members: entries.map((e, i) => ({
      prob: e.prob,
      subPrompt: subPrompts[i],
      subQuestion2: subQ2s[i],
      subGroupIntro: subGroupIntros[i],
      ownImages: e.ownImages,
    })),
  };
}

/** 다중 소문항(예: 1(1),(2) 또는 22(1)~(3))에서 공통 발문과 소문항별 발문을 분리 */
function splitCommonStemAndSubPrompts(members: PreviewProblem[]): {
  extractedSubTopic: string | null;
  commonStem: string;
  subPrompts: string[];
  commonQuestion2: string;
  subQuestion2s: string[];
  sharedImages: string[];
  ownImagesList: string[][];
} {
  const { commonQuestion2, subQuestion2s } = splitCommonQuestion2AndSubPrompts(members);
  const cleanedQuestions = members.map((m) =>
    extractLeadingSubTopicHeader(String(m?.question || "").replace(/\s*\[서브번호표시\]\s*/g, " ").trim())
  );
  const extractedSubTopic = cleanedQuestions.find((c) => Boolean(c.subTopic))?.subTopic || null;

  if (members.length <= 1) {
    const p = members[0];
    const sNum = Number(p?.sub_num) || 0;
    const hasShared1 = Boolean(
      p?.is_shared_stem && !p?.image_box?.user_detached_shared && p?.image_url && sNum > 0
    );
    const hasShared2 = Boolean(
      p?.is_shared_stem_2 && !p?.image_2_box?.user_detached_shared && p?.image_2_url && sNum > 0
    );
    const singleShared = Array.from(
      new Set([hasShared1 ? p?.image_url : null, hasShared2 ? p?.image_2_url : null].filter(Boolean) as string[])
    );
    const imgs = [!hasShared1 ? p?.image_url : null, !hasShared2 ? p?.image_2_url : null].filter(Boolean) as string[];
    const qText = cleanedQuestions[0]?.restText || p?.question || "";
    if (sNum > 0) {
      const reSingle = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\])`);
      const mSingle = reSingle.exec(qText);
      if (mSingle) {
        const off = mSingle.index + (mSingle[0].length - mSingle[1].length);
        return {
          extractedSubTopic,
          commonStem: qText.slice(0, off).trim(),
          subPrompts: [qText.slice(off).trim()],
          commonQuestion2,
          subQuestion2s,
          sharedImages: singleShared,
          ownImagesList: [imgs],
        };
      }
      if (imgs.length > 0 || singleShared.length > 0 || Boolean(commonQuestion2)) {
        return {
          extractedSubTopic,
          commonStem: qText,
          subPrompts: [`(${sNum})`],
          commonQuestion2,
          subQuestion2s,
          sharedImages: singleShared,
          ownImagesList: [imgs],
        };
      }
    }
    return {
      extractedSubTopic,
      commonStem: qText,
      subPrompts: [""],
      commonQuestion2: "",
      subQuestion2s,
      sharedImages: [],
      ownImagesList: [[p?.image_url, p?.image_2_url].filter(Boolean) as string[]],
    };
  }

  const nonEmptyImg1 = members.map((m) => m.image_url).filter(Boolean) as string[];
  const distinctImg1 = Array.from(new Set(nonEmptyImg1));
  const anyDetached1 = members.some((m) => Boolean(m?.image_box?.user_detached_shared));
  const explicitShared1 = members.find(
    (m) => Boolean(m?.is_shared_stem && !m?.image_box?.user_detached_shared && m?.image_url)
  );
  const firstImg1 = members[0]?.image_url || null;
  const allSameFirstImg = Boolean(firstImg1 && !anyDetached1 && members.every((m) => m.image_url === firstImg1));
  const sharedImg1 =
    !anyDetached1 && distinctImg1.length === 1 && nonEmptyImg1.length >= 2
      ? allSameFirstImg
        ? firstImg1
        : explicitShared1?.image_url || null
      : null;

  const nonEmptyImg2 = members.map((m) => m.image_2_url).filter(Boolean) as string[];
  const distinctImg2 = Array.from(new Set(nonEmptyImg2));
  const anyDetached2 = members.some((m) => Boolean(m?.image_2_box?.user_detached_shared));
  const explicitShared2 = members.find(
    (m) => Boolean(m?.is_shared_stem_2 && !m?.image_2_box?.user_detached_shared && m?.image_2_url)
  );
  const firstImg2 = members[0]?.image_2_url || null;
  const allSameSecondImg = Boolean(
    firstImg2 && sharedImg1 && !anyDetached2 && members.every((m) => m.image_2_url === firstImg2)
  );
  const sharedImg2 =
    !anyDetached2 && distinctImg2.length === 1 && nonEmptyImg2.length >= 2
      ? allSameSecondImg
        ? firstImg2
        : explicitShared2?.image_2_url || null
      : null;

  const sharedImages = Array.from(new Set([sharedImg1, sharedImg2].filter(Boolean) as string[]));
  const sharedSet = new Set(sharedImages);
  const ownImagesList = members.map((m) => {
    const out: string[] = [];
    if (m.image_url && !sharedSet.has(m.image_url)) {
      out.push(m.image_url);
    }
    if (m.image_2_url && !sharedSet.has(m.image_2_url)) {
      out.push(m.image_2_url);
    }
    return out;
  });

  const texts = cleanedQuestions.map((c) => c.restText.trim());
  const normWs = normalizeStemForComparison;

  // (A) 모든 소문항의 텍스트가 공백 정규화 기준 완전히 동일한 경우 (예: 각 소문항 본문이 개별 이미지로 크롭된 워크북 p.7 확인2):
  //     두 문장으로 이루어진 공통 발문이라도 중간 마침표에서 잘리지 않고 전체가 메인 발문으로 병합됩니다.
  const firstNorm = normWs(texts[0] || "");
  if (firstNorm.length > 0 && texts.every((t) => normWs(t) === firstNorm)) {
    return {
      extractedSubTopic,
      commonStem: pickRichestStemCandidate(texts),
      subPrompts: members.map((m, idx) => `(${m.sub_num || idx + 1})`),
      commonQuestion2,
      subQuestion2s,
      sharedImages,
      ownImagesList,
    };
  }

  // (B) 모든 소문항 텍스트 안에 '(1)', '(2)' 마커가 존재하는 경우 (줄바꿈 vs 공백 차이가 있어도 공통 발문 병합)
  const markerIndices: number[] = [];
  for (let idx = 0; idx < members.length; idx++) {
    const m = members[idx];
    const qText = texts[idx];
    const sNum = Number(m.sub_num) || 0;
    if (sNum <= 0) {
      markerIndices.push(-1);
      continue;
    }
    const re = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sNum}\\s*\\])`);
    const match = re.exec(qText);
    if (!match) {
      markerIndices.push(-1);
    } else {
      const offset = match.index + (match[0].length - match[1].length);
      markerIndices.push(offset);
    }
  }

  if (markerIndices.every((idx) => idx >= 0)) {
    const prefix0 = texts[0].slice(0, markerIndices[0]).trim();
    const prefix0Norm = normWs(prefix0);
    const allSharePrefix =
      (prefix0Norm.length === 0 || prefix0Norm.length >= 4) &&
      texts.every((qText, i) => normWs(qText.slice(0, markerIndices[i])) === prefix0Norm);
    if (allSharePrefix) {
      const prefixes = texts.map((qText, i) => qText.slice(0, markerIndices[i]).trim());
      return {
        extractedSubTopic,
        commonStem: pickRichestStemCandidate(prefixes),
        subPrompts: texts.map((qText, i) => qText.slice(markerIndices[i]).trim()),
        commonQuestion2,
        subQuestion2s,
        sharedImages,
        ownImagesList,
      };
    }
  }

  // (C) 어절 단위(줄바꿈/공백 불일치 내성) 공통 접두어 병합:
  //     '물음에 답하세요.' 또는 '사람의 수에 따른 식을 쓰고...' 마지막 문장이 마침표로 끝났을 때
  //     이전 문장의 '. '로 거꾸로 되돌아가 문장이 쪼개지는 현상을 방지합니다.
  const tokenized = texts.map((t) => {
    const list: Array<{ tok: string; start: number; end: number }> = [];
    const reTok = /\S+/g;
    let m: RegExpExecArray | null;
    while ((m = reTok.exec(t)) !== null) {
      list.push({ tok: m[0], start: m.index, end: m.index + m[0].length });
    }
    return list;
  });
  const minToks = Math.min(...tokenized.map((arr) => arr.length));
  let commonTokCnt = 0;
  while (
    commonTokCnt < minToks &&
    tokenized.every((arr) => normWs(arr[commonTokCnt].tok) === normWs(tokenized[0][commonTokCnt].tok))
  ) {
    commonTokCnt++;
  }

  if (commonTokCnt > 0) {
    let safeTokCnt = 0;
    const lastCommonTok = tokenized[0][commonTokCnt - 1].tok;
    const oneIsFullPrefix = tokenized.some((arr) => arr.length === commonTokCnt);
    if (oneIsFullPrefix || /[.?!…:]$/.test(lastCommonTok)) {
      safeTokCnt = commonTokCnt;
    } else {
      for (let k = commonTokCnt - 1; k >= 0; k--) {
        if (/[.?!…:]$/.test(tokenized[0][k].tok)) {
          safeTokCnt = k + 1;
          break;
        }
      }
      if (safeTokCnt === 0 && texts[0].slice(0, tokenized[0][commonTokCnt - 1].end).trim().length >= 16) {
        safeTokCnt = commonTokCnt;
      }
    }

    if (safeTokCnt > 0) {
      const stemCandidates = texts.map((t, idx) => t.slice(0, tokenized[idx][safeTokCnt - 1].end).trim());
      const stemText = pickRichestStemCandidate(stemCandidates);
      if (stemText.length >= 4) {
        return {
          extractedSubTopic,
          commonStem: stemText,
          subPrompts: texts.map((t, idx) => {
            const cutPos = tokenized[idx][safeTokCnt - 1].end;
            const rest = t.slice(cutPos).trim();
            if (rest) return rest;
            return ownImagesList[idx].length > 0 ? "" : `(${members[idx].sub_num || idx + 1})`;
          }),
          commonQuestion2,
          subQuestion2s,
          sharedImages,
          ownImagesList,
        };
      }
    }
  }

  return {
    extractedSubTopic,
    commonStem: "",
    subPrompts: texts,
    commonQuestion2,
    subQuestion2s,
    sharedImages,
    ownImagesList,
  };
}

function bandName(idx: number, total: number): string {
  if (total === 1) return "전체";
  if (total === 2) return idx === 0 ? "상단" : "하단";
  if (total === 3) return idx === 0 ? "상단" : idx === 1 ? "중단" : "하단";
  return `구간 ${idx + 1}`;
}

function sortClientPreviewProblems(list: PreviewProblem[]): PreviewProblem[] {
  return [...list].sort((a, b) => {
    const pA = Number(a.page_number) || 9999;
    const pB = Number(b.page_number) || 9999;
    if (pA !== pB) return pA - pB;

    const soA = Number(a.sort_order) || 0;
    const soB = Number(b.sort_order) || 0;
    if (soA > 0 && soB > 0 && soA !== soB) return soA - soB;

    const qA = String(a.question_number ?? "").trim().replace(/-0$/, "");
    const qB = String(b.question_number ?? "").trim().replace(/-0$/, "");
    const qCmp = qA.localeCompare(qB, "ko", { numeric: true });
    if (qCmp !== 0) return qCmp;

    const sA = Number(a.sub_num) || 0;
    const sB = Number(b.sub_num) || 0;
    if (sA !== sB) return sA - sB;

    return (Number(a.sub_sub_num) || 0) - (Number(b.sub_sub_num) || 0);
  });
}

/**
 * 전자칠판 비문항 노출 여부 판별:
 * - 개별 숨김(np.is_hidden === true) 항목은 숨김
 * - 상단 비문항 유형별 On/Off 스위치(npVisibility)에 따라 즉시 표시/숨김 제어
 */
function isVisibleBoardNonProblem(np: PreviewNonProblem, npVisibility: NpVisibilityMap): boolean {
  if (np.is_hidden) return false;
  const cat = classifyNonProblemCategory(np);
  return Boolean(npVisibility[cat]);
}

function isNumberedSubTopicText(txt: string): boolean {
  return /^\s*\d{1,2}\)\s+\S/.test(String(txt || ""));
}

/**
 * '(1) 본문...', '(2) 같은 방법으로...', '① 910 + ...' 처럼 선두 번호 마커가 있는 문장을
 * [고정폭 번호 열 + 본문 열]로 분리하여 여러 줄 줄바꿈 시에도 본문 시작선이 정확히 맞는 내어쓰기(hanging indent)를 적용합니다.
 */
function splitLeadingHangMarker(
  rawText: string
): { kind: "paren" | "circled"; marker: string; rest: string } | null {
  const src = String(rawText || "").trim();
  if (!src) return null;
  const mParen = src.match(/^(\(\s*\d{1,2}\s*\))(?:\s+|(?=[0-9$+\-×÷\\\[가-힣]))([\s\S]+)$/);
  if (mParen) {
    const rest = mParen[2].trimStart();
    if (rest && !/^(?:과|와|에서|의|처럼|을|를|은|는|이|가|이나)(?:\s|,|\.|$)/.test(rest)) {
      return {
        kind: "paren",
        marker: mParen[1].replace(/\s+/g, ""),
        rest,
      };
    }
  }
  const mCircled = src.match(/^([①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*([\s\S]+)$/);
  if (mCircled) {
    const rest = mCircled[2].trimStart();
    if (rest) {
      return {
        kind: "circled",
        marker: mCircled[1],
        rest,
      };
    }
  }
  return null;
}

function unitToItemKeys(u: LogicalUnit): string[] {
  if (u.kind === "NON_PROB_BLOCK") {
    return [`np:${u.np.non_problem_id}`];
  }
  return u.members.map((m) => `prob:${m.prob.question_id}`);
}

/**
 * A4 세로 1쪽을 오직 상·하 방향(100% 가로 풀폭)으로만 분할합니다.
 * - 좌·우 세로 2분할/3분할(칼럼 쪼개기)은 어떤 쪽에서도 절대 사용하지 않습니다.
 * - 한 화면 안에서 스크롤을 내려야 다음 문제나 도전 힌트가 나오는 일이 없도록,
 *   그림이 있는 문항·다중 소문항·비문항(개념노트/도전힌트)은 기본 모드(auto_band)에서 각각 독립된 가로 화면 1장씩 배정합니다.
 * - 검수자/선생님이 수동으로 분할·병합한 customSlidePlan(string[][])이 있으면 해당 구간 구성을 최우선 적용합니다.
 */
function buildLandscapeSlidesForPage(
  pageNumber: number,
  pageProblems: PreviewProblem[],
  pageNonProblems: PreviewNonProblem[],
  splitMode: SplitMode,
  npVisibility: NpVisibilityMap,
  customSlidePlan?: string[][] | null
): LandscapeSlide[] {
  type StreamEntry =
    | { type: "PROB_RAW_GROUP"; sortOrder: number; qnum: string; members: PreviewProblem[] }
    | { type: "NP_RAW"; sortOrder: number; np: PreviewNonProblem };

  type AtomicSlideItem =
    | { kind: "NP"; key: string; unit: Extract<LogicalUnit, { kind: "NON_PROB_BLOCK" }> }
    | {
        kind: "PROB_MEMBER";
        key: string;
        probGroupIdx: number;
        qnum: string;
        corner: string;
        sortOrder: number;
        subTopicRibbon: string | null;
        inquiryLead: string | null;
        cleanCommonStem: string;
        commonQuestion2: string;
        sharedImages: string[];
        prob: PreviewProblem;
        subPrompt: string;
        subQuestion2: string;
        ownImages: string[];
      };

  const probGroups: Array<{ sortOrder: number; qnum: string; seenSubs: Set<string>; members: PreviewProblem[] }> = [];
  for (const pr of pageProblems) {
    const qn = String(pr.question_number || "").trim();
    const subKey = `${pr.sub_num || 0}:${pr.sub_sub_num || 0}`;
    const last = probGroups[probGroups.length - 1];
    if (last && last.qnum === qn && (pr.sub_num || 0) > 0 && !last.seenSubs.has(subKey)) {
      last.members.push(pr);
      last.seenSubs.add(subKey);
    } else {
      probGroups.push({
        sortOrder: pr.sort_order || (probGroups.length + 1) * 10,
        qnum: qn,
        seenSubs: new Set([subKey]),
        members: [pr],
      });
    }
  }

  const resolveNpSortOrder = (np: PreviewNonProblem): number => {
    if (np.sort_order && np.sort_order > 0 && np.sort_order < 900) {
      return np.sort_order;
    }
    if (String(np.block_type || "").toUpperCase() === "LEARNING_GOAL") {
      const relQ = String(np.related_question_number || "").trim();
      if (relQ) {
        const matchedGrp = probGroups.find((g) => g.qnum === relQ);
        if (matchedGrp) return Math.max(1, matchedGrp.sortOrder - 2);
      }
      return 1;
    }
    return 900;
  };

  const stream: StreamEntry[] = [
    ...probGroups.map((g) => ({ type: "PROB_RAW_GROUP" as const, sortOrder: g.sortOrder, qnum: g.qnum, members: g.members })),
    ...pageNonProblems.map((np) => ({ type: "NP_RAW" as const, sortOrder: resolveNpSortOrder(np), np })),
  ].sort((a, b) => a.sortOrder - b.sortOrder);

  const units: LogicalUnit[] = [];
  const atomicByKey = new Map<string, AtomicSlideItem>();
  const orderedAtomicKeys: string[] = [];
  let probGroupCounter = 0;
  let pendingGoal: string | null = null;
  let pendingGoalNp: PreviewNonProblem | null = null;
  const goalsByRelQ = new Map<string, string>();
  const activeQnumsOnPage = new Set(probGroups.map((g) => g.qnum));

  const partitionHeaderAndLead = (
    candidates: Array<string | null | undefined>,
    rawCommonStem: string
  ): { subTopicRibbon: string | null; inquiryLead: string | null; cleanCommonStem: string } => {
    const subTopics: string[] = [];
    const proseLeads: string[] = [];
    const normCommon = normalizeStemForComparison(rawCommonStem);
    for (const raw of candidates) {
      const g = String(raw || "").trim();
      const normG = normalizeStemForComparison(g);
      if (!g || normG === normCommon) continue;
      if (isNumberedSubTopicText(g)) {
        if (!subTopics.some((st) => normalizeStemForComparison(st) === normG)) subTopics.push(g);
      } else {
        if (!proseLeads.some((pl) => normalizeStemForComparison(pl) === normG)) proseLeads.push(g);
      }
    }
    const { extractedLead, restStem } = splitInquiryLeadFromCommonStem(rawCommonStem, proseLeads.length > 0);
    if (extractedLead && !proseLeads.includes(extractedLead)) {
      proseLeads.push(extractedLead);
    }
    return {
      subTopicRibbon: npVisibility.SUB_TOPIC && subTopics.length > 0 ? subTopics.join(" · ") : null,
      inquiryLead: npVisibility.LEARNING_GOAL && proseLeads.length > 0 ? proseLeads.join(" ") : null,
      cleanCommonStem: restStem,
    };
  };

  for (const item of stream) {
    if (item.type === "NP_RAW" && String(item.np.block_type || "").toUpperCase() === "LEARNING_GOAL") {
      const relQ = String(item.np.related_question_number || "").trim();
      if (relQ) {
        // 연결 대상 문항(예: 1번)이 제외(커트)되어 현재 페이지 활성 문항에 없으면 확인1 등 다른 문항으로 절대 넘어가 붙지 않도록 차단
        if (item.np.content && activeQnumsOnPage.has(relQ)) {
          const prev = goalsByRelQ.get(relQ);
          goalsByRelQ.set(relQ, prev ? `${prev} · ${item.np.content}` : item.np.content);
          pendingGoal = item.np.content;
          pendingGoalNp = item.np;
        }
        continue;
      }
      pendingGoal = pendingGoal ? `${pendingGoal} · ${item.np.content}` : item.np.content;
      pendingGoalNp = item.np;
      continue;
    }

    if (item.type === "NP_RAW") {
      // 대표 탐구 학습목표('[1] 분수의 의미를 알아봅시다...') 바로 아래에 핵심 개념 정리(CONCEPT_NOTE)가 먼저 오고
      // 그 아래에서 (1), (2)가 시작하는 경우, 첫 구간(핵심 개념 정리 화면) 최상단에도 원본 첫 줄(번호 배지 + 파란 학습목표)을 표시합니다.
      const relGoalQ = String(pendingGoalNp?.related_question_number || "").trim();
      const relNpQ = String(item.np.related_question_number || "").trim();
      const attachIntroGoalToConcept =
        Boolean(pendingGoal) &&
        npVisibility.LEARNING_GOAL &&
        String(item.np.block_type || "").toUpperCase() === "CONCEPT_NOTE" &&
        (!relGoalQ || !relNpQ || relGoalQ === relNpQ);

      const npGoalRibbon = attachIntroGoalToConcept ? pendingGoal : null;
      const npGoalBadgeQnum = attachIntroGoalToConcept ? relGoalQ || relNpQ || null : null;
      if (attachIntroGoalToConcept) {
        pendingGoal = null;
        pendingGoalNp = null;
      }

      const npUnit: Extract<LogicalUnit, { kind: "NON_PROB_BLOCK" }> = {
        kind: "NON_PROB_BLOCK",
        id: `np-${item.np.non_problem_id}`,
        np: item.np,
        sortOrder: item.sortOrder,
        goalRibbon: npGoalRibbon,
        goalBadgeQnum: npGoalBadgeQnum,
        weight: 1.8,
      };
      units.push(npUnit);
      const npKey = `np:${item.np.non_problem_id}`;
      if (!atomicByKey.has(npKey)) {
        atomicByKey.set(npKey, { kind: "NP", key: npKey, unit: npUnit });
        orderedAtomicKeys.push(npKey);
      }
      continue;
    }

    const curProbGroupIdx = probGroupCounter++;
    const allMems = item.members;
    const {
      extractedSubTopic,
      commonStem: rawCommonStem,
      subPrompts,
      commonQuestion2,
      subQuestion2s,
      sharedImages,
      ownImagesList,
    } = splitCommonStemAndSubPrompts(allMems);
    const pendingRelQ = String(pendingGoalNp?.related_question_number || "").trim();
    const matchingPendingGoal = !pendingRelQ || pendingRelQ === item.qnum ? pendingGoal : null;
    const groupPendingGoal = goalsByRelQ.get(item.qnum) || matchingPendingGoal || null;
    if (!pendingRelQ || pendingRelQ === item.qnum) {
      pendingGoal = null;
      pendingGoalNp = null;
    }

    const { subTopicRibbon, inquiryLead, cleanCommonStem } = partitionHeaderAndLead(
      [groupPendingGoal, allMems[0]?.learning_goal, extractedSubTopic],
      rawCommonStem
    );

    const groupHasSubCards = allMems.length >= 2 || Boolean(subPrompts[0]);
    allMems.forEach((prob, mIdx) => {
      const pKey = `prob:${prob.question_id}`;
      if (!atomicByKey.has(pKey)) {
        atomicByKey.set(pKey, {
          kind: "PROB_MEMBER",
          key: pKey,
          probGroupIdx: curProbGroupIdx,
          qnum: item.qnum,
          corner: allMems[0]?.corner_name || allMems[0]?.sub_unit || "",
          sortOrder: item.sortOrder + mIdx,
          subTopicRibbon,
          inquiryLead,
          cleanCommonStem,
          commonQuestion2: groupHasSubCards ? commonQuestion2 : "",
          sharedImages: groupHasSubCards ? sharedImages : [],
          prob,
          subPrompt: groupHasSubCards ? subPrompts[mIdx] || "" : "",
          subQuestion2: groupHasSubCards ? subQuestion2s[mIdx] ?? (prob.question_2 || "") : prob.question_2 || "",
          ownImages: ownImagesList[mIdx] || [],
        });
        orderedAtomicKeys.push(pKey);
      }
    });

    // 소문항마다 그림+문장이 함께 있으면 스크롤이 생기지 않도록 1~2개씩 분리하되,
    // (1)과 (2) ①②③ 처럼 서로 다른 sub_num 아래에 소소문항(①②③) 묶음이 있을 때는 sub_num 경계를 먼저 지켜 ①②③이 반으로 쪼개지지 않게 함
    const subImgCount = ownImagesList.filter((arr) => arr.length > 0).length;
    const hasLongSubPrompts = subPrompts.some((sp) => sp.replace(/^\(\s*\d+\s*\)\s*/, "").trim().length >= 22);
    const maxSubsPerSlide =
      allMems.length >= 2 && subImgCount >= 2 && (hasLongSubPrompts || sharedImages.length > 0)
        ? 1
        : allMems.length >= 2 && subImgCount >= 2
          ? 2
          : allMems.length >= 4
            ? 2
            : 3;

    const subNumRuns: Array<{ start: number; end: number }> = [];
    {
      let rStart = 0;
      while (rStart < allMems.length) {
        const sVal = Number(allMems[rStart].sub_num) || 0;
        let rEnd = rStart + 1;
        while (rEnd < allMems.length && sVal > 0 && (Number(allMems[rEnd].sub_num) || 0) === sVal) {
          rEnd++;
        }
        subNumRuns.push({ start: rStart, end: rEnd });
        rStart = rEnd;
      }
    }
    const hasNestedSubSubRun = subNumRuns.length >= 2 && subNumRuns.some((r) => r.end - r.start >= 2);
    const sliceRanges: Array<{ start: number; end: number }> = [];
    if (hasNestedSubSubRun) {
      for (const r of subNumRuns) {
        const runLen = r.end - r.start;
        const runImgCnt = ownImagesList.slice(r.start, r.end).filter((arr) => arr.length > 0).length;
        const maxInRun = runImgCnt >= 2 ? maxSubsPerSlide : Math.max(3, maxSubsPerSlide);
        for (let pos = r.start; pos < r.end; pos += maxInRun) {
          sliceRanges.push({ start: pos, end: Math.min(r.end, pos + maxInRun) });
        }
        if (runLen === 0) break;
      }
    } else {
      for (let s = 0; s < allMems.length; s += maxSubsPerSlide) {
        sliceRanges.push({ start: s, end: Math.min(allMems.length, s + maxSubsPerSlide) });
      }
    }

    for (const { start: s, end: sEnd } of sliceRanges) {
      const sliceMems = allMems.slice(s, sEnd);
      const slicePrompts = subPrompts.slice(s, sEnd);
      const sliceImgs = ownImagesList.slice(s, sEnd);
      const hasAnyImg = sharedImages.length > 0 || sliceImgs.some((arr) => arr.length > 0);
      const weight = sliceMems.length >= 2 ? 1.85 : hasAnyImg ? 1.55 : 0.85;
      const hasSliceSubCards = allMems.length >= 2 || Boolean(slicePrompts[0]);
      const refinedSlice = refineSlideUnitSubPrompts(
        sliceMems.map((prob, mIdx) => ({
          prob,
          baseSubPrompt: hasSliceSubCards ? slicePrompts[mIdx] || "" : "",
          ownImages: sliceImgs[mIdx] || [],
        })),
        hasSliceSubCards
      );

      units.push({
        kind: "PROB_GROUP",
        id: `pg-${pageNumber}-${item.qnum}-${s}-${sliceMems[0]?.question_id}`,
        qnum: item.qnum,
        corner: sliceMems[0]?.corner_name || sliceMems[0]?.sub_unit || "",
        sortOrder: item.sortOrder + s,
        subTopicRibbon,
        inquiryLead,
        commonStem: cleanCommonStem,
        commonQuestion2: refinedSlice.commonQuestion2,
        sharedImages: hasSliceSubCards ? sharedImages : [],
        members: refinedSlice.members,
        hasAnyImage: hasAnyImg,
        weight,
      });
    }
  }

  if (pendingGoal && pendingGoalNp && npVisibility.LEARNING_GOAL) {
    const goalOnlyUnit: Extract<LogicalUnit, { kind: "NON_PROB_BLOCK" }> = {
      kind: "NON_PROB_BLOCK",
      id: `np-${pendingGoalNp.non_problem_id}`,
      np: { ...pendingGoalNp, content: pendingGoal },
      sortOrder: pendingGoalNp.sort_order || 1,
      goalRibbon: null,
      goalBadgeQnum: String(pendingGoalNp.related_question_number || "").trim() || null,
      weight: 1.0,
    };
    if (probGroups.length === 0) {
      units.unshift(goalOnlyUnit);
    } else {
      units.push(goalOnlyUnit);
    }
    const gKey = `np:${pendingGoalNp.non_problem_id}`;
    if (!atomicByKey.has(gKey)) {
      atomicByKey.set(gKey, { kind: "NP", key: gKey, unit: goalOnlyUnit });
      if (probGroups.length === 0) orderedAtomicKeys.unshift(gKey);
      else orderedAtomicKeys.push(gKey);
    }
  }

  if (units.length === 0) return [];

  // 수동으로 저장된 구간 구성(customSlidePlan)이 있으면 현재 표시 중인 항목들과 정합성을 맞춰 우선 배치
  if (Array.isArray(customSlidePlan) && customSlidePlan.length > 0 && orderedAtomicKeys.length > 0) {
    const stagingKeyAlias = new Map<string, string>();
    for (const pr of pageProblems) {
      if (pr.staging_id && pr.question_id) {
        stagingKeyAlias.set(`prob:staging-${pr.staging_id}`, `prob:${pr.question_id}`);
      }
    }
    const activeSet = new Set(orderedAtomicKeys);
    const seen = new Set<string>();
    const reconciledGroups: string[][] = [];

    for (const rawGrp of customSlidePlan) {
      if (!Array.isArray(rawGrp)) continue;
      const kept = rawGrp
        .map((k) => {
          const s = String(k || "").trim();
          return stagingKeyAlias.get(s) || s;
        })
        .filter((k) => activeSet.has(k) && !seen.has(k));
      if (kept.length > 0) {
        kept.forEach((k) => seen.add(k));
        reconciledGroups.push(kept);
      }
    }

    // 비문항 토글 ON 또는 커트 복구 등으로 새로 노출된 항목은 읽기 순서 직전 항목이 속한 구간 바로 뒤에 안전 삽입
    orderedAtomicKeys.forEach((key, ordIdx) => {
      if (seen.has(key)) return;
      let prevSeenKey: string | null = null;
      for (let p = ordIdx - 1; p >= 0; p--) {
        if (seen.has(orderedAtomicKeys[p])) {
          prevSeenKey = orderedAtomicKeys[p];
          break;
        }
      }
      if (!prevSeenKey) {
        reconciledGroups.unshift([key]);
      } else {
        const gIdx = reconciledGroups.findIndex((g) => g.includes(prevSeenKey!));
        if (gIdx >= 0) reconciledGroups.splice(gIdx + 1, 0, [key]);
        else reconciledGroups.push([key]);
      }
      seen.add(key);
    });

    if (reconciledGroups.length > 0) {
      return reconciledGroups.map((slideKeys, sIdx) => {
        const slideUnits: LogicalUnit[] = [];
        for (let kIdx = 0; kIdx < slideKeys.length; kIdx++) {
          const atom = atomicByKey.get(slideKeys[kIdx]);
          if (!atom) continue;
          if (atom.kind === "NP") {
            slideUnits.push(atom.unit);
            continue;
          }
          // 같은 대문항의 소문항들이 한 구간 안에 연속 배치되면 공통 발문이 중복되지 않도록 하나의 PROB_GROUP 카드로 합침
          const run: Array<Extract<AtomicSlideItem, { kind: "PROB_MEMBER" }>> = [atom];
          while (kIdx + 1 < slideKeys.length) {
            const nextAtom = atomicByKey.get(slideKeys[kIdx + 1]);
            if (nextAtom && nextAtom.kind === "PROB_MEMBER" && nextAtom.probGroupIdx === atom.probGroupIdx) {
              run.push(nextAtom);
              kIdx++;
            } else {
              break;
            }
          }
          const hasAnyImg = atom.sharedImages.length > 0 || run.some((r) => r.ownImages.length > 0);
          const weight = run.length >= 2 ? 1.85 : hasAnyImg ? 1.55 : 0.85;
          const hasRunSubCards = run.length >= 2 || Boolean(run[0]?.subPrompt);
          const refinedRun = refineSlideUnitSubPrompts(
            run.map((r) => ({
              prob: r.prob,
              baseSubPrompt: r.subPrompt,
              ownImages: r.ownImages,
            })),
            hasRunSubCards
          );
          slideUnits.push({
            kind: "PROB_GROUP",
            id: `pg-custom-${pageNumber}-${sIdx}-${atom.qnum}-${run[0].prob.question_id}`,
            qnum: atom.qnum,
            corner: atom.corner,
            sortOrder: run[0].sortOrder,
            subTopicRibbon: atom.subTopicRibbon,
            inquiryLead: atom.inquiryLead,
            commonStem: atom.cleanCommonStem,
            commonQuestion2: refinedRun.commonQuestion2,
            sharedImages: atom.sharedImages,
            members: refinedRun.members,
            hasAnyImage: hasAnyImg,
            weight,
          });
        }
        return {
          slideIndex: sIdx + 1,
          totalInPage: reconciledGroups.length,
          bandLabel: bandName(sIdx, reconciledGroups.length),
          pageNumber,
          units: slideUnits,
          itemKeys: slideKeys,
        };
      });
    }
  }

  let grouped: Array<{ units: LogicalUnit[] }> = [];

  if (splitMode === "focus_1" || units.length === 1) {
    grouped = units.map((u) => ({ units: [u] }));
  } else if (splitMode === "band_2" || splitMode === "band_3") {
    // 강제 상·하 2분할 / 상·중·하 3분할에서도 좌·우 세로 2분할 없이 100% 풀폭 상하 적층만 수행하며,
    // 비문항(도전 힌트/개념 노트)끼리는 한 화면 아래에 숨어 스크롤되지 않도록 분리 우선!
    const targetSlides = Math.min(units.length, splitMode === "band_2" ? 2 : 3);
    const totalW = units.reduce((acc, u) => acc + u.weight, 0);
    const idealW = totalW / targetSlides;
    let cur: LogicalUnit[] = [];
    let curW = 0;
    units.forEach((u, idx) => {
      const remUnits = units.length - idx;
      const remSlides = targetSlides - grouped.length;
      const bothNonProb = cur.length > 0 && (cur[cur.length - 1].kind === "NON_PROB_BLOCK" || u.kind === "NON_PROB_BLOCK");
      if (
        cur.length > 0 &&
        remSlides > 1 &&
        (bothNonProb || cur.length >= 2 || curW + u.weight * 0.55 > idealW || remUnits < remSlides)
      ) {
        grouped.push({ units: cur });
        cur = [u];
        curW = u.weight;
      } else {
        cur.push(u);
        curW += u.weight;
      }
    });
    if (cur.length > 0) {
      grouped.push({ units: cur });
    }
  } else {
    // auto_band (기본 추천):
    // - 세로 2분할(좌·우 쪼개기) 0%! 모든 슬라이드는 100% 가로 풀폭 사용
    // - 비문항(개념 노트·도전 1·도전 2 힌트), 그림이 있는 문항, 다중 소문항은 각각 독립 가로 화면 1장에 단독 배치하여 스크롤 없이 한눈에 표시
    // - 그림이 전혀 없는 짧은 텍스트 단문항 2개가 연속될 때만 상·하 풀폭으로 2개까지 묶음
    let i = 0;
    while (i < units.length) {
      const u = units[i];
      const next = units[i + 1];
      const canPairTextOnly =
        u.kind === "PROB_GROUP" &&
        next?.kind === "PROB_GROUP" &&
        u.members.length === 1 &&
        next.members.length === 1 &&
        !u.hasAnyImage &&
        !next.hasAnyImage &&
        u.commonStem.length <= 135 &&
        next.commonStem.length <= 135;

      if (canPairTextOnly) {
        grouped.push({ units: [u, next] });
        i += 2;
      } else {
        grouped.push({ units: [u] });
        i += 1;
      }
    }
  }

  return grouped.map((g, idx) => ({
    slideIndex: idx + 1,
    totalInPage: grouped.length,
    bandLabel: bandName(idx, grouped.length),
    pageNumber,
    units: g.units,
    itemKeys: g.units.flatMap(unitToItemKeys),
  }));
}

function BoardPreviewInner() {
  const searchParams = useSearchParams();
  const initBookId = searchParams.get("book_id") || "";
  const initBookName = searchParams.get("book_name") || "";
  const initBatchId = searchParams.get("batch_id") || "";

  const [books, setBooks] = useState<any[]>([]);
  const [batches, setBatches] = useState<any[]>([]);
  const [selectedSourceKey, setSelectedSourceKey] = useState<string>("");
  const [sourceMeta, setSourceMeta] = useState<Record<string, any> | null>(null);
  const [problems, setProblems] = useState<PreviewProblem[]>([]);
  const [nonProblems, setNonProblems] = useState<PreviewNonProblem[]>([]);
  const [twinsByParent, setTwinsByParent] = useState<Record<string, any[]>>({});
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  // 뷰어 상태 (문제 이미지 기본 크기는 이전 1.15 대비 80%인 0.92)
  const [selectedPage, setSelectedPage] = useState<number>(0);
  const [slideCursor, setSlideCursor] = useState<number>(0);
  const [splitMode, setSplitMode] = useState<SplitMode>("auto_band");
  const [imgScale, setImgScale] = useState<number>(0.92);
  const [themeKey, setThemeKey] = useState<SeriesThemeKey>("PRO");
  const [conceptViewMode, setConceptViewMode] = useState<ConceptViewMode>("card_image");
  const [showAnswers, setShowAnswers] = useState<boolean>(false);
  const [npVisibility, setNpVisibility] = useState<NpVisibilityMap>(DEFAULT_NP_VISIBILITY);
  const [cutProblems, setCutProblems] = useState<PreviewProblem[]>([]);
  const [slidePlansByPage, setSlidePlansByPage] = useState<Record<string, string[][]>>({});
  const [imageScales, setImageScales] = useState<Record<string, number>>({});
  const [itemGaps, setItemGaps] = useState<Record<string, number>>({});
  const [gapDragPreview, setGapDragPreview] = useState<{ key: string; px: number } | null>(null);
  const [slidePlanSaving, setSlidePlanSaving] = useState<boolean>(false);
  const [qCutDrawerOpen, setQCutDrawerOpen] = useState<boolean>(false);
  const [hiddenDrawerOpen, setHiddenDrawerOpen] = useState<boolean>(false);
  const [actionBusy, setActionBusy] = useState<boolean>(false);
  const [pageJumpInput, setPageJumpInput] = useState<string>("");
  const [pagePickerOpen, setPagePickerOpen] = useState<"header" | "footer" | null>(null);

  // B2B 좌상단 추가 문제(쌍둥이/유사) 패널 & 즉시 AI 생성 오버레이
  const [qMenuOpen, setQMenuOpen] = useState(false);
  const [activeMenuProb, setActiveMenuProb] = useState<PreviewProblem | null>(null);
  const [projectedTwin, setProjectedTwin] = useState<Record<string, any> | null>(null);
  const [aiTwinBusy, setAiTwinBusy] = useState(false);
  const [aiTwinType, setAiTwinType] = useState<"TWIN" | "SIMILAR">("TWIN");
  const [aiTwinDiff, setAiTwinDiff] = useState<"하" | "중" | "상">("중");

  // 우측 간단 학생 실시간 채점 드로어
  const [studentDrawerOpen, setStudentDrawerOpen] = useState(false);
  const [grades, setGrades] = useState<Record<string, MarkState>>({});

  // 전자칠판 화면 내 즉시 문항·비문항 수정 모달 상태
  const [editingProb, setEditingProb] = useState<PreviewProblem | null>(null);
  const [probForm, setProbForm] = useState<{
    page_number: string;
    question_number: string;
    sub_num: string;
    inquiry_lead: string;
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
  }>({
    page_number: "",
    question_number: "",
    sub_num: "",
    inquiry_lead: "",
    question: "",
    question_2: "",
    answer: "",
    explanation: "",
    difficulty: "중",
    visual_desc: "",
    image_url: "",
    image_2_url: "",
    image_box: null,
    image_2_box: null,
  });
  const [editingLinkedGoalNps, setEditingLinkedGoalNps] = useState<PreviewNonProblem[]>([]);
  const [showInquiryLeadField, setShowInquiryLeadField] = useState<boolean>(false);
  const inquiryLeadTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [pdfRetargetSlot, setPdfRetargetSlot] = useState<"" | "img1" | "img2">("");
  const [editingNp, setEditingNp] = useState<PreviewNonProblem | null>(null);
  const [npPdfRetargetOpen, setNpPdfRetargetOpen] = useState<boolean>(false);
  const [npForm, setNpForm] = useState<{
    block_type: string;
    page_number: string;
    sort_order: string;
    title: string;
    content: string;
    card_image_url: string;
    image_box: Record<string, any> | null;
  }>({
    block_type: "CONCEPT_NOTE",
    page_number: "",
    sort_order: "",
    title: "",
    content: "",
    card_image_url: "",
    image_box: null,
  });
  const [mergingNpId, setMergingNpId] = useState<string>("");
  const [mergeTargetQid, setMergeTargetQid] = useState<string>("");
  const [mergeFormat, setMergeFormat] = useState<"example_line" | "plain_q2" | "image_2">("example_line");
  const [movingImgState, setMovingImgState] = useState<{
    sourceQid: string;
    sourceSlot: "img1" | "img2";
    targetPage: number;
    targetQid: string;
    targetSlot: "img1" | "shared_main" | "img2" | "auto";
    mode: "move" | "swap" | "copy";
    inModal?: boolean;
    fromSharedArea?: boolean;
  } | null>(null);
  const [lastImgTransferNotice, setLastImgTransferNotice] = useState<{
    message: string;
    targetPage: number;
  } | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [editUploadingSlot, setEditUploadingSlot] = useState<
    "" | "img1" | "img2" | "np" | "inline_q1" | "inline_q2"
  >("");
  const questionTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const question2TextareaRef = useRef<HTMLTextAreaElement | null>(null);

  // 슬라이드 위 판서 캔버스
  const [inkTool, setInkTool] = useState<InkTool>("pointer");
  const [inkColor, setInkColor] = useState<string>("#ef4444");
  const [strokesBySlide, setStrokesBySlide] = useState<Record<string, StrokePath[]>>({});
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef<StrokePath | null>(null);
  const mathJaxLoadedRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const saved = localStorage.getItem(NP_VISIBILITY_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === "object") {
          // 핵심 수업 카드인 개념 노트(CONCEPT_NOTE)와 도전 힌트(CHALLENGE_HINT)는 이전 세션 테스트로 꺼둔 값이 남아
          // 새 교재에서 개념 노트가 누락된 것처럼 보이는 현상을 막기 위해 진입 시 항상 기본 ON으로 복원
          setNpVisibility((prev) => ({
            ...prev,
            ...parsed,
            CONCEPT_NOTE: true,
            CHALLENGE_HINT: true,
          }));
        }
      }
    } catch {
      /* ignore */
    }
    void ensureAdminMathJaxLoaded();
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/board-preview?mode=list", { headers: await authHeaders() });
        const json = await res.json();
        if (cancelled || !res.ok || !json?.success) return;
        const bks = json.books || [];
        const bts = json.batches || [];
        setBooks(bks);
        setBatches(bts);

        if (initBatchId) {
          const matchedBatch = bts.find((x: any) => String(x?.batch_id) === initBatchId);
          if (
            matchedBatch?.status === "APPLIED" &&
            matchedBatch?.target_book_id &&
            bks.some((bk: any) => String(bk?.book_id) === String(matchedBatch.target_book_id))
          ) {
            setSelectedSourceKey(`book:${matchedBatch.target_book_id}`);
          } else {
            setSelectedSourceKey(`batch:${initBatchId}`);
          }
        } else if (initBookId) {
          setSelectedSourceKey(`book:${initBookId}`);
        } else if (initBookName) {
          setSelectedSourceKey(`name:${initBookName}`);
        } else if (bks.length > 0) {
          // 기본 소스는 DB 적재 교재(question_db + textbook_question)를 우선 선택하여 /taxonomy-editor 수정사항이 즉시 반영되도록 함
          const first = bks[0];
          setSelectedSourceKey(first.book_id ? `book:${first.book_id}` : `name:${first.title}`);
        } else if (bts.length > 0) {
          setSelectedSourceKey(`batch:${bts[0].batch_id}`);
        }
      } catch (e: any) {
        if (!cancelled) setErrorMsg(e?.message || "목록 로드 실패");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initBatchId, initBookId, initBookName]);

  const loadSourceData = useCallback(async (srcKey: string, preservePosition = false) => {
    if (!srcKey) return;
    setLoading(true);
    setErrorMsg("");
    setProjectedTwin(null);
    setQMenuOpen(false);
    setActiveMenuProb(null);
    try {
      let qs = "";
      if (srcKey.startsWith("batch:")) qs = `batch_id=${encodeURIComponent(srcKey.slice(6))}`;
      else if (srcKey.startsWith("book:")) qs = `book_id=${encodeURIComponent(srcKey.slice(5))}`;
      else if (srcKey.startsWith("name:")) qs = `book_name=${encodeURIComponent(srcKey.slice(5))}`;

      const res = await fetch(`/api/board-preview?${qs}`, { headers: await authHeaders() });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setErrorMsg(json?.error || `데이터 조회 실패 (${res.status})`);
        setProblems([]);
        setNonProblems([]);
        return;
      }

      const probs: PreviewProblem[] = json.problems || [];
      const cuts: PreviewProblem[] = json.cut_problems || [];
      const nps: PreviewNonProblem[] = json.non_problems || [];
      setSourceMeta(json.source_meta || null);
      setProblems(probs);
      setCutProblems(cuts);
      setNonProblems(nps);
      setTwinsByParent(json.twins_by_parent || {});
      setSlidePlansByPage(json.slide_plans && typeof json.slide_plans === "object" ? json.slide_plans : {});
      setImageScales(json.image_scales && typeof json.image_scales === "object" ? json.image_scales : {});
      setItemGaps(json.item_gaps && typeof json.item_gaps === "object" ? json.item_gaps : {});

      const titleHint = `${json.source_meta?.title || ""} ${json.source_meta?.canonical_key || ""}`.toUpperCase();
      if (titleHint.includes("MAX")) setThemeKey("MAX");
      else if (titleHint.includes("PRO")) setThemeKey("PRO");

      const visibleNps = nps.filter((n) => !n.is_hidden);
      const allPages = Array.from(
        new Set([...probs.map((p) => p.page_number), ...visibleNps.map((n) => n.page_number)].filter((n) => n > 0))
      ).sort((a, b) => a - b);
      if (!preservePosition) {
        setSelectedPage(allPages[0] || 1);
        setSlideCursor(0);
      } else {
        setSelectedPage((prev) => (allPages.includes(prev) ? prev : allPages[0] || 1));
      }
    } catch (e: any) {
      setErrorMsg(e?.message || "교재 데이터를 불러오지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedSourceKey) loadSourceData(selectedSourceKey);
  }, [selectedSourceKey, loadSourceData]);

  // 초안 교재 반영(PROCESSING) 진행 중에 열었을 경우 2.5초 간격으로 완료될 때까지 현재 쪽을 유지하며 자동 갱신
  useEffect(() => {
    if (!sourceMeta?.apply_in_progress || !selectedSourceKey || loading) return;
    const timer = window.setTimeout(() => {
      void loadSourceData(selectedSourceKey, true);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [sourceMeta?.apply_in_progress, selectedSourceKey, loading, loadSourceData]);

  const toggleNpCategory = useCallback((key: NpCategoryKey) => {
    setNpVisibility((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem(NP_VISIBILITY_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const visibleNonProblems = useMemo(
    () => nonProblems.filter((n) => isVisibleBoardNonProblem(n, npVisibility)),
    [nonProblems, npVisibility]
  );

  const npCategoryCounts = useMemo(() => {
    const map: Record<NpCategoryKey, number> = {
      CONCEPT_NOTE: 0,
      LEARNING_GOAL: 0,
      SUB_TOPIC: 0,
      CHALLENGE_HINT: 0,
      SOLVING_TIP: 0,
      CONCEPT_BUBBLE: 0,
      REFERENCE: 0,
    };
    const subTopics = new Set<string>();
    const proseGoals = new Set<string>();
    for (const np of nonProblems) {
      if (np.is_hidden) continue;
      const cat = classifyNonProblemCategory(np);
      if (cat === "LEARNING_GOAL") {
        const gTxt = String(np.content || "").trim();
        if (gTxt) proseGoals.add(`${np.page_number}:${gTxt}`);
      } else {
        map[cat] = (map[cat] || 0) + 1;
      }
    }
    for (const pr of problems) {
      const lg = String(pr.learning_goal || "").trim();
      const { subTopic } = extractLeadingSubTopicHeader(pr.question || "");
      for (const cand of [lg, subTopic]) {
        if (!cand) continue;
        if (isNumberedSubTopicText(cand)) subTopics.add(`${pr.page_number}:${cand}`);
        else proseGoals.add(`${pr.page_number}:${cand}`);
      }
    }
    map.SUB_TOPIC = subTopics.size;
    map.LEARNING_GOAL = proseGoals.size;
    return map;
  }, [nonProblems, problems]);

  const qProblems = useMemo(
    () => problems.filter((p) => String(p.question_number || "").trim().toUpperCase() === "Q"),
    [problems]
  );

  const individuallyHiddenNps = useMemo(
    () => nonProblems.filter((n) => Boolean(n.is_hidden)),
    [nonProblems]
  );

  const pages = useMemo(() => {
    return Array.from(
      new Set([...problems.map((p) => p.page_number), ...visibleNonProblems.map((n) => n.page_number)].filter((n) => n > 0))
    ).sort((a, b) => a - b);
  }, [problems, visibleNonProblems]);

  const pageItemCounts = useMemo(() => {
    const counts: Record<number, number> = {};
    for (const p of problems) {
      if (p.page_number > 0) counts[p.page_number] = (counts[p.page_number] || 0) + 1;
    }
    for (const n of visibleNonProblems) {
      if (n.page_number > 0) counts[n.page_number] = (counts[n.page_number] || 0) + 1;
    }
    return counts;
  }, [problems, visibleNonProblems]);

  const cutOnlyPages = useMemo(() => {
    const activeSet = new Set(pages);
    return Array.from(
      new Set(
        [...cutProblems.map((p) => p.page_number), ...individuallyHiddenNps.map((n) => n.page_number)].filter(
          (pg) => pg > 0 && !activeSet.has(pg)
        )
      )
    ).sort((a, b) => a - b);
  }, [pages, cutProblems, individuallyHiddenNps]);

  const prevAvailablePage = useMemo(() => {
    for (let i = pages.length - 1; i >= 0; i--) {
      if (pages[i] < selectedPage) return pages[i];
    }
    return null;
  }, [pages, selectedPage]);

  const nextAvailablePage = useMemo(() => {
    for (let i = 0; i < pages.length; i++) {
      if (pages[i] > selectedPage) return pages[i];
    }
    return null;
  }, [pages, selectedPage]);

  // 현재 쪽의 마지막 문항·비문항을 제외(커트)하거나 숨겨서 해당 쪽이 비게 되면 즉시 다음(또는 이전) 유효 쪽으로 자동 이동
  useEffect(() => {
    if (loading || pages.length === 0) return;
    if (selectedPage <= 0 || !pages.includes(selectedPage)) {
      const fallback = pages.find((pg) => pg > selectedPage) ?? pages[pages.length - 1];
      if (fallback && fallback !== selectedPage) {
        setSelectedPage(fallback);
        setSlideCursor(0);
      }
    }
  }, [pages, selectedPage, loading]);

  const jumpToPageNumber = useCallback(
    (rawVal: string | number) => {
      const num = typeof rawVal === "number" ? rawVal : parseInt(String(rawVal).replace(/[^\d]/g, ""), 10);
      if (!Number.isFinite(num) || num <= 0 || pages.length === 0) return;
      const target = pages.includes(num)
        ? num
        : pages.reduce((best, cur) => (Math.abs(cur - num) < Math.abs(best - num) ? cur : best), pages[0]);
      setSelectedPage(target);
      setSlideCursor(0);
      setPagePickerOpen(null);
      setPageJumpInput("");
    },
    [pages]
  );

  const pageProblems = useMemo(
    () => problems.filter((p) => p.page_number === selectedPage),
    [problems, selectedPage]
  );
  const pageNonProblems = useMemo(
    () => visibleNonProblems.filter((n) => n.page_number === selectedPage),
    [visibleNonProblems, selectedPage]
  );
  const pageToggleMutedCoreNps = useMemo(
    () =>
      nonProblems.filter((n) => {
        if (n.is_hidden || n.page_number !== selectedPage) return false;
        const cat = classifyNonProblemCategory(n);
        if (cat !== "CONCEPT_NOTE" && cat !== "CHALLENGE_HINT") return false;
        return !npVisibility[cat];
      }),
    [nonProblems, selectedPage, npVisibility]
  );

  const currentPageCustomPlan = useMemo(
    () => slidePlansByPage[String(selectedPage)] || null,
    [slidePlansByPage, selectedPage]
  );
  const hasCustomSlidePlan = Boolean(currentPageCustomPlan && currentPageCustomPlan.length > 0);

  const slides = useMemo(
    () =>
      buildLandscapeSlidesForPage(
        selectedPage,
        pageProblems,
        pageNonProblems,
        splitMode,
        npVisibility,
        currentPageCustomPlan
      ),
    [selectedPage, pageProblems, pageNonProblems, splitMode, npVisibility, currentPageCustomPlan]
  );

  const safeSlideIdx = Math.min(Math.max(0, slideCursor), Math.max(0, slides.length - 1));
  const currentSlide = slides[safeSlideIdx] || null;
  const currentSlideKey = `${selectedSourceKey}|p${selectedPage}|s${safeSlideIdx}|${splitMode}`;

  const persistPageSlidePlan = useCallback(
    async (pageNum: number, nextGroups: string[][] | null, nextCursor?: number) => {
      if (!pageNum || pageNum <= 0) return;
      const pageKey = String(pageNum);
      setSlidePlansByPage((prev) => {
        const copy = { ...prev };
        if (nextGroups && nextGroups.length > 0) copy[pageKey] = nextGroups;
        else delete copy[pageKey];
        return copy;
      });
      if (typeof nextCursor === "number") {
        setSlideCursor(Math.max(0, nextCursor));
      }
      setSlidePlanSaving(true);
      setErrorMsg("");
      try {
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "save_page_slide_plan",
            book_id: sourceMeta?.book_id || null,
            book_name: sourceMeta?.title || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: pageNum,
            slide_groups: nextGroups,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `구간 구성 저장 실패 (${res.status})`);
        }
      } catch (e: any) {
        setErrorMsg(e?.message || "구간 분할·병합 설정을 저장하지 못했습니다.");
      } finally {
        setSlidePlanSaving(false);
      }
    },
    [sourceMeta]
  );

  const splitSlideBeforeItemKey = useCallback(
    (slideIdx: number, splitBeforeKey: string) => {
      if (!splitBeforeKey || slideIdx < 0 || slideIdx >= slides.length) return;
      const baseGroups = slides.map((sl) => [...sl.itemKeys]);
      const target = baseGroups[slideIdx];
      const pos = target.indexOf(splitBeforeKey);
      if (pos <= 0) return;
      const left = target.slice(0, pos);
      const right = target.slice(pos);
      const nextGroups = [...baseGroups.slice(0, slideIdx), left, right, ...baseGroups.slice(slideIdx + 1)];
      void persistPageSlidePlan(selectedPage, nextGroups, slideIdx);
    },
    [slides, selectedPage, persistPageSlidePlan]
  );

  const mergeAdjacentSlides = useCallback(
    (leftSlideIdx: number) => {
      if (leftSlideIdx < 0 || leftSlideIdx + 1 >= slides.length) return;
      const baseGroups = slides.map((sl) => [...sl.itemKeys]);
      const merged = [...baseGroups[leftSlideIdx], ...baseGroups[leftSlideIdx + 1]];
      const nextGroups = [
        ...baseGroups.slice(0, leftSlideIdx),
        merged,
        ...baseGroups.slice(leftSlideIdx + 2),
      ];
      void persistPageSlidePlan(selectedPage, nextGroups, leftSlideIdx);
    },
    [slides, selectedPage, persistPageSlidePlan]
  );

  const resetCurrentPageSlidePlan = useCallback(() => {
    void persistPageSlidePlan(selectedPage, null, 0);
  }, [selectedPage, persistPageSlidePlan]);

  const commitImageScale = useCallback(
    async (imageKey: string, nextValue: number | null) => {
      if (!imageKey) return;
      setImageScales((prev) => {
        const copy = { ...prev };
        if (nextValue !== null && Number.isFinite(nextValue)) copy[imageKey] = nextValue;
        else delete copy[imageKey];
        return copy;
      });
      try {
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "save_image_scale",
            book_id: sourceMeta?.book_id || null,
            book_name: sourceMeta?.title || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: selectedPage,
            image_key: imageKey,
            scale_value: nextValue,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `이미지 배율 저장 실패 (${res.status})`);
        }
      } catch (e: any) {
        setErrorMsg(e?.message || "이미지 배율을 저장하지 못했습니다.");
      }
    },
    [sourceMeta, selectedPage]
  );

  const imageScaleCtxValue = useMemo<BoardImageScaleContextValue>(
    () => ({
      scales: imageScales,
      interactive: inkTool === "pointer",
      globalScale: imgScale,
      onCommitScale: commitImageScale,
    }),
    [imageScales, inkTool, imgScale, commitImageScale]
  );

  const commitItemGaps = useCallback(
    async (updates: Record<string, number | null>) => {
      const entries = Object.entries(updates).filter(([k]) => Boolean(String(k || "").trim()));
      if (entries.length === 0) return;
      setItemGaps((prev) => {
        const copy = { ...prev };
        for (const [k, v] of entries) {
          if (v !== null && Number.isFinite(v) && v !== 0) copy[k] = v === -1 ? -1 : Math.round(v);
          else delete copy[k];
        }
        return copy;
      });
      try {
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "save_item_gaps",
            book_id: sourceMeta?.book_id || null,
            book_name: sourceMeta?.title || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: selectedPage,
            gap_updates: updates,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `문제 간격 저장 실패 (${res.status})`);
        }
      } catch (e: any) {
        setErrorMsg(e?.message || "문제 상하 간격을 저장하지 못했습니다.");
      }
    },
    [sourceMeta, selectedPage]
  );

  const slideGapKey = `slide:${selectedPage}:${safeSlideIdx}`;
  const rawSlideGap = itemGaps[slideGapKey] ?? 0;
  const isEvenSlideSpacing = rawSlideGap === -1;
  const baseSlideGapPx = rawSlideGap > 0 ? rawSlideGap : 0;

  const resolveIndivGapPx = useCallback(
    (gapKey: string, stagingId?: number | null): number => {
      if (gapDragPreview && gapDragPreview.key === gapKey) {
        return gapDragPreview.px;
      }
      if (itemGaps[gapKey] !== undefined && itemGaps[gapKey] !== -1) {
        return itemGaps[gapKey];
      }
      if (stagingId) {
        const prefix = gapKey.startsWith("tail:") ? "tail" : "gap";
        const aliasKey = `${prefix}:prob:staging-${stagingId}`;
        if (itemGaps[aliasKey] !== undefined && itemGaps[aliasKey] !== -1) {
          return itemGaps[aliasKey];
        }
      }
      return 0;
    },
    [gapDragPreview, itemGaps]
  );

  const hasProblemUnitsOnSlide = useMemo(
    () => Boolean(currentSlide && currentSlide.units.some((u) => u.kind === "PROB_GROUP")),
    [currentSlide]
  );

  const hasStackedItemsOnSlide = useMemo(
    () =>
      Boolean(
        currentSlide &&
          (currentSlide.units.length >= 2 ||
            currentSlide.units.some((u) => u.kind === "PROB_GROUP" && u.members.length >= 2))
      ),
    [currentSlide]
  );

  const currentSlideBoundaryGapKeys = useMemo(() => {
    if (!currentSlide) return [] as string[];
    const keys: string[] = [];
    currentSlide.units.forEach((u, uIdx) => {
      const fk = unitToItemKeys(u)[0];
      if (uIdx > 0 && fk) keys.push(`gap:${fk}`);
      if (u.kind === "PROB_GROUP") {
        if (u.members.length >= 2) {
          u.members.forEach((m, sIdx) => {
            if (sIdx > 0) {
              keys.push(`gap:prob:${m.prob.question_id}`);
              if (m.prob.staging_id) keys.push(`gap:prob:staging-${m.prob.staging_id}`);
            }
          });
        }
        const lastMember = u.members[u.members.length - 1];
        if (lastMember?.prob) {
          keys.push(`tail:prob:${lastMember.prob.question_id}`);
          if (lastMember.prob.staging_id) keys.push(`tail:prob:staging-${lastMember.prob.staging_id}`);
        }
      }
    });
    return keys;
  }, [currentSlide]);

  const hasAnyCustomGapOnSlide = useMemo(
    () => rawSlideGap !== 0 || currentSlideBoundaryGapKeys.some((gk) => (itemGaps[gk] ?? 0) !== 0),
    [rawSlideGap, currentSlideBoundaryGapKeys, itemGaps]
  );

  const GAP_STEP = 20;
  const snapGapStep = (v: number) => Math.round(v / GAP_STEP) * GAP_STEP;

  const adjustSlideWideGap = useCallback(
    (deltaPx: number) => {
      const startBase = isEvenSlideSpacing ? 60 : snapGapStep(baseSlideGapPx);
      const next = Math.max(0, Math.min(360, snapGapStep(startBase + deltaPx)));
      void commitItemGaps({ [slideGapKey]: next === 0 ? null : next });
    },
    [isEvenSlideSpacing, baseSlideGapPx, commitItemGaps, slideGapKey]
  );

  const toggleEvenSlideSpacing = useCallback(() => {
    void commitItemGaps({ [slideGapKey]: isEvenSlideSpacing ? null : -1 });
  }, [commitItemGaps, slideGapKey, isEvenSlideSpacing]);

  const resetCurrentSlideGaps = useCallback(() => {
    const updates: Record<string, number | null> = { [slideGapKey]: null };
    for (const gk of currentSlideBoundaryGapKeys) {
      updates[gk] = null;
    }
    void commitItemGaps(updates);
  }, [commitItemGaps, slideGapKey, currentSlideBoundaryGapKeys]);

  const startBoundaryGapDrag = useCallback(
    (e: React.PointerEvent, gapKey: string, initialIndivPx: number, effBasePx?: number) => {
      if (inkTool !== "pointer") return;
      e.preventDefault();
      e.stopPropagation();
      const startY = e.clientY;
      const baseSnapped = snapGapStep(effBasePx ?? baseSlideGapPx);
      const initSnapped = snapGapStep(initialIndivPx);
      let latestPx = initSnapped;
      let moved = false;
      setGapDragPreview({ key: gapKey, px: initSnapped });

      const onMove = (ev: PointerEvent) => {
        const dy = ev.clientY - startY;
        if (Math.abs(dy) >= 4) moved = true;
        latestPx = Math.max(-baseSnapped, Math.min(640, snapGapStep(initSnapped + dy)));
        setGapDragPreview({ key: gapKey, px: latestPx });
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        setGapDragPreview(null);
        if (moved && latestPx !== initialIndivPx) {
          void commitItemGaps({ [gapKey]: latestPx === 0 ? null : latestPx });
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [inkTool, baseSlideGapPx, commitItemGaps]
  );

  const renderBottomSolvingSpaceControl = (
    lastItemKey: string,
    stagingId: number | null | undefined,
    includeBaseSlideGap: boolean,
    compact = false
  ) => {
    const gapKey = `tail:${lastItemKey}`;
    const effBasePx = includeBaseSlideGap ? baseSlideGapPx : 0;
    const indivPx = resolveIndivGapPx(gapKey, stagingId);
    const totalExtraPx = Math.max(0, snapGapStep(effBasePx + indivPx));
    const hideControlsForInk = inkTool !== "pointer";

    return (
      <div className="w-full select-none pt-2">
        {totalExtraPx > 0 && (
          <div style={{ height: totalExtraPx }} className="w-full shrink-0 transition-[height] duration-75" />
        )}
        <div
          className={`flex items-center gap-2.5 ${compact ? "-mb-1" : "-mb-1.5"} transition-opacity ${
            hideControlsForInk ? "opacity-0 pointer-events-none" : "opacity-100"
          }`}
        >
          <div className={`flex-1 border-t border-dashed ${isDark ? "border-slate-600/80" : "border-slate-300/90"}`} />
          <div
            className={`inline-flex items-center rounded-full border shadow-2xs overflow-hidden ${
              totalExtraPx > 0
                ? isDark
                  ? "bg-emerald-950/90 border-emerald-500/60 text-emerald-200"
                  : "bg-emerald-50 border-emerald-300 text-emerald-800"
                : isDark
                  ? "bg-slate-800 border-slate-600 text-slate-300"
                  : "bg-white border-slate-200 text-slate-600"
            }`}
          >
            <button
              type="button"
              disabled={totalExtraPx <= 0}
              onClick={() => {
                const nextIndiv = Math.max(-snapGapStep(effBasePx), snapGapStep(indivPx) - GAP_STEP);
                void commitItemGaps({ [gapKey]: nextIndiv === 0 ? null : nextIndiv });
              }}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-xs"} font-black hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-30 transition`}
              title="문제 최하단의 판서 풀이 여백을 줄입니다 (-20px)"
            >
              −
            </button>
            <span
              onPointerDown={(e) => startBoundaryGapDrag(e, gapKey, indivPx, effBasePx)}
              className={`px-2.5 ${compact ? "py-0.5 text-[11px]" : "py-1 text-[11.5px]"} font-extrabold cursor-ns-resize touch-none border-x ${
                isDark ? "border-slate-600/80 hover:bg-white/10" : "border-slate-200/90 hover:bg-emerald-100/60"
              }`}
              title="마우스·터치로 위아래 드래그하거나 +/- 버튼을 눌러 문제 하단 풀이 공간을 20단위로 확보합니다"
            >
              ⇕ {totalExtraPx > 0 ? `하단 여백 +${totalExtraPx}` : "하단 여백"}
            </span>
            <button
              type="button"
              onClick={() => {
                const nextIndiv = Math.min(640, snapGapStep(indivPx) + GAP_STEP);
                void commitItemGaps({ [gapKey]: nextIndiv === 0 ? null : nextIndiv });
              }}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-xs"} font-black hover:bg-black/5 dark:hover:bg-white/10 transition`}
              title="문제 최하단에 칠판 판서용 풀이 여백을 넓힙니다 (+20px)"
            >
              +
            </button>
            {indivPx !== 0 && (
              <button
                type="button"
                onClick={() => {
                  const updates: Record<string, number | null> = { [gapKey]: null };
                  if (stagingId) updates[`tail:prob:staging-${stagingId}`] = null;
                  void commitItemGaps(updates);
                }}
                className={`px-1.5 ${compact ? "py-0.5 text-[10.5px]" : "py-1 text-[11px]"} font-black border-l ${
                  isDark ? "border-slate-600/80 hover:bg-rose-500/30 text-amber-300" : "border-slate-200 hover:bg-rose-100 text-rose-600"
                }`}
                title="최하단 여백을 기본값으로 되돌립니다"
              >
                ↺
              </button>
            )}
          </div>
          <div className={`flex-1 border-t border-dashed ${isDark ? "border-slate-600/80" : "border-slate-300/90"}`} />
        </div>
      </div>
    );
  };

  const renderStackedDivider = (
    itemKey: string,
    stagingId: number | null | undefined,
    splitTitle: string,
    compact = false
  ) => {
    const gapKey = `gap:${itemKey}`;
    const indivPx = resolveIndivGapPx(gapKey, stagingId);
    const totalExtraPx = Math.max(0, snapGapStep(baseSlideGapPx + indivPx));
    const hideControlsForInk = inkTool !== "pointer";

    return (
      <div className="w-full select-none">
        {totalExtraPx > 0 && <div style={{ height: totalExtraPx }} className="w-full shrink-0 transition-[height] duration-75" />}
        <div
          className={`flex items-center gap-2.5 ${compact ? "-my-1.5" : "-my-2"} transition-opacity ${
            hideControlsForInk ? "opacity-0 pointer-events-none" : "opacity-100"
          }`}
        >
          <div className={`flex-1 border-t border-dashed ${isDark ? "border-slate-600" : "border-slate-300"}`} />

          <div
            className={`inline-flex items-center rounded-full border shadow-2xs overflow-hidden ${
              totalExtraPx > 0
                ? isDark
                  ? "bg-emerald-950/90 border-emerald-500/60 text-emerald-200"
                  : "bg-emerald-50 border-emerald-300 text-emerald-800"
                : isDark
                  ? "bg-slate-800 border-slate-600 text-slate-300"
                  : "bg-white border-slate-200 text-slate-600"
            }`}
          >
            <button
              type="button"
              disabled={totalExtraPx <= 0}
              onClick={() => {
                const nextIndiv = Math.max(-snapGapStep(baseSlideGapPx), snapGapStep(indivPx) - GAP_STEP);
                void commitItemGaps({ [gapKey]: nextIndiv === 0 ? null : nextIndiv });
              }}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-xs"} font-black hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-30 transition`}
              title="두 문제 사이의 상하 간격(판서 여백)을 좁힙니다 (-20px)"
            >
              −
            </button>
            <span
              onPointerDown={(e) => startBoundaryGapDrag(e, gapKey, indivPx)}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-[11.5px]"} font-extrabold cursor-ns-resize touch-none border-x ${
                isDark ? "border-slate-600/80 hover:bg-white/10" : "border-slate-200/90 hover:bg-emerald-100/60"
              }`}
              title="마우스·터치로 위아래 드래그하여 두 문제 사이의 판서 여백을 20단위로 조절합니다"
            >
              ⇕ {totalExtraPx > 0 ? `여백 +${totalExtraPx}` : "간격"}
            </span>
            <button
              type="button"
              onClick={() => {
                const nextIndiv = Math.min(480, snapGapStep(indivPx) + GAP_STEP);
                void commitItemGaps({ [gapKey]: nextIndiv === 0 ? null : nextIndiv });
              }}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-xs"} font-black hover:bg-black/5 dark:hover:bg-white/10 transition`}
              title="두 문제 사이의 상하 간격(판서 여백)을 넓힙니다 (+20px)"
            >
              +
            </button>
            {indivPx !== 0 && (
              <button
                type="button"
                onClick={() => {
                  const updates: Record<string, number | null> = { [gapKey]: null };
                  if (stagingId) updates[`gap:prob:staging-${stagingId}`] = null;
                  void commitItemGaps(updates);
                }}
                className={`px-1.5 ${compact ? "py-0.5 text-[10.5px]" : "py-1 text-[11px]"} font-black border-l ${
                  isDark ? "border-slate-600/80 hover:bg-rose-500/30 text-amber-300" : "border-slate-200 hover:bg-rose-100 text-rose-600"
                }`}
                title="이 경계의 개별 간격 조정을 기본값으로 되돌립니다"
              >
                ↺
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={slidePlanSaving}
            onClick={() => splitSlideBeforeItemKey(safeSlideIdx, itemKey)}
            className={`px-3 ${compact ? "py-0.5 text-[11.5px]" : "py-1 text-xs"} rounded-full font-extrabold border shadow-2xs transition disabled:opacity-50 ${
              isDark
                ? "bg-slate-800 hover:bg-amber-500 text-amber-300 hover:text-slate-950 border-slate-600"
                : "bg-white hover:bg-amber-50 text-indigo-700 hover:text-amber-900 border-indigo-200 hover:border-amber-400"
            }`}
            title={splitTitle}
          >
            ✂️ 여기서 다음 구간으로 나누기
          </button>
          <div className={`flex-1 border-t border-dashed ${isDark ? "border-slate-600" : "border-slate-300"}`} />
        </div>
      </div>
    );
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      const stage = document.getElementById("board-preview-stage");
      if (stage) {
        void typesetAdminMathInElement(stage);
      }
    }, 30);
    return () => clearTimeout(timer);
  }, [currentSlide, showAnswers, conceptViewMode, projectedTwin, themeKey]);

  useEffect(() => {
    if (!editingProb) return;
    const timer = setTimeout(() => {
      const box = document.getElementById("board-edit-live-preview");
      if (box) {
        void typesetAdminMathInElement(box);
      }
    }, 80);
    return () => clearTimeout(timer);
  }, [editingProb, probForm.question, probForm.question_2]);

  const hasPrevSlideOrPage = safeSlideIdx > 0 || prevAvailablePage !== null;
  const hasNextSlideOrPage = safeSlideIdx + 1 < slides.length || nextAvailablePage !== null;

  const goPrevSlideOrPage = useCallback(() => {
    if (safeSlideIdx > 0) {
      setSlideCursor(safeSlideIdx - 1);
    } else if (prevAvailablePage !== null) {
      setSelectedPage(prevAvailablePage);
      setSlideCursor(999);
    }
  }, [safeSlideIdx, prevAvailablePage]);

  const goNextSlideOrPage = useCallback(() => {
    if (safeSlideIdx + 1 < slides.length) {
      setSlideCursor(safeSlideIdx + 1);
    } else if (nextAvailablePage !== null) {
      setSelectedPage(nextAvailablePage);
      setSlideCursor(0);
    }
  }, [safeSlideIdx, slides.length, nextAvailablePage]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (["INPUT", "SELECT", "TEXTAREA"].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        goNextSlideOrPage();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        goPrevSlideOrPage();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goNextSlideOrPage, goPrevSlideOrPage]);

  const redrawCanvas = useCallback(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext("2d");
    if (!ctx) return;
    const rect = cvs.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (cvs.width !== Math.round(rect.width * dpr) || cvs.height !== Math.round(rect.height * dpr)) {
      cvs.width = Math.round(rect.width * dpr);
      cvs.height = Math.round(rect.height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const list = [...(strokesBySlide[currentSlideKey] || []), ...(drawingRef.current ? [drawingRef.current] : [])];
    for (const st of list) {
      if (st.points.length < 2) continue;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.width;
      ctx.globalAlpha = st.tool === "highlighter" ? 0.32 : 1.0;
      ctx.beginPath();
      ctx.moveTo(st.points[0].x * rect.width, st.points[0].y * rect.height);
      for (let i = 1; i < st.points.length; i++) {
        ctx.lineTo(st.points[i].x * rect.width, st.points[i].y * rect.height);
      }
      ctx.stroke();
      ctx.restore();
    }
  }, [strokesBySlide, currentSlideKey]);

  useEffect(() => {
    redrawCanvas();
    window.addEventListener("resize", redrawCanvas);
    return () => window.removeEventListener("resize", redrawCanvas);
  }, [redrawCanvas]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (inkTool === "pointer") return;
    const cvs = canvasRef.current;
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ny = (e.clientY - rect.top) / Math.max(1, rect.height);

    if (inkTool === "eraser") {
      setStrokesBySlide((prev) => {
        const cur = prev[currentSlideKey] || [];
        const kept = cur.filter(
          (st) => !st.points.some((pt) => Math.hypot(pt.x - nx, pt.y - ny) < 0.035)
        );
        return { ...prev, [currentSlideKey]: kept };
      });
      return;
    }

    cvs.setPointerCapture(e.pointerId);
    drawingRef.current = {
      tool: inkTool,
      color: inkTool === "highlighter" ? "#facc15" : inkColor,
      width: inkTool === "highlighter" ? 20 : 3.2,
      points: [{ x: nx, y: ny }],
    };
    redrawCanvas();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const cvs = canvasRef.current;
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    drawingRef.current.points.push({
      x: (e.clientX - rect.left) / Math.max(1, rect.width),
      y: (e.clientY - rect.top) / Math.max(1, rect.height),
    });
    redrawCanvas();
  };

  const handlePointerUp = () => {
    if (!drawingRef.current) return;
    const finished = drawingRef.current;
    drawingRef.current = null;
    if (finished.points.length >= 2) {
      setStrokesBySlide((prev) => ({
        ...prev,
        [currentSlideKey]: [...(prev[currentSlideKey] || []), finished],
      }));
    }
  };

  const handleInstantAiGenerate = async (baseProb: PreviewProblem) => {
    setAiTwinBusy(true);
    try {
      const res = await fetch("/api/gemini-twin", {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({
          sourceScreen: "/board-preview",
          questionId: baseProb.question_id,
          originalQuestion: baseProb.question,
          originalQuestion2: baseProb.question_2 || "",
          visualDesc: baseProb.visual_desc || "",
          originalAnswer: baseProb.answer || "",
          originalExplanation: baseProb.explanation || baseProb.solution || "",
          step1Concept: baseProb.step_1_concept || "",
          step2Approach: baseProb.step_2_approach || "",
          step3Process: baseProb.step_3_process || "",
          step4Conclusion: baseProb.step_4_conclusion || "",
          taxonomyName: baseProb.taxonomy_name || baseProb.sub_unit || baseProb.major_unit || "초등 수학",
          imageUrl: baseProb.image_url ? getCleanUrl(baseProb.image_url) : "",
          image2Url: baseProb.image_2_url ? getCleanUrl(baseProb.image_2_url) : "",
          imageStyleMode: "auto",
          problemType: baseProb.problem_type || "SUBJECTIVE",
          twinCount: aiTwinType === "TWIN" ? 1 : 0,
          similarCount: aiTwinType === "SIMILAR" ? 1 : 0,
          targetDifficulty: aiTwinDiff,
        }),
      });
      const json = await res.json();
      const list: any[] = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.twins)
        ? json.twins
        : Array.isArray(json?.questions)
        ? json.questions
        : [];
      const generated =
        aiTwinType === "SIMILAR"
          ? list.find((it) => it?.question_type === "유사") || list[1] || list[0]
          : list.find((it) => it?.question_type !== "유사") || list[0];
      if (!res.ok || !generated) {
        alert(json?.error || "AI 문항 생성에 실패했습니다.");
        return;
      }
      const combinedExp =
        generated.explanation ||
        [
          generated.step_1_concept,
          generated.step_2_approach,
          generated.step_3_process,
          generated.step_4_conclusion,
        ]
          .filter(Boolean)
          .join("\n");
      const rawSvg = generated.svg_code || generated.svg || "";
      setProjectedTwin({
        ...generated,
        svg: rawSvg ? normalizeLogicaSvgTypographyAndStyle(String(rawSvg)) : "",
        explanation: combinedExp,
        derivation_type: aiTwinType === "TWIN" ? "쌍둥이(AI 즉시생성)" : "유사(AI 즉시생성)",
        difficulty: generated.difficulty || aiTwinDiff,
        source_label: `${sourceMeta?.title || ""} p.${baseProb.final_printed_page} #${baseProb.question_number}${baseProb.sub_num ? `(${baseProb.sub_num})` : ""} 기반`,
      });
      setQMenuOpen(false);
    } catch (e: any) {
      alert(e?.message || "AI 생성 호출 중 오류");
    } finally {
      setAiTwinBusy(false);
    }
  };

  const markAllStudentsO = () => {
    const next = { ...grades };
    for (const stu of DEMO_STUDENTS) {
      for (const pr of pageProblems) {
        next[`${selectedPage}|${stu}|${pr.question_id}`] = "O";
      }
    }
    setGrades(next);
  };

  const cycleGradeCell = (stu: string, qid: string) => {
    const k = `${selectedPage}|${stu}|${qid}`;
    const cur = grades[k] || "";
    const idx = MARK_CYCLE.indexOf(cur);
    const nextVal = MARK_CYCLE[(idx + 1) % MARK_CYCLE.length];
    setGrades((prev) => ({ ...prev, [k]: nextVal }));
  };

  const openProblemEditor = (prob: PreviewProblem) => {
    setEditingNp(null);
    const { subTopic, restText } = extractLeadingSubTopicHeader(prob.question || "");
    const targetQNum = String(prob.question_number || "").trim();
    const pgProbsSorted = problems
      .filter((p) => p.page_number === prob.page_number)
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
    const firstQNumOnPage = String(pgProbsSorted[0]?.question_number || "").trim();

    const linkedGoalNps = nonProblems
      .filter((np) => {
        if (np.is_hidden || np.page_number !== prob.page_number) return false;
        if (String(np.block_type || "").toUpperCase() !== "LEARNING_GOAL") return false;
        const rel = String(np.related_question_number || "").trim();
        if (rel) return rel === targetQNum;
        return targetQNum !== "" && targetQNum === firstQNumOnPage;
      })
      .sort((a, b) => a.sort_order - b.sort_order);

    const effectiveProbLg = subTopic && !prob.learning_goal ? subTopic : prob.learning_goal;
    const proseLgFromProb =
      effectiveProbLg && !isNumberedSubTopicText(effectiveProbLg) ? String(effectiveProbLg).trim() : "";
    const initialInquiryLead =
      linkedGoalNps.length > 0
        ? linkedGoalNps.map((n) => String(n.content || "").trim()).filter(Boolean).join("\n")
        : proseLgFromProb;

    setEditingLinkedGoalNps(linkedGoalNps);
    setShowInquiryLeadField(Boolean(initialInquiryLead) || linkedGoalNps.length > 0);
    setEditingProb(
      subTopic && !prob.learning_goal
        ? { ...prob, learning_goal: subTopic }
        : prob
    );
    setProbForm({
      page_number: String(prob.page_number || 1),
      question_number: String(prob.question_number || "1"),
      sub_num: prob.sub_num && Number(prob.sub_num) > 0 ? String(prob.sub_num) : "",
      inquiry_lead: initialInquiryLead,
      question: restText || prob.question || "",
      question_2: prob.question_2 || "",
      answer: prob.answer || "",
      explanation: prob.explanation || prob.solution || "",
      difficulty: prob.difficulty || "중",
      visual_desc: prob.visual_desc || "",
      image_url: prob.image_url || "",
      image_2_url: prob.image_2_url || "",
      image_box: prob.image_box || null,
      image_2_box: prob.image_2_box || null,
    });
    setPdfRetargetSlot("");
    setMovingImgState(null);
  };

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

  const openNonProblemEditor = (np: PreviewNonProblem) => {
    setEditingProb(null);
    setEditingNp(np);
    setNpPdfRetargetOpen(false);
    setNpForm({
      block_type: String(np.block_type || "CONCEPT_NOTE").toUpperCase(),
      page_number: String(np.page_number || selectedPage || 1),
      sort_order: String(np.sort_order ?? 1),
      title: np.title || "",
      content: np.content || "",
      card_image_url: np.card_image_url || np.image_url || "",
      image_box: np.image_box || null,
    });
  };

  const savedColorSelRef = useRef<{
    field: "question" | "question_2" | "inquiry_lead";
    start: number;
    end: number;
    shiftKey?: boolean;
  } | null>(null);

  const captureColorSelection = (
    field: "question" | "question_2" | "inquiry_lead",
    shiftKey = false
  ) => {
    const el =
      field === "inquiry_lead"
        ? inquiryLeadTextareaRef.current
        : field === "question"
          ? questionTextareaRef.current
          : question2TextareaRef.current;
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
    field: "question" | "question_2" | "inquiry_lead" = "question",
    applyAllMatches = false,
    explicitRange?: { start: number; end: number } | null
  ) => {
    const el =
      field === "inquiry_lead"
        ? inquiryLeadTextareaRef.current
        : field === "question"
          ? questionTextareaRef.current
          : question2TextareaRef.current;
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
    field: "question" | "question_2" | "inquiry_lead" = "question",
    applyAllMatches = false
  ) => {
    const el =
      field === "inquiry_lead"
        ? inquiryLeadTextareaRef.current
        : field === "question"
          ? questionTextareaRef.current
          : question2TextareaRef.current;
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
    field: "question" | "question_2",
    targetToken: "□" | "▢" | "[큰빈칸:2]" | "▫" | "■",
    convertAllSmallToSymbol = false
  ) => {
    const el = field === "question" ? questionTextareaRef.current : question2TextareaRef.current;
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

  /** 발문 안내용('□ 안에', '□표')을 제외한 답안 기입용 작은 □ / \square 를 필기용 둥근 큰 빈칸(▢)으로 한 번에 변환합니다. */
  const convertAnswerSmallBlanksToBig = (field: "question" | "question_2") => {
    setProbForm((prev) => ({
      ...prev,
      [field]: replaceConvertibleSmallBlanksWithBig(prev[field]),
    }));
  };

  /** 커서 위치에 $\dfrac{분자}{분모}$ 수식을 삽입하거나, 텍스트 내 \frac·선택한 'a/b'를 \dfrac으로 변환합니다. */
  const insertOrConvertDfracInField = (field: "question" | "question_2") => {
    const el = field === "question" ? questionTextareaRef.current : question2TextareaRef.current;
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

  const clearColorHighlightInSelection = (field: "question" | "question_2" = "question") => {
    const el = field === "question" ? questionTextareaRef.current : question2TextareaRef.current;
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
    field: "inquiry_lead" | "question" | "question_2",
    token: string
  ) => {
    const el =
      field === "inquiry_lead"
        ? inquiryLeadTextareaRef.current
        : field === "question"
          ? questionTextareaRef.current
          : question2TextareaRef.current;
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
    field: "question" | "question_2",
    savedRange?: { start: number; end: number; hasSelection: boolean }
  ) => {
    const slotKey = field === "question" ? "inline_q1" : "inline_q2";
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

  const pasteClipboardAsInlineMiniImage = async (field: "question" | "question_2") => {
    const el = field === "question" ? questionTextareaRef.current : question2TextareaRef.current;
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

  const uploadBoardImageBlob = async (fileOrBlob: Blob, slot: "img1" | "img2" | "np") => {
    setEditUploadingSlot(slot);
    try {
      const base64DataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ""));
        reader.onerror = reject;
        reader.readAsDataURL(fileOrBlob);
      });
      const ext = fileOrBlob.type.includes("jpeg") ? "jpg" : "png";
      const fileName = `board_edit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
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
        throw new Error(json?.error || "이미지 업로드 실패");
      }
      if (slot === "img1") {
        setProbForm((prev) => {
          const wasShared =
            editingProb && prev.image_url
              ? isSlotSharedStemOnPage(
                  {
                    ...editingProb,
                    image_url: prev.image_url || null,
                    image_2_url: prev.image_2_url || null,
                    image_box: prev.image_box,
                    image_2_box: prev.image_2_box,
                  },
                  "img1",
                  problems
                )
              : false;
          const nextBox = prev.image_box
            ? { ...prev.image_box, is_shared_stem: wasShared }
            : { is_shared_stem: wasShared };
          return { ...prev, image_url: json.publicUrl, image_box: nextBox };
        });
      } else if (slot === "img2") {
        setProbForm((prev) => {
          const wasShared =
            editingProb && prev.image_2_url
              ? isSlotSharedStemOnPage(
                  {
                    ...editingProb,
                    image_url: prev.image_url || null,
                    image_2_url: prev.image_2_url || null,
                    image_box: prev.image_box,
                    image_2_box: prev.image_2_box,
                  },
                  "img2",
                  problems
                )
              : false;
          const nextBox = prev.image_2_box
            ? { ...prev.image_2_box, is_shared_stem: wasShared }
            : { is_shared_stem: wasShared };
          return { ...prev, image_2_url: json.publicUrl, image_2_box: nextBox };
        });
      } else {
        setNpForm((prev) => ({ ...prev, card_image_url: json.publicUrl }));
      }
    } catch (e: any) {
      alert(e?.message || "이미지 업로드 중 오류가 발생했습니다.");
    } finally {
      setEditUploadingSlot("");
    }
  };

  const handleModalPaste = (e: React.ClipboardEvent<HTMLDivElement>, defaultSlot: "img1" | "np") => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith("image/")) {
        const blob = items[i].getAsFile();
        if (blob) {
          e.preventDefault();
          const targetSlot =
            defaultSlot === "img1" && probForm.image_url && !probForm.image_2_url ? "img2" : defaultSlot;
          void uploadBoardImageBlob(blob, targetSlot);
          return;
        }
      }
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

  const saveProblemEdit = async () => {
    if (!editingProb) return;
    const rawPageTrim = String(probForm.page_number || "").trim();
    const targetPageNum = parseInt(rawPageTrim, 10);
    if (!Number.isFinite(targetPageNum) || targetPageNum < 1 || targetPageNum > 9999) {
      alert("유효한 페이지(쪽) 번호(1~9999)를 입력해 주세요.");
      return;
    }
    const targetQNum = String(probForm.question_number || "").trim();
    if (!targetQNum) {
      alert("메인 문항 번호를 입력해 주세요. (예: 1, 2, 확인1, 도전1)");
      return;
    }
    const rawSubTrim = String(probForm.sub_num || "").trim();
    const targetSubNum = rawSubTrim === "" ? 0 : parseInt(rawSubTrim, 10);
    if (!Number.isFinite(targetSubNum) || targetSubNum < 0 || targetSubNum > 99) {
      alert("서브 번호는 0~99 사이의 숫자로 입력해 주세요. (단일 문항은 비우거나 0)");
      return;
    }

    setEditSaving(true);
    try {
      const nextLeadTrim = probForm.inquiry_lead.trim();
      const origHasSubTopicLg = Boolean(
        editingProb.learning_goal && isNumberedSubTopicText(editingProb.learning_goal)
      );
      const shouldSaveLeadOnProb =
        editingLinkedGoalNps.length === 0 &&
        !origHasSubTopicLg &&
        (Boolean(nextLeadTrim) || Boolean(editingProb.learning_goal));

      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: editingProb.question_id,
          staging_id: editingProb.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: editingProb.page_number,
          question_number: editingProb.question_number,
          sub_num: editingProb.sub_num || 0,
          next_page_number: targetPageNum,
          next_question_number: targetQNum,
          next_sub_num: targetSubNum,
          question: probForm.question,
          question_2: probForm.question_2 || null,
          answer: probForm.answer || null,
          explanation: probForm.explanation || null,
          difficulty: probForm.difficulty || "중",
          visual_desc: probForm.visual_desc || null,
          ...(shouldSaveLeadOnProb ? { learning_goal: nextLeadTrim || null } : {}),
          image_url: probForm.image_url.trim() || null,
          image_2_url: probForm.image_2_url.trim() || null,
          image_box: probForm.image_url.trim() ? probForm.image_box : null,
          image_2_box: probForm.image_2_url.trim() ? probForm.image_2_box : null,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "문항 저장 실패");
      }

      // 연결된 LEARNING_GOAL(파란 공통 대표발문) 비문항 행이 있는 경우 내용 수정 또는 비움(숨김) 즉시 반영
      if (editingLinkedGoalNps.length > 0) {
        const prevJoinedLead = editingLinkedGoalNps
          .map((n) => String(n.content || "").trim())
          .filter(Boolean)
          .join("\n");
        if (nextLeadTrim !== prevJoinedLead) {
          if (!nextLeadTrim) {
            const hideIds = editingLinkedGoalNps.map((n) => n.non_problem_id);
            const npRes = await fetch("/api/board-preview", {
              method: "PATCH",
              headers: await authHeaders(),
              body: JSON.stringify({
                action: "update_non_problem",
                non_problem_ids: hideIds,
                batch_id: sourceMeta?.batch_id || null,
                is_hidden: true,
              }),
            });
            const npJson = await npRes.json();
            if (npRes.ok && npJson?.success) {
              const hideSet = new Set(hideIds);
              setNonProblems((prev) => prev.map((n) => (hideSet.has(n.non_problem_id) ? { ...n, is_hidden: true } : n)));
            }
          } else {
            const primaryNp = editingLinkedGoalNps[0];
            const extraIds = editingLinkedGoalNps.slice(1).map((n) => n.non_problem_id);
            const npRes = await fetch("/api/board-preview", {
              method: "PATCH",
              headers: await authHeaders(),
              body: JSON.stringify({
                action: "update_non_problem",
                non_problem_id: primaryNp.non_problem_id,
                batch_id: sourceMeta?.batch_id || null,
                content: nextLeadTrim,
                is_hidden: false,
              }),
            });
            const npJson = await npRes.json();
            if (npRes.ok && npJson?.success) {
              if (extraIds.length > 0) {
                await fetch("/api/board-preview", {
                  method: "PATCH",
                  headers: await authHeaders(),
                  body: JSON.stringify({
                    action: "update_non_problem",
                    non_problem_ids: extraIds,
                    batch_id: sourceMeta?.batch_id || null,
                    is_hidden: true,
                  }),
                });
              }
              const extraSet = new Set(extraIds);
              setNonProblems((prev) =>
                prev.map((n) => {
                  if (n.non_problem_id === primaryNp.non_problem_id) {
                    return { ...n, content: nextLeadTrim, is_hidden: false };
                  }
                  if (extraSet.has(n.non_problem_id)) {
                    return { ...n, is_hidden: true };
                  }
                  return n;
                })
              );
            }
          }
        }
      }

      const nextQid = String(json.question_id || editingProb.question_id);
      const appliedPageNum = Number(json.page_number) || targetPageNum;
      const appliedQNum = String(json.question_number || targetQNum).trim();
      const appliedSubNum =
        json.sub_num !== undefined && json.sub_num !== null ? Number(json.sub_num) || 0 : targetSubNum;
      const appliedSortOrder = Number(json.sort_order) || editingProb.sort_order;
      const shiftedMap: Record<string, number> =
        json.shifted_sort_orders && typeof json.shifted_sort_orders === "object"
          ? json.shifted_sort_orders
          : {};

      // 다중 소문항((1), (2), ...)에서 공통 발문(소문항 번호 앞부분) 텍스트·도형 태그 또는 공유 대표 이미지(is_shared_stem)를 수정/전환한 경우 형제 소문항도 함께 동기화
      const siblingUpdates = new Map<
        string,
        {
          nextQid?: string;
          question?: string;
          question_2?: string | null;
          learning_goal?: string | null;
          image_url?: string | null;
          image_box?: Record<string, any> | null;
          image_2_url?: string | null;
          image_2_box?: Record<string, any> | null;
          is_shared_stem?: boolean;
          is_shared_stem_2?: boolean;
        }
      >();
      const oldSubNum = Number(editingProb.sub_num) || 0;
      const nextImg1Trim = probForm.image_url.trim() || null;
      const nextImg2Trim = probForm.image_2_url.trim() || null;
      const wantDetachShared1 = Boolean(probForm.image_box?.user_detached_shared);
      const wantPromoteShared1 = Boolean(
        nextImg1Trim && probForm.image_box?.user_promoted_shared && !wantDetachShared1
      );
      const wasShared1OnPage = isSlotSharedStemOnPage(editingProb, "img1", problems);
      const sharedImg1Changed =
        !wantDetachShared1 &&
        (wantPromoteShared1 || (wasShared1OnPage && nextImg1Trim !== (editingProb.image_url || null)));

      const wantDetachShared2 = Boolean(probForm.image_2_box?.user_detached_shared);
      const wantPromoteShared2 = Boolean(
        nextImg2Trim && probForm.image_2_box?.user_promoted_shared && !wantDetachShared2
      );
      const wasShared2OnPage = isSlotSharedStemOnPage(editingProb, "img2", problems);
      const sharedImg2Changed =
        !wantDetachShared2 &&
        (wantPromoteShared2 || (wasShared2OnPage && nextImg2Trim !== (editingProb.image_2_url || null)));

      const probLeadChanged =
        shouldSaveLeadOnProb && (nextLeadTrim || null) !== (editingProb.learning_goal || null);
      if (appliedSubNum > 0 || wantPromoteShared1 || wantPromoteShared2) {
        const oldMarkerNum = oldSubNum > 0 ? oldSubNum : appliedSubNum;
        const oldMarkerRe = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${oldMarkerNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${oldMarkerNum}\\s*\\])`);
        const newMarkerRe = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${appliedSubNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${appliedSubNum}\\s*\\])`);
        const oldOrig = extractLeadingSubTopicHeader(editingProb.question || "").restText || editingProb.question || "";
        const oldM = appliedSubNum > 0 ? oldMarkerRe.exec(oldOrig) : null;
        const newM = appliedSubNum > 0 ? newMarkerRe.exec(probForm.question) : null;
        const oldCut = oldM ? oldM.index + (oldM[0].length - oldM[1].length) : -1;
        const newCut = newM ? newM.index + (newM[0].length - newM[1].length) : -1;
        const oldPrefix = oldCut >= 0 ? oldOrig.slice(0, oldCut).trim() : "";
        const newPrefix = newCut >= 0 ? probForm.question.slice(0, newCut).trim() : "";
        const prefixChanged = oldPrefix.length >= 4 && newPrefix.length >= 4 && oldPrefix !== newPrefix;

        const oldOrigQ2 = String(editingProb.question_2 || "").trim();
        const nextFormQ2 = String(probForm.question_2 || "").trim();
        const curSubSub = Number(editingProb.sub_sub_num) || 0;
        const q2SelfMarkerRe =
          curSubSub >= 1 && curSubSub <= 20
            ? new RegExp(`(?:^|\\n|\\s)(${CIRCLED_NUMS[curSubSub - 1]})`)
            : oldMarkerRe;
        const q2NewMarkerRe =
          curSubSub >= 1 && curSubSub <= 20
            ? new RegExp(`(?:^|\\n|\\s)(${CIRCLED_NUMS[curSubSub - 1]})`)
            : newMarkerRe;
        const oldQ2M = appliedSubNum > 0 ? q2SelfMarkerRe.exec(oldOrigQ2) : null;
        const newQ2M = appliedSubNum > 0 ? q2NewMarkerRe.exec(nextFormQ2) : null;
        const oldQ2Cut = oldQ2M ? oldQ2M.index + (oldQ2M[0].length - oldQ2M[1].length) : -1;
        const newQ2Cut = newQ2M ? newQ2M.index + (newQ2M[0].length - newQ2M[1].length) : -1;
        const oldQ2Prefix = oldQ2Cut >= 0 ? oldOrigQ2.slice(0, oldQ2Cut).trim() : "";
        const newQ2Prefix = newQ2Cut >= 0 ? nextFormQ2.slice(0, newQ2Cut).trim() : "";
        const q2PrefixChanged =
          appliedSubNum > 0 &&
          isHoistableCommonQuestion2Prefix(oldQ2Prefix) &&
          newQ2Cut >= 0 &&
          (newQ2Prefix.length === 0 || isHoistableCommonQuestion2Prefix(newQ2Prefix)) &&
          oldQ2Prefix !== newQ2Prefix;

        if (prefixChanged || q2PrefixChanged || sharedImg1Changed || sharedImg2Changed || probLeadChanged) {
          const siblings = problems.filter(
            (p) =>
              p.question_id !== editingProb.question_id &&
              p.page_number === appliedPageNum &&
              p.question_number === appliedQNum &&
              (Number(p.sub_num) > 0 || wantPromoteShared1 || wantPromoteShared2)
          );
          for (const sib of siblings) {
            let nextSibQ = sib.question;
            let nextSibQ2 = sib.question_2 || null;
            let didChangeSibQ2 = false;
            const sibSub = Number(sib.sub_num) || 0;
            const sibCircled = sibSub >= 1 && sibSub <= 20 ? `|${CIRCLED_NUMS[sibSub - 1]}` : "";
            const sibRe = new RegExp(
              `(?:^|\\n|\\s)(\\(\\s*${sibSub}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sibSub}\\s*\\]${sibCircled})`
            );
            if (prefixChanged && sibSub > 0) {
              const { subTopic: sibTop, restText: sibRest } = extractLeadingSubTopicHeader(sib.question || "");
              const sibM = sibRe.exec(sibRest);
              if (sibM) {
                const sibCut = sibM.index + (sibM[0].length - sibM[1].length);
                const sibPrefix = sibRest.slice(0, sibCut).trim();
                if (normalizeStemForComparison(sibPrefix) === normalizeStemForComparison(oldPrefix)) {
                  const sepBetween = newPrefix.includes("\n") ? "\n" : sibRest.slice(sibPrefix.length, sibCut) || " ";
                  const rebuiltRest = `${newPrefix}${sepBetween}${sibRest.slice(sibCut)}`;
                  nextSibQ = sibTop ? `${sibTop}\n${rebuiltRest}` : rebuiltRest;
                }
              }
            }
            if (q2PrefixChanged && sibSub > 0 && sib.question_2) {
              const sibSubSub = Number(sib.sub_sub_num) || 0;
              if (curSubSub > 0 ? sibSub === appliedSubNum && sibSubSub >= 1 && sibSubSub <= 20 : true) {
                const sibQ2Raw = String(sib.question_2).trim();
                const sibQ2Re =
                  curSubSub > 0 && sibSubSub >= 1 && sibSubSub <= 20
                    ? new RegExp(`(?:^|\\n|\\s)(${CIRCLED_NUMS[sibSubSub - 1]})`)
                    : sibRe;
                const sibQ2M = sibQ2Re.exec(sibQ2Raw);
                if (sibQ2M) {
                  const sibQ2Cut = sibQ2M.index + (sibQ2M[0].length - sibQ2M[1].length);
                  const sibQ2Prefix = sibQ2Raw.slice(0, sibQ2Cut).trim();
                  if (normalizeStemForComparison(sibQ2Prefix) === normalizeStemForComparison(oldQ2Prefix)) {
                    const rebuiltQ2 = newQ2Prefix
                      ? `${newQ2Prefix}${newQ2Prefix.includes("\n") ? "\n" : sibQ2Raw.slice(sibQ2Prefix.length, sibQ2Cut) || " "}${sibQ2Raw.slice(sibQ2Cut)}`
                      : sibQ2Raw.slice(sibQ2Cut).trim();
                    if (rebuiltQ2 !== sibQ2Raw) {
                      nextSibQ2 = rebuiltQ2 || null;
                      didChangeSibQ2 = true;
                    }
                  }
                }
              }
            }
            const syncSibSharedImg1 =
              sharedImg1Changed && (wantPromoteShared1 || sib.image_url === editingProb.image_url);
            const syncSibSharedImg2 =
              sharedImg2Changed && (wantPromoteShared2 || sib.image_2_url === editingProb.image_2_url);
            if (
              nextSibQ === sib.question &&
              !didChangeSibQ2 &&
              !syncSibSharedImg1 &&
              !syncSibSharedImg2 &&
              !probLeadChanged
            ) {
              continue;
            }
            try {
              const syncedBox1 = nextImg1Trim
                ? { ...(probForm.image_box || {}), is_shared_stem: true, user_detached_shared: false }
                : null;
              const syncedBox2 = nextImg2Trim
                ? { ...(probForm.image_2_box || {}), is_shared_stem: true, user_detached_shared: false }
                : null;
              const sibBody: Record<string, any> = {
                action: "update_problem",
                question_id: sib.question_id,
                staging_id: sib.staging_id || null,
                book_id: sourceMeta?.book_id || null,
                batch_id: sourceMeta?.batch_id || null,
                page_number: sib.page_number,
                question_number: sib.question_number,
                sub_num: sib.sub_num || 0,
                question: nextSibQ,
              };
              if (didChangeSibQ2) {
                sibBody.question_2 = nextSibQ2;
              }
              if (probLeadChanged) {
                sibBody.learning_goal = nextLeadTrim || null;
              }
              if (syncSibSharedImg1) {
                sibBody.image_url = nextImg1Trim;
                sibBody.image_box = syncedBox1;
              }
              if (syncSibSharedImg2) {
                sibBody.image_2_url = nextImg2Trim;
                sibBody.image_2_box = syncedBox2;
              }
              const sibRes = await fetch("/api/board-preview", {
                method: "PATCH",
                headers: await authHeaders(),
                body: JSON.stringify(sibBody),
              });
              const sibJson = await sibRes.json();
              if (sibRes.ok && sibJson?.success) {
                siblingUpdates.set(sib.question_id, {
                  nextQid: sibJson.question_id ? String(sibJson.question_id) : undefined,
                  question: nextSibQ,
                  ...(didChangeSibQ2 ? { question_2: nextSibQ2 } : {}),
                  ...(probLeadChanged ? { learning_goal: nextLeadTrim || null } : {}),
                  ...(syncSibSharedImg1
                    ? {
                        image_url: nextImg1Trim,
                        image_box: syncedBox1,
                        is_shared_stem: Boolean(nextImg1Trim),
                      }
                    : {}),
                  ...(syncSibSharedImg2
                    ? {
                        image_2_url: nextImg2Trim,
                        image_2_box: syncedBox2,
                        is_shared_stem_2: Boolean(nextImg2Trim),
                      }
                    : {}),
                });
              }
            } catch {
              /* 형제 소문항 동기화 실패 시 화면 공통 발문 병합으로 폴백 */
            }
          }
        }
      }

      const finalBox1 = nextImg1Trim ? probForm.image_box : null;
      const finalBox2 = nextImg2Trim ? probForm.image_2_box : null;
      const finalIsShared1 = Boolean(
        nextImg1Trim &&
          !finalBox1?.user_detached_shared &&
          (finalBox1?.is_shared_stem || wantPromoteShared1)
      );
      const finalIsShared2 = Boolean(
        nextImg2Trim &&
          !finalBox2?.user_detached_shared &&
          (finalBox2?.is_shared_stem || wantPromoteShared2)
      );

      setProblems((prev) =>
        sortClientPreviewProblems(
          prev.map((p) => {
            if (p.question_id === editingProb.question_id) {
              return {
                ...p,
                question_id: nextQid,
                page_number: appliedPageNum,
                final_printed_page: String(appliedPageNum),
                question_number: appliedQNum,
                sub_num: appliedSubNum,
                sort_order: appliedSortOrder,
                question: probForm.question,
                ...(shouldSaveLeadOnProb ? { learning_goal: nextLeadTrim || null } : {}),
                question_2: probForm.question_2.trim() || null,
                answer: probForm.answer.trim() || null,
                explanation: probForm.explanation.trim() || null,
                difficulty: probForm.difficulty || "중",
                visual_desc: probForm.visual_desc.trim() || null,
                image_url: nextImg1Trim,
                image_2_url: nextImg2Trim,
                image_box: finalBox1,
                image_2_box: finalBox2,
                is_shared_stem: finalIsShared1,
                is_shared_stem_2: finalIsShared2,
              };
            }
            const shiftedSort =
              shiftedMap[p.question_id] ??
              (p.staging_id ? shiftedMap[`staging-${p.staging_id}`] : undefined);
            const sibUpd = siblingUpdates.get(p.question_id);
            if (sibUpd || shiftedSort !== undefined) {
              return {
                ...p,
                ...(sibUpd
                  ? {
                      question_id: sibUpd.nextQid || p.question_id,
                      question: sibUpd.question ?? p.question,
                      ...(sibUpd.question_2 !== undefined ? { question_2: sibUpd.question_2 } : {}),
                      ...(sibUpd.learning_goal !== undefined ? { learning_goal: sibUpd.learning_goal } : {}),
                      ...(sibUpd.image_url !== undefined ? { image_url: sibUpd.image_url } : {}),
                      ...(sibUpd.image_box !== undefined ? { image_box: sibUpd.image_box } : {}),
                      ...(sibUpd.image_2_url !== undefined ? { image_2_url: sibUpd.image_2_url } : {}),
                      ...(sibUpd.image_2_box !== undefined ? { image_2_box: sibUpd.image_2_box } : {}),
                      ...(sibUpd.is_shared_stem !== undefined ? { is_shared_stem: sibUpd.is_shared_stem } : {}),
                      ...(sibUpd.is_shared_stem_2 !== undefined
                        ? { is_shared_stem_2: sibUpd.is_shared_stem_2 }
                        : {}),
                    }
                  : {}),
                ...(shiftedSort !== undefined ? { sort_order: shiftedSort } : {}),
              };
            }
            return p;
          })
        )
      );

      // 페이지가 변경되었거나 개편으로 question_id 가 교체된 경우 로컬 수동 구간 플랜(slidePlansByPage)도 즉시 동기화
      if (appliedPageNum !== editingProb.page_number || nextQid !== editingProb.question_id) {
        setSlidePlansByPage((prev) => {
          const copy = { ...prev };
          const oldPk = String(editingProb.page_number);
          const newPk = String(appliedPageNum);
          const oldItemKey = `prob:${editingProb.question_id}`;
          const newItemKey = `prob:${nextQid}`;
          if (appliedPageNum !== editingProb.page_number && Array.isArray(copy[oldPk])) {
            const cleaned = copy[oldPk]
              .map((g) => g.filter((k) => k !== oldItemKey && k !== newItemKey))
              .filter((g) => g.length > 0);
            if (cleaned.length > 0) copy[oldPk] = cleaned;
            else delete copy[oldPk];
          } else if (nextQid !== editingProb.question_id && Array.isArray(copy[newPk])) {
            copy[newPk] = copy[newPk].map((g) => g.map((k) => (k === oldItemKey ? newItemKey : k)));
          }
          return copy;
        });
      }

      setEditingProb(null);
    } catch (e: any) {
      alert(e?.message || "문항 저장 중 오류");
    } finally {
      setEditSaving(false);
    }
  };

  const mergeWithNextNonProblem = async (np1: PreviewNonProblem, np2: PreviewNonProblem) => {
    if (
      !window.confirm(
        "쪼개진 두 개념 노트를 하나로 합치고, 원본 PDF에서 통합 영역을 300dpi로 다시 잘라 반영하시겠습니까?"
      )
    ) {
      return;
    }

    const pgNum = np1.page_number || selectedPage || 1;
    const mergedContent = [String(np1.content || "").trim(), String(np2.content || "").trim()]
      .filter(Boolean)
      .join("\n");

    const b1 = np1.image_box;
    const b2 = np2.image_box;
    const hasValidB1 =
      b1 && Number.isFinite(Number(b1.x1)) && Number.isFinite(Number(b1.y1)) && Number(b1.x2) > Number(b1.x1);
    const hasValidB2 =
      b2 && Number.isFinite(Number(b2.x1)) && Number.isFinite(Number(b2.y1)) && Number(b2.x2) > Number(b2.x1);

    let unionBox: Record<string, any> | null =
      hasValidB1 && hasValidB2
        ? {
            x1: Math.min(Number(b1!.x1), Number(b2!.x1)),
            y1: Math.min(Number(b1!.y1), Number(b2!.y1)),
            x2: Math.max(Number(b1!.x2), Number(b2!.x2)),
            y2: Math.max(Number(b1!.y2), Number(b2!.y2)),
            page: String(pgNum),
          }
        : (b1 || b2 || null);

    let mergedCardUrl = np1.card_image_url || np1.image_url || np2.card_image_url || np2.image_url || "";

    setActionBusy(true);
    try {
      // 원본 벡터 PDF가 연결된 교재/배치이고 두 영역 좌표가 있으면 통합 영역을 자동으로 300dpi 재렌더링
      if (unionBox && (sourceMeta?.book_id || sourceMeta?.batch_id)) {
        try {
          const qs = new URLSearchParams({
            mode: "pdf_crop_context",
            page_number: String(pgNum),
            question_id: np1.non_problem_id,
          });
          if (sourceMeta?.book_id) qs.set("book_id", String(sourceMeta.book_id));
          if (sourceMeta?.batch_id) qs.set("batch_id", String(sourceMeta.batch_id));

          const [ctxRes, pdfjsLib] = await Promise.all([
            fetch(`/api/board-preview?${qs.toString()}`, { headers: await authHeaders() }),
            ensurePdfJs3Loaded(),
          ]);
          const ctxJson = await ctxRes.json();
          if (ctxRes.ok && ctxJson?.success && ctxJson?.pdf_base64) {
            const binStr = atob(ctxJson.pdf_base64);
            const pdfData = new Uint8Array(binStr.length);
            for (let i = 0; i < binStr.length; i++) pdfData[i] = binStr.charCodeAt(i);
            const pdfDoc = await pdfjsLib.getDocument({
              data: pdfData,
              cMapUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/cmaps/",
              cMapPacked: true,
              standardFontDataUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/standard_fonts/",
            }).promise;
            const page = await pdfDoc.getPage(1);
            const vp1 = page.getViewport({ scale: 1.0 });
            const pw = Number(ctxJson.page_width) || vp1.width || 637.8;
            const ph = Number(ctxJson.page_height) || vp1.height || 850.39;
            const scale300 = 300 / 72;
            const hiVp = page.getViewport({ scale: scale300 });
            const fullCanvas = document.createElement("canvas");
            fullCanvas.width = Math.round(hiVp.width);
            fullCanvas.height = Math.round(hiVp.height);
            const fCtx = fullCanvas.getContext("2d");
            if (fCtx) {
              fCtx.fillStyle = "#ffffff";
              fCtx.fillRect(0, 0, fullCanvas.width, fullCanvas.height);
              await page.render({ canvasContext: fCtx, viewport: hiVp }).promise;

              const sx = Math.max(0, Math.round(Number(unionBox.x1) * scale300));
              const sy = Math.max(0, Math.round(Number(unionBox.y1) * scale300));
              const sw = Math.min(fullCanvas.width - sx, Math.max(16, Math.round((Number(unionBox.x2) - Number(unionBox.x1)) * scale300)));
              const sh = Math.min(fullCanvas.height - sy, Math.max(16, Math.round((Number(unionBox.y2) - Number(unionBox.y1)) * scale300)));

              const cropCanvas = document.createElement("canvas");
              cropCanvas.width = sw;
              cropCanvas.height = sh;
              const cCtx = cropCanvas.getContext("2d");
              if (cCtx) {
                cCtx.fillStyle = "#ffffff";
                cCtx.fillRect(0, 0, sw, sh);
                cCtx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
                const dataUrl = cropCanvas.toDataURL("image/png");
                const upRes = await fetch("/api/board-preview", {
                  method: "PATCH",
                  headers: await authHeaders(),
                  body: JSON.stringify({
                    action: "upload_image",
                    imageBase64: dataUrl,
                    fileName: `recrop_np_merge_p${pgNum}_${Date.now()}.png`,
                    contentType: "image/png",
                    hiDpiIngest: true,
                  }),
                });
                const upJson = await upRes.json();
                if (upRes.ok && upJson?.success && upJson?.publicUrl) {
                  mergedCardUrl = String(upJson.publicUrl);
                  unionBox = {
                    x1: Number(unionBox.x1),
                    y1: Number(unionBox.y1),
                    x2: Number(unionBox.x2),
                    y2: Number(unionBox.y2),
                    page: String(pgNum),
                    width: Math.round((Number(unionBox.x2) - Number(unionBox.x1)) * 100) / 100,
                    height: Math.round((Number(unionBox.y2) - Number(unionBox.y1)) * 100) / 100,
                    page_width: pw,
                    page_height: ph,
                  };
                }
              }
            }
          }
        } catch {
          /* 원본 PDF 자동 크롭 실패 시에도 텍스트 통합 및 수동 타겟팅 가능 */
        }
      }

      const [res1, res2] = await Promise.all([
        fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_non_problem",
            non_problem_id: np1.non_problem_id,
            batch_id: sourceMeta?.batch_id || null,
            content: mergedContent,
            card_image_url: mergedCardUrl || null,
            ...(unionBox ? { image_box: unionBox } : {}),
          }),
        }),
        fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_non_problem",
            non_problem_id: np2.non_problem_id,
            batch_id: sourceMeta?.batch_id || null,
            is_hidden: true,
          }),
        }),
      ]);
      const [j1, j2] = await Promise.all([res1.json(), res2.json()]);
      if (!res1.ok || !j1?.success) throw new Error(j1?.error || "상단 개념 노트 통합 저장 실패");
      if (!res2.ok || !j2?.success) throw new Error(j2?.error || "하단 조각 숨김 처리 실패");

      setNonProblems((prev) =>
        prev.map((item) => {
          if (item.non_problem_id === np1.non_problem_id) {
            return {
              ...item,
              content: mergedContent,
              card_image_url: mergedCardUrl || item.card_image_url || null,
              image_url: mergedCardUrl || item.image_url || null,
              image_box: unionBox || item.image_box || null,
            };
          }
          if (item.non_problem_id === np2.non_problem_id) {
            return { ...item, is_hidden: true };
          }
          return item;
        })
      );
      setSlidePlansByPage((prev) => {
        const pk = String(pgNum);
        if (!prev[pk]) return prev;
        const copy = { ...prev };
        delete copy[pk];
        return copy;
      });
    } catch (e: any) {
      alert(e?.message || "개념 노트 병합 중 오류");
    } finally {
      setActionBusy(false);
    }
  };

  const saveNonProblemEdit = async () => {
    if (!editingNp) return;
    const nextPg = parseInt(String(npForm.page_number || "").trim(), 10);
    if (!Number.isFinite(nextPg) || nextPg < 1 || nextPg > 9999) {
      alert("유효한 쪽(페이지) 번호(1~9999)를 입력해 주세요.");
      return;
    }
    const parsedSort = parseInt(String(npForm.sort_order || "").trim(), 10);
    const nextSort = Number.isFinite(parsedSort) ? parsedSort : editingNp.sort_order;
    setEditSaving(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_non_problem",
          non_problem_id: editingNp.non_problem_id,
          batch_id: sourceMeta?.batch_id || null,
          block_type: npForm.block_type || editingNp.block_type,
          page_number: nextPg,
          sort_order: nextSort,
          title: npForm.title.trim() || null,
          content: npForm.content,
          card_image_url: npForm.card_image_url.trim() || null,
          ...(npForm.image_box ? { image_box: npForm.image_box } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "비문항 저장 실패");
      }
      setNonProblems((prev) =>
        [...prev]
          .map((n) =>
            n.non_problem_id === editingNp.non_problem_id
              ? {
                  ...n,
                  block_type: npForm.block_type || n.block_type,
                  page_number: nextPg,
                  final_printed_page: String(nextPg),
                  sort_order: nextSort,
                  related_question_number:
                    nextPg !== editingNp.page_number || nextSort !== editingNp.sort_order
                      ? null
                      : n.related_question_number,
                  title: npForm.title.trim() || null,
                  content: npForm.content,
                  card_image_url: npForm.card_image_url.trim() || null,
                  image_url: npForm.card_image_url.trim() || n.image_url || null,
                  image_box: npForm.card_image_url.trim() ? npForm.image_box || n.image_box || null : null,
                }
              : n
          )
          .sort((a, b) => a.page_number - b.page_number || a.sort_order - b.sort_order)
      );
      setNpPdfRetargetOpen(false);
      setEditingNp(null);
    } catch (e: any) {
      alert(e?.message || "비문항 저장 중 오류");
    } finally {
      setEditSaving(false);
    }
  };

  const extractProblemImageToConceptNote = async (slot: "img1" | "img2") => {
    if (!editingProb) return;
    const targetUrl = slot === "img2" ? probForm.image_2_url : probForm.image_url;
    const targetBox = slot === "img2" ? probForm.image_2_box : probForm.image_box;
    if (!targetUrl) return;
    if (
      !window.confirm(
        "이 이미지를 현재 문항에서 떼어내어 문항 바로 아래의 독립된 '개념 노트(핵심 개념 정리)' 카드로 분리하시겠습니까?"
      )
    ) {
      return;
    }

    const pgNum = parsedFormPageNum || editingProb.page_number || 1;
    const sameQGroup = problems.filter(
      (p) => p.page_number === pgNum && p.question_number === editingProb.question_number
    );
    const maxGroupSort = sameQGroup.reduce(
      (mx, p) => Math.max(mx, Number(p.sort_order) || 0),
      Number(editingProb.sort_order) || 10
    );
    const nextProbsAfter = problems
      .filter((p) => p.page_number === pgNum && (Number(p.sort_order) || 0) > maxGroupSort)
      .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
    const nextSortOrder =
      nextProbsAfter.length > 0 && (Number(nextProbsAfter[0].sort_order) || 0) > maxGroupSort + 1
        ? Math.floor((maxGroupSort + (Number(nextProbsAfter[0].sort_order) || 0)) / 2)
        : maxGroupSort + 5;

    setEditSaving(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "extract_image_to_concept_note",
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          question_id: editingProb.question_id,
          slot,
          image_url: targetUrl,
          image_box: targetBox || null,
          page_number: pgNum,
          base_sort_order: maxGroupSort,
          target_sort_order: nextSortOrder,
          title: "핵심 개념 정리",
          corner_name: editingProb.corner_name || "스스로 개념 탐구",
          major_unit: editingProb.major_unit || "",
          sub_unit: editingProb.sub_unit || "",
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json?.non_problem) {
        throw new Error(json?.error || "개념 노트 분리 실패");
      }

      const fieldKey = slot === "img2" ? "image_2_url" : "image_url";
      const boxKey = slot === "img2" ? "image_2_box" : "image_box";
      setProbForm((prev) => ({
        ...prev,
        [fieldKey]: "",
        [boxKey]: null,
      }));
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === editingProb.question_id
            ? { ...p, [fieldKey]: null, [boxKey]: null }
            : p
        )
      );
      setEditingProb((prev) => (prev ? { ...prev, [fieldKey]: null, [boxKey]: null } : null));
      setNonProblems((prev) =>
        [...prev, json.non_problem as PreviewNonProblem].sort(
          (a, b) => a.page_number - b.page_number || a.sort_order - b.sort_order
        )
      );
      setSlidePlansByPage((prev) => {
        const pk = String(pgNum);
        if (!prev[pk]) return prev;
        const copy = { ...prev };
        delete copy[pk];
        return copy;
      });
    } catch (e: any) {
      alert(e?.message || "개념 노트 분리 중 오류");
    } finally {
      setEditSaving(false);
    }
  };

  const canSplitProblemIntoTwoSubproblems = (prob: PreviewProblem | null | undefined): boolean => {
    if (!prob) return false;
    if (Number(prob.sub_num || 0) !== 0) return false;
    const hasTwoImgs = Boolean(prob.image_url && prob.image_2_url);
    if (hasTwoImgs) return true;
    const q = String(prob.question || "");
    if (/\(\s*3\s*\)/.test(q)) return false;
    const m1 = /(?:^|\n|\s)(\(\s*1\s*\))/.exec(q);
    if (!m1) return false;
    const idx1 = m1.index + (m1[0].length - m1[1].length);
    return /(?:^|\n|\s)\(\s*2\s*\)/.test(q.slice(idx1 + m1[1].length));
  };

  const splitProblemIntoTwoSubproblems = async (prob: PreviewProblem) => {
    if (sourceMeta?.edition_status === "PUBLISHED") {
      alert("정식 출간(PUBLISHED)된 교재의 문항은 직접 소문항으로 분리할 수 없습니다. 초안(DRAFT) 판본에서 분리해 주세요.");
      return;
    }
    if (
      !window.confirm(
        `p.${prob.page_number} · ${prob.question_number} 문항을 (1)번과 (2)번 소문항 2개로 분리할까요?\n(분리 후 소문항 간 간격 조절 및 구간 나누기를 바로 사용할 수 있습니다.)`
      )
    ) {
      return;
    }
    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "split_into_subproblems",
          question_id: prob.question_id,
          staging_id: prob.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: prob.page_number,
          question_number: prob.question_number,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "소문항 2개 분리 실패");
      }
      setEditingProb(null);
      if (selectedSourceKey) {
        await loadSourceData(selectedSourceKey, true);
      }
    } catch (e: any) {
      alert(e?.message || "소문항 분리 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const toggleNonProblemHidden = async (np: PreviewNonProblem, nextHidden: boolean) => {
    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_non_problem",
          non_problem_id: np.non_problem_id,
          batch_id: sourceMeta?.batch_id || null,
          is_hidden: nextHidden,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "비문항 표시 상태 변경 실패");
      }
      setNonProblems((prev) =>
        prev.map((item) => (item.non_problem_id === np.non_problem_id ? { ...item, is_hidden: nextHidden } : item))
      );
    } catch (e: any) {
      alert(e?.message || "비문항 숨김 처리 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const openMergeNpSelector = (np: PreviewNonProblem) => {
    if (mergingNpId === np.non_problem_id) {
      setMergingNpId("");
      return;
    }
    const samePage = problems.filter((p) => Number(p.page_number) === Number(np.page_number));
    if (samePage.length === 0) {
      alert("이 쪽에 편입할 대상 문항이 없습니다.");
      return;
    }
    const byRel = np.related_question_number
      ? samePage.find((p) => String(p.question_number).trim() === String(np.related_question_number).trim())
      : undefined;
    const preceding = samePage.filter((p) => (Number(p.sort_order) || 0) <= (Number(np.sort_order) || 9999));
    const defaultTarget = byRel || preceding[preceding.length - 1] || samePage[samePage.length - 1];
    setMergeTargetQid(defaultTarget.question_id);
    setMergeFormat("example_line");
    setMergingNpId(np.non_problem_id);
  };

  const executeMergeNonProblemIntoProblem = async (np: PreviewNonProblem) => {
    const targetProb = problems.find((p) => p.question_id === mergeTargetQid);
    if (!targetProb) {
      alert("편입할 대상 문항을 선택해 주세요.");
      return;
    }
    const rawContent = String(np.content || "").trim().replace(/^\[(예|예시)\]\s*/, "");
    const npImg = np.card_image_url || np.image_url || "";

    let nextQ2 = String(targetProb.question_2 || "").trim();
    let nextImg2 = targetProb.image_2_url || null;

    if (mergeFormat === "image_2" && npImg) {
      nextImg2 = npImg;
    } else if (mergeFormat === "example_line") {
      const exLine = `[예] ${rawContent}`;
      // 대상 문항 발문이 '3가지를 써 보세요', '2가지를 써 보세요' 등이고 아직 언더라인 필기선이 없으면 개수만큼 자동 추가
      const countMatch = String(targetProb.question || "").match(/([2-5])\s*가지(?:를|씩)?\s*써\s*보세요/);
      const alreadyHasUnderlines = /_{3,}|\[(?:언더라인|밑줄|필기선|풀이)/.test(nextQ2);
      const extraLines =
        countMatch && !alreadyHasUnderlines
          ? "\n" + Array.from({ length: Number(countMatch[1]) }, () => "___").join("\n")
          : "";
      nextQ2 = nextQ2 ? `${exLine}\n${nextQ2}` : `${exLine}${extraLines}`;
    } else {
      nextQ2 = nextQ2 ? `${nextQ2}\n${rawContent}` : rawContent;
    }

    setActionBusy(true);
    try {
      const probRes = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: targetProb.question_id,
          staging_id: targetProb.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: targetProb.page_number,
          question_number: targetProb.question_number,
          sub_num: targetProb.sub_num || 0,
          question_2: nextQ2 || null,
          ...(mergeFormat === "image_2" && npImg ? { image_2_url: nextImg2 } : {}),
        }),
      });
      const probJson = await probRes.json();
      if (!probRes.ok || !probJson?.success) {
        throw new Error(probJson?.error || "대상 문항에 내용 편입 실패");
      }

      const npRes = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_non_problem",
          non_problem_id: np.non_problem_id,
          batch_id: sourceMeta?.batch_id || null,
          is_hidden: true,
        }),
      });
      const npJson = await npRes.json();
      if (!npRes.ok || !npJson?.success) {
        throw new Error(npJson?.error || "기존 비문항 숨김 처리 실패");
      }

      const nextQid = String(probJson.question_id || targetProb.question_id);
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === targetProb.question_id
            ? {
                ...p,
                question_id: nextQid,
                question_2: nextQ2 || null,
                ...(mergeFormat === "image_2" && npImg ? { image_2_url: nextImg2 } : {}),
              }
            : p
        )
      );
      setNonProblems((prev) =>
        prev.map((item) => (item.non_problem_id === np.non_problem_id ? { ...item, is_hidden: true } : item))
      );
      setMergingNpId("");
    } catch (e: any) {
      alert(e?.message || "문항 편입 처리 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const isSlotSharedStemOnPage = (prob: PreviewProblem, slot: "img1" | "img2", pool: PreviewProblem[]): boolean => {
    const url = slot === "img1" ? prob.image_url : prob.image_2_url;
    if (!url) return false;
    const box = slot === "img1" ? prob.image_box : prob.image_2_box;
    if (box?.user_detached_shared) return false;
    const siblings = pool.filter(
      (other) =>
        other.question_id !== prob.question_id &&
        other.page_number === prob.page_number &&
        other.question_number === prob.question_number
    );
    if (siblings.length === 0) {
      if (box?.user_promoted_shared) return true;
      if (box && Object.prototype.hasOwnProperty.call(box, "is_shared_stem")) {
        return Boolean(box.is_shared_stem);
      }
      return slot === "img1" ? Boolean(prob.is_shared_stem) : Boolean(prob.is_shared_stem_2);
    }
    if (box?.user_promoted_shared) return true;
    if (siblings.some((s) => Boolean((slot === "img1" ? s.image_box : s.image_2_box)?.user_detached_shared))) {
      return false;
    }
    const nonEmptyUrls = [prob, ...siblings]
      .map((m) => (slot === "img1" ? m.image_url : m.image_2_url))
      .filter(Boolean) as string[];
    const distinctUrls = Array.from(new Set(nonEmptyUrls));
    if (distinctUrls.length !== 1 || nonEmptyUrls.length < 2) return false;
    return siblings.some((other) => (slot === "img1" ? other.image_url === url : other.image_2_url === url));
  };

  const hasOwnNonSharedImage = (prob: PreviewProblem, pool: PreviewProblem[]): boolean => {
    const own1 = Boolean(prob.image_url && !isSlotSharedStemOnPage(prob, "img1", pool));
    const own2 = Boolean(prob.image_2_url && !isSlotSharedStemOnPage(prob, "img2", pool));
    return own1 || own2;
  };

  const openImageMoveBar = (
    sourceProb: PreviewProblem,
    preferredOwnUrl?: string,
    explicitSlot?: "img1" | "img2",
    inModal = false,
    preferredMode?: "move" | "swap" | "copy",
    fromSharedArea = false
  ) => {
    if (
      movingImgState &&
      movingImgState.sourceQid === sourceProb.question_id &&
      Boolean(movingImgState.inModal) === inModal &&
      Boolean(movingImgState.fromSharedArea) === fromSharedArea &&
      (!explicitSlot || movingImgState.sourceSlot === explicitSlot)
    ) {
      setMovingImgState(null);
      return;
    }

    const allOthers = problems.filter((p) => p.question_id !== sourceProb.question_id);
    if (allOthers.length === 0) {
      alert("이 단원에 그림을 붙이거나 옮길 다른 문항/소문항이 없습니다.");
      return;
    }

    const samePagePool = problems.filter((p) => p.page_number === sourceProb.page_number);
    const samePageOthers = samePagePool.filter((p) => p.question_id !== sourceProb.question_id);

    let sourceSlot: "img1" | "img2" = explicitSlot || "img1";
    if (!explicitSlot) {
      if (preferredOwnUrl && sourceProb.image_url === preferredOwnUrl) {
        sourceSlot = "img1";
      } else if (preferredOwnUrl && sourceProb.image_2_url === preferredOwnUrl) {
        sourceSlot = "img2";
      } else if (sourceProb.image_2_url && isSlotSharedStemOnPage(sourceProb, "img1", samePagePool)) {
        sourceSlot = "img2";
      } else if (!sourceProb.image_url && sourceProb.image_2_url) {
        sourceSlot = "img2";
      }
    }

    // 1) 같은 쪽의 형제 소문항 중 개별 그림이 비어 있는 번호 우선 탐색
    const samePageSiblings = samePageOthers.filter((p) => p.question_number === sourceProb.question_number);
    const emptyPrevSib = [...samePageSiblings]
      .filter((p) => (p.sub_num || 0) < (sourceProb.sub_num || 0) && !hasOwnNonSharedImage(p, samePagePool))
      .pop();
    const emptyAnySib = samePageSiblings.find((p) => !hasOwnNonSharedImage(p, samePagePool));
    const prevSib = [...samePageSiblings].filter((p) => (p.sub_num || 0) < (sourceProb.sub_num || 0)).pop();

    // 2) 다른 쪽(특히 바로 다음 쪽 p.88 -> p.89 등)에 이어지는 같은 문항번호 소문항 탐색
    const crossPageSameQ = allOthers
      .filter((p) => p.page_number !== sourceProb.page_number && p.question_number === sourceProb.question_number)
      .sort((a, b) => {
        const distDiff = Math.abs(a.page_number - sourceProb.page_number) - Math.abs(b.page_number - sourceProb.page_number);
        if (distDiff !== 0) return distDiff;
        const aAfter = a.page_number > sourceProb.page_number ? 0 : 1;
        const bAfter = b.page_number > sourceProb.page_number ? 0 : 1;
        if (aAfter !== bAfter) return aAfter - bAfter;
        return (a.sub_num || 0) - (b.sub_num || 0);
      });

    const nextAdjacentOthers = allOthers
      .filter((p) => p.page_number > sourceProb.page_number)
      .sort((a, b) => a.page_number - b.page_number || (a.sort_order || 0) - (b.sort_order || 0));

    let defaultTarget: PreviewProblem;
    if (samePageOthers.length === 0) {
      defaultTarget = crossPageSameQ[0] || nextAdjacentOthers[0] || allOthers[0];
    } else if (preferredMode === "copy" && samePageSiblings.length === 0 && crossPageSameQ.length > 0) {
      defaultTarget = crossPageSameQ[0];
    } else {
      defaultTarget = emptyPrevSib || emptyAnySib || prevSib || samePageSiblings[0] || samePageOthers[0];
    }

    const isCrossPage = defaultTarget.page_number !== sourceProb.page_number;
    const hasMissingSibOnSamePage = Boolean(!isCrossPage && (emptyPrevSib || emptyAnySib));
    const resolvedMode: "move" | "swap" | "copy" =
      preferredMode || (isCrossPage || !hasMissingSibOnSamePage ? "copy" : "move");
    const resolvedTargetSlot: "img1" | "shared_main" | "img2" | "auto" =
      fromSharedArea
        ? "shared_main"
        : resolvedMode === "copy"
          ? "img1"
          : "auto";

    setLastImgTransferNotice(null);
    setMovingImgState({
      sourceQid: sourceProb.question_id,
      sourceSlot,
      targetPage: defaultTarget.page_number,
      targetQid: defaultTarget.question_id,
      targetSlot: resolvedTargetSlot,
      mode: resolvedMode,
      inModal,
      fromSharedArea,
    });
  };

  const executeImageTransferBetweenProblems = async () => {
    if (!movingImgState) return;
    const srcProbBase = problems.find((p) => p.question_id === movingImgState.sourceQid);
    const dstProb = problems.find((p) => p.question_id === movingImgState.targetQid);
    if (!srcProbBase || !dstProb || srcProbBase.question_id === dstProb.question_id) return;

    // 모달 안에서 실행한 경우 현재 편집 폼의 최신 이미지·박스 상태를 기준으로 반영
    const srcProb: PreviewProblem =
      movingImgState.inModal && editingProb && editingProb.question_id === srcProbBase.question_id
        ? {
            ...srcProbBase,
            image_url: probForm.image_url.trim() || null,
            image_2_url: probForm.image_2_url.trim() || null,
            image_box: probForm.image_url.trim() ? probForm.image_box : null,
            image_2_box: probForm.image_2_url.trim() ? probForm.image_2_box : null,
          }
        : srcProbBase;

    const srcUrl = movingImgState.sourceSlot === "img1" ? srcProb.image_url : srcProb.image_2_url;
    const srcBoxRaw = movingImgState.sourceSlot === "img1" ? srcProb.image_box : srcProb.image_2_box;
    if (!srcUrl) {
      alert("붙이거나 이동할 이미지가 비어 있습니다.");
      return;
    }

    const dstPagePool = problems.filter((p) => p.page_number === dstProb.page_number);
    const srcPagePool = problems.filter((p) => p.page_number === srcProb.page_number);
    const dstImg1IsShared = isSlotSharedStemOnPage(dstProb, "img1", dstPagePool);
    const dstImg2IsShared = isSlotSharedStemOnPage(dstProb, "img2", dstPagePool);

    const wantSharedMain = movingImgState.mode !== "swap" && movingImgState.targetSlot === "shared_main";
    const srcBoxPrepared =
      srcBoxRaw && typeof srcBoxRaw === "object"
        ? {
            ...srcBoxRaw,
            is_shared_stem: wantSharedMain,
            user_promoted_shared: wantSharedMain,
            user_detached_shared: !wantSharedMain,
          }
        : {
            is_shared_stem: wantSharedMain,
            user_promoted_shared: wantSharedMain,
            user_detached_shared: !wantSharedMain,
          };

    let nextDstImg1 = dstProb.image_url;
    let nextDstImg2 = dstProb.image_2_url;
    let nextDstBox1: Record<string, any> | null = dstProb.image_box || null;
    let nextDstBox2: Record<string, any> | null = dstProb.image_2_box || null;
    let swappedOutUrl: string | null = null;
    let swappedOutBox: Record<string, any> | null = null;

    const dstLbl = `p.${dstProb.page_number} · ${dstProb.question_number}${dstProb.sub_num ? `(${dstProb.sub_num})` : ""}번`;

    if (movingImgState.mode === "swap") {
      let dstSlot: "img1" | "img2";
      if (!dstImg1IsShared && dstProb.image_url) dstSlot = "img1";
      else if (!dstImg2IsShared && dstProb.image_2_url) dstSlot = "img2";
      else dstSlot = dstImg1IsShared ? "img2" : "img1";

      swappedOutUrl = dstSlot === "img1" ? dstProb.image_url : dstProb.image_2_url;
      const rawSwapBox = dstSlot === "img1" ? dstProb.image_box : dstProb.image_2_box;
      swappedOutBox = rawSwapBox && typeof rawSwapBox === "object" ? { ...rawSwapBox, is_shared_stem: false } : null;

      if (dstSlot === "img1") {
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      } else {
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      }
    } else if (movingImgState.targetSlot === "img1" || movingImgState.targetSlot === "shared_main") {
      // 메인 이미지(상단 1번) 또는 공통발문 대표 이미지로 붙이기:
      // 대상 문항의 1번 슬롯에 이미 다른 개별 그림이 있고 2번 슬롯이 비어 있으면 기존 1번 그림을 2번 슬롯(아래)으로 자동 이동하여 보존!
      if (!dstProb.image_url || dstProb.image_url === srcUrl) {
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      } else if (!dstProb.image_2_url || dstProb.image_2_url === srcUrl) {
        nextDstImg2 = dstProb.image_url;
        nextDstBox2 =
          dstProb.image_box && typeof dstProb.image_box === "object"
            ? { ...dstProb.image_box, is_shared_stem: false, user_detached_shared: true, user_promoted_shared: false }
            : { is_shared_stem: false, user_detached_shared: true };
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      } else {
        if (
          !window.confirm(
            `${dstLbl}의 메인(1번)과 보조(2번) 이미지 자리가 모두 차 있습니다.\n상단 메인(1번) 이미지를 이 그림으로 교체할까요?`
          )
        ) {
          return;
        }
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      }
    } else if (movingImgState.targetSlot === "img2") {
      // 보조 이미지(하단 2번)로 붙이기:
      // 만약 1번이 비어 있고 2번에만 기존 그림이 있다면 기존 2번 그림을 1번(상단)으로 올리고 새 그림을 2번(하단)에 배치해 둘 다 보존
      if (!dstProb.image_2_url || dstProb.image_2_url === srcUrl) {
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      } else if (!dstProb.image_url) {
        nextDstImg1 = dstProb.image_2_url;
        nextDstBox1 = dstProb.image_2_box || null;
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      } else {
        if (
          !window.confirm(
            `${dstLbl}의 보조(2번) 이미지 자리에 이미 다른 그림이 있습니다. 덮어쓸까요?`
          )
        ) {
          return;
        }
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      }
    } else {
      // "auto": 빈 슬롯 자동 선택 (공통발문 슬롯은 덮어쓰지 않음)
      const autoSlot: "img1" | "img2" =
        !dstImg1IsShared && !dstProb.image_url
          ? "img1"
          : !dstImg2IsShared && !dstProb.image_2_url
            ? "img2"
            : dstImg1IsShared
              ? "img2"
              : "img2";
      const existingAutoUrl = autoSlot === "img1" ? dstProb.image_url : dstProb.image_2_url;
      if (existingAutoUrl && existingAutoUrl !== srcUrl) {
        if (
          !window.confirm(
            `${dstLbl}의 ${autoSlot === "img1" ? "메인(1번)" : "보조(2번)"} 이미지 자리에 이미 다른 그림이 있습니다. 덮어쓸까요?`
          )
        ) {
          return;
        }
      }
      if (autoSlot === "img1") {
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      } else {
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      }
    }

    const replacementForSrcUrl =
      movingImgState.mode === "copy" ? srcUrl : movingImgState.mode === "swap" ? swappedOutUrl : null;
    const replacementForSrcBox =
      movingImgState.mode === "copy" ? srcBoxRaw || null : movingImgState.mode === "swap" ? swappedOutBox : null;

    let nextSrcImg1 = movingImgState.sourceSlot === "img1" ? replacementForSrcUrl : srcProb.image_url;
    let nextSrcImg2 = movingImgState.sourceSlot === "img2" ? replacementForSrcUrl : srcProb.image_2_url;
    let nextSrcBox1 = movingImgState.sourceSlot === "img1" ? replacementForSrcBox : srcProb.image_box || null;
    let nextSrcBox2 = movingImgState.sourceSlot === "img2" ? replacementForSrcBox : srcProb.image_2_box || null;

    // 원본 문항에서 메인 이미지가 비워졌고 보조 이미지(비공통)만 남은 경우 메인 슬롯으로 자연스럽게 당김
    if (!nextSrcImg1 && nextSrcImg2 && !isSlotSharedStemOnPage(srcProb, "img2", srcPagePool)) {
      nextSrcImg1 = nextSrcImg2;
      nextSrcBox1 = nextSrcBox2;
      nextSrcImg2 = null;
      nextSrcBox2 = null;
    }

    setActionBusy(true);
    try {
      const dstRes = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: dstProb.question_id,
          staging_id: dstProb.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: dstProb.page_number,
          question_number: dstProb.question_number,
          sub_num: dstProb.sub_num || 0,
          image_url: nextDstImg1,
          image_2_url: nextDstImg2,
          image_box: nextDstImg1 ? nextDstBox1 : null,
          image_2_box: nextDstImg2 ? nextDstBox2 : null,
        }),
      });
      const dstJson = await dstRes.json();
      if (!dstRes.ok || !dstJson?.success) {
        throw new Error(dstJson?.error || "대상 문항으로 그림 저장 실패");
      }
      const nextDstQid = String(dstJson.question_id || dstProb.question_id);

      // 공통발문 대표 이미지로 붙인 경우 대상 쪽의 같은 문항번호 형제 소문항들에도 동기화
      const syncedSiblingUpdates = new Map<
        string,
        {
          question_id: string;
          image_url: string | null;
          image_2_url: string | null;
          image_box: Record<string, any> | null;
          image_2_box: Record<string, any> | null;
        }
      >();
      if (wantSharedMain) {
        const dstSamePageSibs = dstPagePool.filter(
          (s) => s.question_id !== dstProb.question_id && s.question_number === dstProb.question_number
        );
        for (const sib of dstSamePageSibs) {
          let sibImg1: string | null = srcUrl;
          let sibBox1: Record<string, any> | null = srcBoxPrepared;
          let sibImg2 = sib.image_2_url;
          let sibBox2: Record<string, any> | null = sib.image_2_box || null;
          if (sib.image_url && sib.image_url !== srcUrl && !sib.image_2_url) {
            sibImg2 = sib.image_url;
            sibBox2 =
              sib.image_box && typeof sib.image_box === "object"
                ? { ...sib.image_box, is_shared_stem: false, user_detached_shared: true }
                : { is_shared_stem: false, user_detached_shared: true };
          }
          const sibRes = await fetch("/api/board-preview", {
            method: "PATCH",
            headers: await authHeaders(),
            body: JSON.stringify({
              action: "update_problem",
              question_id: sib.question_id,
              staging_id: sib.staging_id || null,
              book_id: sourceMeta?.book_id || null,
              batch_id: sourceMeta?.batch_id || null,
              page_number: sib.page_number,
              question_number: sib.question_number,
              sub_num: sib.sub_num || 0,
              image_url: sibImg1,
              image_2_url: sibImg2,
              image_box: sibBox1,
              image_2_box: sibImg2 ? sibBox2 : null,
            }),
          });
          const sibJson = await sibRes.json().catch(() => null);
          if (sibRes.ok && sibJson?.success) {
            syncedSiblingUpdates.set(sib.question_id, {
              question_id: String(sibJson.question_id || sib.question_id),
              image_url: sibImg1,
              image_2_url: sibImg2,
              image_box: sibBox1,
              image_2_box: sibImg2 ? sibBox2 : null,
            });
          }
        }
      }

      let nextSrcQid = srcProb.question_id;
      if (movingImgState.mode !== "copy") {
        const srcRes = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_problem",
            question_id: srcProb.question_id,
            staging_id: srcProb.staging_id || null,
            book_id: sourceMeta?.book_id || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: srcProb.page_number,
            question_number: srcProb.question_number,
            sub_num: srcProb.sub_num || 0,
            image_url: nextSrcImg1,
            image_2_url: nextSrcImg2,
            image_box: nextSrcImg1 ? nextSrcBox1 : null,
            image_2_box: nextSrcImg2 ? nextSrcBox2 : null,
          }),
        });
        const srcJson = await srcRes.json();
        if (!srcRes.ok || !srcJson?.success) {
          throw new Error(srcJson?.error || "원본 문항의 그림 정리 실패");
        }
        nextSrcQid = String(srcJson.question_id || srcProb.question_id);
      }

      const nextDstIsShared1 = Boolean(
        nextDstImg1 && nextDstBox1 && !nextDstBox1.user_detached_shared && Boolean(nextDstBox1.is_shared_stem)
      );
      const nextDstIsShared2 = Boolean(
        nextDstImg2 && nextDstBox2 && !nextDstBox2.user_detached_shared && Boolean(nextDstBox2.is_shared_stem)
      );

      setProblems((prev) =>
        prev.map((p) => {
          if (p.question_id === dstProb.question_id) {
            return {
              ...p,
              question_id: nextDstQid,
              image_url: nextDstImg1,
              image_2_url: nextDstImg2,
              image_box: nextDstImg1 ? nextDstBox1 : null,
              image_2_box: nextDstImg2 ? nextDstBox2 : null,
              is_shared_stem: nextDstIsShared1,
              is_shared_stem_2: nextDstIsShared2,
            };
          }
          const sibUpd = syncedSiblingUpdates.get(p.question_id);
          if (sibUpd) {
            return {
              ...p,
              question_id: sibUpd.question_id,
              image_url: sibUpd.image_url,
              image_2_url: sibUpd.image_2_url,
              image_box: sibUpd.image_box,
              image_2_box: sibUpd.image_2_box,
              is_shared_stem: true,
            };
          }
          if (movingImgState.mode !== "copy" && p.question_id === srcProb.question_id) {
            return {
              ...p,
              question_id: nextSrcQid,
              image_url: nextSrcImg1,
              image_2_url: nextSrcImg2,
              image_box: nextSrcImg1 ? nextSrcBox1 : null,
              image_2_box: nextSrcImg2 ? nextSrcBox2 : null,
              is_shared_stem: Boolean(nextSrcImg1 && nextSrcBox1?.is_shared_stem && !nextSrcBox1?.user_detached_shared),
              is_shared_stem_2: Boolean(
                nextSrcImg2 && nextSrcBox2?.is_shared_stem && !nextSrcBox2?.user_detached_shared
              ),
            };
          }
          return p;
        })
      );

      if (editingProb && editingProb.question_id === srcProb.question_id && movingImgState.mode !== "copy") {
        setEditingProb((prev) =>
          prev
            ? {
                ...prev,
                question_id: nextSrcQid,
                image_url: nextSrcImg1,
                image_2_url: nextSrcImg2,
                image_box: nextSrcImg1 ? nextSrcBox1 : null,
                image_2_box: nextSrcImg2 ? nextSrcBox2 : null,
              }
            : null
        );
        setProbForm((prev) => ({
          ...prev,
          image_url: nextSrcImg1 || "",
          image_2_url: nextSrcImg2 || "",
          image_box: nextSrcImg1 ? nextSrcBox1 : null,
          image_2_box: nextSrcImg2 ? nextSrcBox2 : null,
        }));
      }

      const actionVerb =
        movingImgState.mode === "copy"
          ? wantSharedMain
            ? "공통발문 대표 이미지로 붙였습니다"
            : movingImgState.targetSlot === "img2"
              ? "보조(하단) 이미지로 붙였습니다"
              : "메인(상단) 이미지로 붙였습니다"
          : movingImgState.mode === "swap"
            ? "그림을 맞교환했습니다"
            : "그림을 이동했습니다";

      setLastImgTransferNotice({
        message: `✅ ${dstLbl}에 ${actionVerb}.`,
        targetPage: dstProb.page_number,
      });
      setMovingImgState(null);
    } catch (e: any) {
      alert(e?.message || "문항 간 그림 붙이기/이동 처리 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const renderImageTransferBar = (anchorProb: PreviewProblem, forModal = false) => {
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
  };

  const setProblemsExcluded = async (targetProbs: PreviewProblem[], excluded: boolean, askConfirm = false) => {
    if (targetProbs.length === 0) return;
    if (sourceMeta?.edition_status === "PUBLISHED") {
      alert("정식 출간(PUBLISHED)된 교재의 문항은 직접 커트할 수 없습니다. 초안(DRAFT) 판본에서 제외해 주세요.");
      return;
    }
    if (askConfirm) {
      const label =
        targetProbs.length === 1
          ? `p.${targetProbs[0].page_number} · ${targetProbs[0].question_number}${targetProbs[0].sub_num ? `(${targetProbs[0].sub_num})` : ""}`
          : `${targetProbs.length}개 문항`;
      if (!window.confirm(`${label}을(를) 이 교재에서 커트(수록 제외)할까요?\n(상단 '커트·숨김 관리'에서 언제든 다시 복구할 수 있습니다.)`)) {
        return;
      }
    }
    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "set_problem_excluded",
          excluded,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          items: targetProbs.map((p) => ({
            question_id: p.question_id,
            staging_id: p.staging_id || null,
            page_number: p.page_number,
            question_number: p.question_number,
            sub_num: p.sub_num || 0,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "문항 커트 처리 실패");
      }
      const targetIds = new Set(targetProbs.map((p) => p.question_id));
      if (excluded) {
        const remainingProbs = problems.filter((p) => !targetIds.has(p.question_id));
        setProblems(remainingProbs);
        setCutProblems((prev) => {
          const existingIds = new Set(prev.map((x) => x.question_id));
          return [...prev, ...targetProbs.filter((p) => !existingIds.has(p.question_id))];
        });
        if (editingProb && targetIds.has(editingProb.question_id)) {
          setEditingProb(null);
        }
        const remPages = Array.from(
          new Set(
            [...remainingProbs.map((p) => p.page_number), ...visibleNonProblems.map((n) => n.page_number)].filter(
              (n) => n > 0
            )
          )
        ).sort((a, b) => a - b);
        if (remPages.length > 0 && !remPages.includes(selectedPage)) {
          const nextPg = remPages.find((pg) => pg > selectedPage) ?? remPages[remPages.length - 1];
          setSelectedPage(nextPg);
          setSlideCursor(0);
        }
      } else {
        await loadSourceData(selectedSourceKey, true);
      }
    } catch (e: any) {
      alert(e?.message || "문항 커트/복구 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const theme = SERIES_THEMES[themeKey];
  const isDark = themeKey === "CHALK_DARK";
  const pageCornerTitle =
    pageProblems[0]?.corner_name ||
    pageNonProblems[0]?.corner_name ||
    pageProblems[0]?.sub_unit ||
    pageProblems[0]?.major_unit ||
    "본문 수업";
  const pageMajorUnit = pageProblems[0]?.major_unit || pageNonProblems[0]?.major_unit || "";

  return (
    <div className="flex-1 h-full min-h-0 w-full overflow-y-auto custom-scroll bg-slate-900 text-slate-100">
      <div className="max-w-[1680px] mx-auto px-4 py-3 space-y-3">
        {/* 상단 컨트롤 바 */}
        <div className="relative z-[60] rounded-xl bg-slate-800/95 border border-slate-700 px-3.5 py-2.5 flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <span className="text-base font-black text-white">🖥️ 전자칠판 상하분할 가로 프리뷰</span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-400/20 text-amber-300 font-bold border border-amber-400/30">
              A4 상·중·하 분할 풀폭
            </span>
          </div>

          <BoardPreviewBookSelector
            books={books}
            batches={batches}
            selectedSourceKey={selectedSourceKey}
            onSelectSourceKey={(nextKey) => setSelectedSourceKey(nextKey)}
          />

          <button
            type="button"
            disabled={loading || !selectedSourceKey}
            onClick={() => loadSourceData(selectedSourceKey, true)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-200 disabled:opacity-40"
            title="DB의 최신 수정 내역(이미지·텍스트)을 현재 페이지 위치를 유지한 채 새로 불러옵니다."
          >
            🔄 새로고침
          </button>

          {/* 쪽 선택 + 쪽 번호 직접 입력 이동 */}
          <div className="flex items-center gap-1 bg-slate-900 rounded-lg border border-slate-700 px-1.5 py-1">
            <button
              type="button"
              className="px-2 py-0.5 text-xs font-bold rounded hover:bg-slate-800 disabled:opacity-30"
              disabled={prevAvailablePage === null}
              onClick={() => {
                if (prevAvailablePage !== null) {
                  setSelectedPage(prevAvailablePage);
                  setSlideCursor(0);
                }
              }}
            >
              ◀ 이전 쪽
            </button>
            <select
              className="bg-transparent text-xs font-extrabold text-sky-300 px-1.5 py-0.5"
              value={pages.includes(selectedPage) ? selectedPage : pages[0] || 0}
              onChange={(e) => {
                setSelectedPage(Number(e.target.value));
                setSlideCursor(0);
              }}
            >
              {pages.map((pg) => (
                <option key={pg} value={pg} className="bg-slate-900 text-white">
                  교재 {pg}쪽 ({pageItemCounts[pg] || 0}){slidePlansByPage[String(pg)]?.length ? " ★수동구간" : ""}
                </option>
              ))}
            </select>
            <button
              type="button"
              className="px-2 py-0.5 text-xs font-bold rounded hover:bg-slate-800 disabled:opacity-30"
              disabled={nextAvailablePage === null}
              onClick={() => {
                if (nextAvailablePage !== null) {
                  setSelectedPage(nextAvailablePage);
                  setSlideCursor(0);
                }
              }}
            >
              다음 쪽 ▶
            </button>
            <div className="h-3.5 w-px bg-slate-700 mx-0.5" />
            <form
              className="flex items-center gap-1"
              onSubmit={(e) => {
                e.preventDefault();
                jumpToPageNumber(pageJumpInput);
              }}
            >
              <input
                type="text"
                inputMode="numeric"
                value={pageJumpInput}
                onChange={(e) => setPageJumpInput(e.target.value.replace(/[^\d]/g, ""))}
                placeholder="쪽 입력"
                className="w-14 bg-slate-800 border border-slate-600 focus:border-sky-400 focus:outline-none rounded px-1.5 py-0.5 text-xs font-extrabold text-center text-white placeholder:text-slate-500"
              />
              <button
                type="submit"
                disabled={!pageJumpInput || pages.length === 0}
                className="px-2 py-0.5 rounded bg-sky-600 hover:bg-sky-500 text-white text-[11px] font-black disabled:opacity-35"
                title="입력한 쪽 번호로 즉시 이동합니다 (해당 쪽이 비어 있으면 가장 가까운 수록 쪽으로 이동)"
              >
                이동
              </button>
            </form>
          </div>

          {/* A4 상하 분할 방식 */}
          <div className="flex items-center gap-1 bg-slate-900 rounded-lg border border-slate-700 p-1 text-[11px] font-bold">
            {(
              [
                ["auto_band", "자동 상하분할"],
                ["band_2", "상·하 2분할"],
                ["band_3", "상·중·하 3분할"],
                ["focus_1", "1문제 풀폭"],
              ] as Array<[SplitMode, string]>
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => {
                  setSplitMode(k);
                  setSlideCursor(0);
                }}
                className={`px-2 py-0.5 rounded ${splitMode === k ? "bg-indigo-600 text-white" : "text-slate-400 hover:text-white"}`}
              >
                {lbl}
              </button>
            ))}
            {hasCustomSlidePlan && (
              <button
                type="button"
                disabled={slidePlanSaving}
                onClick={resetCurrentPageSlidePlan}
                className="ml-1 px-2 py-0.5 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 font-black transition disabled:opacity-50"
                title="이 쪽에 수동으로 설정한 구간 분할·병합을 해제하고 자동 분할 방식으로 되돌립니다."
              >
                📌 수동 구간 · ↺ 자동 복원
              </button>
            )}
          </div>
          <div className="flex items-center gap-1 bg-slate-900 rounded-lg border border-slate-700 p-1 text-[11px] font-bold">
            {(
              [
                [0.74, "그림 작게"],
                [0.92, "그림 기본(80%)"],
                [1.15, "그림 크게(100%)"],
                [1.38, "그림 최대"],
                [2.4, "가로 최대(3/4)"],
              ] as Array<[number, string]>
            ).map(([sc, lbl]) => (
              <button
                key={sc}
                type="button"
                onClick={() => setImgScale(sc)}
                className={`px-2 py-0.5 rounded ${imgScale === sc ? "bg-sky-600 text-white" : "text-slate-400 hover:text-white"}`}
              >
                {lbl}
              </button>
            ))}
          </div>

          {/* 시리즈 테마 */}
          <select
            className="bg-slate-900 border border-slate-700 rounded-lg px-2 py-1.5 text-xs font-bold text-slate-200"
            value={themeKey}
            onChange={(e) => setThemeKey(e.target.value as SeriesThemeKey)}
          >
            {Object.entries(SERIES_THEMES).map(([k, v]) => (
              <option key={k} value={k}>
                🎨 {v.name}
              </option>
            ))}
          </select>

          {/* 비문항 표시 모드 */}
          <button
            type="button"
            onClick={() => setConceptViewMode((m) => (m === "card_image" ? "reflow_text" : "card_image"))}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 border border-slate-700 text-xs font-bold text-sky-300 hover:border-sky-500"
          >
            {conceptViewMode === "card_image" ? "📘 비문항: 원본 카드" : "📘 비문항: 칠판 조판"}
          </button>

          <div className="flex-1" />

          <Link
            href="/manuscript-review"
            className="px-2.5 py-1.5 rounded-lg bg-slate-700 hover:bg-slate-600 text-xs font-bold text-white"
          >
            ← 원고 검수
          </Link>
        </div>

        {/* 비문항 유형별 On/Off 스위치 바 + 애매한 Q 문항 커트 & 숨김 복구 도구 */}
        <div className="relative rounded-xl bg-slate-800/85 border border-slate-700/90 px-3.5 py-2 flex flex-wrap items-center gap-1.5">
          <span className="text-[11.5px] font-black text-sky-300 mr-1">📘 비문항 표시 ON/OFF:</span>
          {NP_VISIBILITY_META.map(({ key, label, desc }) => {
            const on = Boolean(npVisibility[key]);
            const cnt = npCategoryCounts[key] || 0;
            return (
              <button
                key={key}
                type="button"
                onClick={() => toggleNpCategory(key)}
                title={`${desc} (${on ? "현재 표시 중 — 클릭 시 숨김" : "현재 숨김 — 클릭 시 표시"})`}
                className={`px-2.5 py-1 rounded-full text-[11.5px] font-extrabold border transition flex items-center gap-1 ${
                  on
                    ? "bg-sky-600/90 border-sky-400 text-white shadow-2xs"
                    : "bg-slate-900/90 border-slate-700 text-slate-400 hover:text-slate-200 hover:border-slate-500"
                }`}
              >
                <span>{on ? "●" : "○"}</span>
                <span>{label}</span>
                <span className={`text-[10.5px] px-1.5 rounded-full ${on ? "bg-white/20 text-white" : "bg-slate-800 text-slate-500"}`}>
                  {cnt}
                </span>
              </button>
            );
          })}

          <div className="flex-1" />

          {/* 애매한 Q 문항 빠른 확인·커트 팝오버 */}
          {qProblems.length > 0 && (
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setQCutDrawerOpen((v) => !v);
                  setHiddenDrawerOpen(false);
                }}
                className="px-3 py-1 rounded-full bg-rose-600 hover:bg-rose-500 text-white text-[11.5px] font-black shadow-xs flex items-center gap-1.5"
                title="문항 번호 없이 'Q'로 들어간 문항들을 한눈에 확인하고 불필요한 항목을 즉시 커트합니다."
              >
                <span>✂️ Q 문항 점검·커트 ({qProblems.length})</span>
              </button>

              {qCutDrawerOpen && (
                <div className="absolute right-0 top-9 w-[500px] max-w-[92vw] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3.5 z-50 space-y-2.5">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <div>
                      <div className="text-xs font-black text-rose-700">✂️ &lsquo;Q&rsquo; 문항 빠른 점검 · 커트 ({qProblems.length}건)</div>
                      <div className="text-[11px] text-slate-500">개념 상자 캡션이나 제목이 Q로 잘못 들어간 경우 클릭 한 번으로 커트하세요.</div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      {sourceMeta?.edition_status !== "PUBLISHED" && (
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void setProblemsExcluded(qProblems, true, true)}
                          className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-[11px] font-black disabled:opacity-50"
                        >
                          ✂️ 전체 일괄 커트
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setQCutDrawerOpen(false)}
                        className="px-2 py-1 text-xs font-bold text-slate-400 hover:text-slate-700"
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                  <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
                    {qProblems.map((qp) => (
                      <div
                        key={qp.question_id}
                        className="rounded-xl border border-slate-200 bg-slate-50 px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedPage(qp.page_number);
                            setSlideCursor(0);
                            setQCutDrawerOpen(false);
                          }}
                          className="flex-1 min-w-0 text-left hover:text-indigo-700"
                        >
                          <div className="text-[11px] font-black text-slate-700">
                            p.{qp.page_number} · {qp.corner_name || qp.sub_unit || "본문"} · Q{qp.sub_num ? `(${qp.sub_num})` : ""}
                          </div>
                          <div className="text-xs text-slate-600 truncate mt-0.5">{qp.question || "(텍스트 없음)"}</div>
                        </button>
                        {sourceMeta?.edition_status !== "PUBLISHED" && (
                          <button
                            type="button"
                            disabled={actionBusy}
                            onClick={() => void setProblemsExcluded([qp], true, false)}
                            className="shrink-0 px-2.5 py-1 rounded-lg bg-rose-100 hover:bg-rose-600 text-rose-700 hover:text-white border border-rose-200 text-xs font-black transition disabled:opacity-50"
                          >
                            ✂️ 커트
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 커트된 문항 & 개별 숨긴 비문항 복구 관리 팝오버 */}
          {(cutProblems.length > 0 || individuallyHiddenNps.length > 0) && (
            <div className="relative">
              <button
                type="button"
                onClick={() => {
                  setHiddenDrawerOpen((v) => !v);
                  setQCutDrawerOpen(false);
                }}
                className="px-3 py-1 rounded-full bg-slate-700 hover:bg-slate-600 border border-slate-500 text-slate-100 text-[11.5px] font-extrabold flex items-center gap-1"
              >
                <span>🗂️ 커트·숨김 관리 ({cutProblems.length + individuallyHiddenNps.length})</span>
              </button>

              {hiddenDrawerOpen && (
                <div className="absolute right-0 top-9 w-[500px] max-w-[92vw] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3.5 z-50 space-y-3">
                  <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                    <span className="text-xs font-black text-slate-800">
                      🗂️ 커트된 문항 ({cutProblems.length}) · 개별 숨긴 비문항 ({individuallyHiddenNps.length})
                    </span>
                    <button
                      type="button"
                      onClick={() => setHiddenDrawerOpen(false)}
                      className="px-2 py-1 text-xs font-bold text-slate-400 hover:text-slate-700"
                    >
                      ✕
                    </button>
                  </div>
                  <div className="max-h-72 overflow-y-auto space-y-1.5 pr-1">
                    {cutProblems.map((cp) => (
                      <div
                        key={`cut-${cp.question_id}`}
                        className="rounded-xl border border-rose-100 bg-rose-50/50 px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[11px] font-black text-rose-800">
                            [커트 문항] p.{cp.page_number} · {cp.question_number}
                            {cp.sub_num ? `(${cp.sub_num})` : ""}
                          </div>
                          <div className="text-xs text-slate-600 truncate">{cp.question || "(텍스트 없음)"}</div>
                        </div>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void setProblemsExcluded([cp], false, false)}
                          className="shrink-0 px-2.5 py-1 rounded-lg bg-white hover:bg-emerald-600 text-emerald-700 hover:text-white border border-emerald-300 text-xs font-black transition disabled:opacity-50"
                        >
                          ↩️ 복구
                        </button>
                      </div>
                    ))}
                    {individuallyHiddenNps.map((hn) => (
                      <div
                        key={`hnp-${hn.non_problem_id}`}
                        className="rounded-xl border border-sky-100 bg-sky-50/50 px-3 py-2 flex items-center justify-between gap-2"
                      >
                        <div className="min-w-0 flex-1">
                          <div className="text-[11px] font-black text-sky-800">
                            [숨긴 비문항 · {NP_TYPE_LABEL[hn.block_type] || hn.block_type}] p.{hn.page_number} {hn.title ? `· ${hn.title}` : ""}
                          </div>
                          <div className="text-xs text-slate-600 truncate">{hn.content}</div>
                        </div>
                        <button
                          type="button"
                          disabled={actionBusy}
                          onClick={() => void toggleNonProblemHidden(hn, false)}
                          className="shrink-0 px-2.5 py-1 rounded-lg bg-white hover:bg-sky-600 text-sky-700 hover:text-white border border-sky-300 text-xs font-black transition disabled:opacity-50"
                        >
                          ↩️ 다시 표시
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>

        {sourceMeta?.apply_in_progress && (
          <div className="rounded-xl bg-amber-950/75 border border-amber-600/80 px-4 py-2.5 text-xs font-extrabold text-amber-200 flex items-center justify-between gap-2">
            <span>⏳ 현재 이 초안 교재에 원고 반영(문항·비문항 DB 적재)이 진행 중입니다. 반영이 끝나는 대로 자동 새로고침됩니다.</span>
            <button
              type="button"
              onClick={() => void loadSourceData(selectedSourceKey, true)}
              className="px-2.5 py-1 rounded-lg bg-amber-500/25 hover:bg-amber-500/40 border border-amber-400/50 text-amber-100 font-black cursor-pointer"
            >
              지금 새로고침
            </button>
          </div>
        )}

        {pageToggleMutedCoreNps.length > 0 && (
          <div className="rounded-xl bg-sky-950/75 border border-sky-600/70 px-4 py-2 text-xs font-extrabold text-sky-200 flex flex-wrap items-center justify-between gap-2">
            <span>
              💡 현재 {selectedPage}쪽에 개념 노트/도전 힌트 {pageToggleMutedCoreNps.length}건이 적재되어 있으나 상단 [📘 비문항 표시 ON/OFF] 스위치에서 숨김(○) 상태입니다.
            </span>
            <button
              type="button"
              onClick={() =>
                setNpVisibility((prev) => ({
                  ...prev,
                  CONCEPT_NOTE: true,
                  CHALLENGE_HINT: true,
                }))
              }
              className="px-2.5 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white font-black cursor-pointer"
            >
              ● 즉시 표시하기
            </button>
          </div>
        )}

        {errorMsg && (
          <div className="rounded-xl bg-rose-950/70 border border-rose-700 px-4 py-3 text-sm font-bold text-rose-200">
            ❌ {errorMsg}
          </div>
        )}

        {/* 메인 16:9 전자칠판 스테이지 */}
        <BoardImageScaleContext.Provider value={imageScaleCtxValue}>
        <div
          id="board-preview-stage"
          className={`logica-nanum-board relative w-full aspect-[16/9] max-h-[82vh] mx-auto rounded-2xl overflow-hidden shadow-2xl border border-slate-700 flex flex-col select-none ${theme.stageBg}`}
        >
          {/* 칠판 상단 헤더 바 (20% 확대 + Q+ / - % + / 교재명 / 우측 ◀ p.XX 1 2 3 ▶) */}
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

              {/* 그림 배율 조절 (- % +) — '그림' 텍스트 제거 */}
              {(() => {
                const zoomPct = Math.round((imgScale / 1.15) * 100);
                const applyZoomPct = (nextPct: number) => {
                  const clamped = Math.max(40, Math.min(160, Math.round(nextPct / 10) * 10));
                  setImgScale(Math.round(1.15 * (clamped / 100) * 100) / 100);
                };
                return (
                  <div className="flex shrink-0 items-center gap-1.5 rounded-full bg-white/95 px-2 py-1 text-slate-800 shadow-md ring-1 ring-white/40">
                    <button
                      type="button"
                      disabled={zoomPct <= 40}
                      onClick={() => applyZoomPct(zoomPct - 10)}
                      className="flex h-[30px] w-[30px] items-center justify-center rounded-full bg-slate-100 text-[18px] leading-none font-black text-slate-700 transition hover:bg-slate-200 active:scale-95 disabled:opacity-35"
                      title="문제 이미지 크기 10% 축소"
                    >
                      −
                    </button>
                    <button
                      type="button"
                      onClick={() => setImgScale(0.92)}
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
                      disabled={zoomPct >= 160}
                      onClick={() => applyZoomPct(zoomPct + 10)}
                      className="flex h-[30px] w-[30px] items-center justify-center rounded-full bg-slate-100 text-[18px] leading-none font-black text-slate-700 transition hover:bg-slate-200 active:scale-95 disabled:opacity-35"
                      title="문제 이미지 크기 10% 확대"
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
                    className="flex h-8 items-center justify-center rounded-full bg-slate-900 px-4 text-[16px] leading-none font-black text-white tabular-nums transition hover:bg-slate-800"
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
                              ? "bg-indigo-600 text-white shadow-2xs"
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

          {/* 칠판 본문 영역: A4를 상하로 자른 풀폭 가로 슬라이드 + 좌우 화면폭 3% 추가 여백 */}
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
                              className={`flex-1 min-w-0 text-[24px] leading-[1.7] font-extrabold tracking-tight break-keep ${
                                isDark ? "text-sky-300" : "text-[#1a56db]"
                              }`}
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
                          <span
                            className={`shrink-0 inline-flex items-center justify-center min-w-[2.5rem] px-3.5 py-1 rounded-xl text-[19.5px] leading-[1.2] font-extrabold shadow-xs relative -top-[1px] ${
                              isCheckProb ? theme.checkBadgeBg : `${theme.badgeBg} ${theme.badgeText}`
                            }`}
                          >
                            {unit.qnum}
                            {!hasSubCards && firstProb?.sub_num ? `(${firstProb.sub_num})` : ""}
                          </span>

                          <div className="flex-1 min-w-0 space-y-2.5">
                            {unit.inquiryLead && (
                              <PreviewMathHtml
                                className={`text-[24px] leading-[1.7] font-extrabold tracking-tight break-keep ${
                                  isDark ? "text-sky-300" : "text-[#1a56db]"
                                }`}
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
                              <button
                                type="button"
                                onClick={() => openProblemEditor(firstProb)}
                                className="text-xs px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 font-extrabold transition"
                                title="공통 발문(색칠·[각도] 기호·미니그림) 및 첫 소문항을 바로 수정합니다."
                              >
                                ✏️ 공통발문 수정
                              </button>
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

                        {!isMultiSub && !unit.members[0]?.subPrompt && firstProb && (
                          <div className="w-full space-y-3">
                            {unit.members[0].ownImages.length > 0 && (
                              <div className="pt-1 w-full flex flex-col items-start gap-3">
                                {unit.members[0].ownImages.map((u) => (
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
                                ))}
                              </div>
                            )}

                            {firstProb.question_2 && (
                              <div className="w-full max-w-[75%] pl-[3.35rem]">
                                <PreviewMathHtml
                                  className={`text-[23px] leading-[1.68] font-bold break-keep ${theme.bodyText}`}
                                  html={renderBoardMathHtml(firstProb.question_2, isDark)}
                                />
                              </div>
                            )}

                            {Array.isArray(firstProb.options) && firstProb.options.length > 0 && (
                              <div className="w-full max-w-[75%] pl-[3.35rem] grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-2">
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
                        )}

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
                                  isParenCq2 ? "pl-[1.8125rem]" : "pl-[3.35rem]"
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
                                  const rawSubQ2 = (
                                    subQuestion2 !== undefined ? subQuestion2 : prob.question_2 || ""
                                  ).trim();
                                  const onlySubMarker = /^\(\s*\d+\s*\)$/.test(subPrompt.trim());
                                  const forceShowSubMarker =
                                    /\[서브번호표시\]/.test(prob.question || "") ||
                                    /\[서브번호표시\]/.test(prob.question_2 || "");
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
                                    ? `${subPrompt.trim()} ${rawSubQ2}`
                                    : rawSubQ2;
                                  const showTopSubPrompt =
                                    Boolean(subPrompt) &&
                                    !mergeMarkerIntoQ2 &&
                                    (!onlySubMarker ||
                                      (ownImages.length === 0 && !q2HasOwnSubMarker) ||
                                      forceShowSubMarker);
                                  const promoteSubQ2ToHeaderRow =
                                    !showTopSubPrompt && ownImages.length === 0 && Boolean(effectiveSubQ2);
                                  const primaryCardText = (showTopSubPrompt ? subPrompt : effectiveSubQ2).trim();
                                  const startsWithCircled =
                                    /^[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳]/.test(primaryCardText);
                                  const isNestedSubSubCard =
                                    Number(prob.sub_sub_num) > 0 ||
                                    (startsWithCircled &&
                                      (unitHasParenCommonQ2 || parenIntroSubNums.has(Number(prob.sub_num) || 0)));
                                  const introHang = subGroupIntro ? splitLeadingHangMarker(subGroupIntro) : null;
                                  const topPromptHang = showTopSubPrompt ? splitLeadingHangMarker(subPrompt) : null;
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
                                                html={renderBoardMathHtml(subPrompt, isDark)}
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
                                  {ownImages.length > 0 && (
                                    <div className="w-full flex flex-col items-start gap-3 pt-1">
                                      {ownImages.map((u) => (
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
                                      ))}
                                    </div>
                                  )}
                                  {effectiveSubQ2 && !promoteSubQ2ToHeaderRow && (
                                    <div className="w-full max-w-[75%]">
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
                                  )}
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

          {/* 쌍둥이/유사 문제 즉시 호출 오버레이 카드 */}
          {projectedTwin && (
            <div className="absolute inset-x-10 top-16 bottom-16 z-40 rounded-2xl bg-white text-slate-800 shadow-2xl border-2 border-indigo-500 p-6 flex flex-col">
              <div className="flex items-center justify-between pb-3 mb-4 border-b border-slate-200">
                <div className="flex items-center gap-2.5">
                  <span className="px-3 py-1 rounded-full bg-indigo-600 text-white text-xs font-black">
                    {projectedTwin.derivation_type || "추가 문제"}
                  </span>
                  <span className="text-sm font-black text-slate-700">{projectedTwin.source_label || ""}</span>
                  <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-800 text-xs font-bold">
                    난이도 {projectedTwin.difficulty || "중"}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setProjectedTwin(null)}
                  className="px-3 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-xs font-black text-slate-700"
                >
                  ✕ 닫고 본문으로
                </button>
              </div>
              <div className="flex-1 grid grid-cols-12 gap-6 overflow-y-auto">
                <div className="col-span-8 space-y-4">
                  <PreviewMathHtml
                    className="text-[25px] leading-[1.7] font-bold text-slate-800"
                    html={renderBoardMathHtml(projectedTwin.question, false)}
                  />
                  {projectedTwin.svg && (
                    <div className="w-full flex justify-center">
                      <div
                        className="max-w-lg rounded-xl border p-3 bg-slate-50"
                        dangerouslySetInnerHTML={{ __html: String(projectedTwin.svg) }}
                      />
                    </div>
                  )}
                  {[projectedTwin.image_url, projectedTwin.image_2_url].filter(Boolean).map((u: string) => (
                    <div key={u} className="w-full flex justify-center">
                      <SmartCropImg src={u} scale={imgScale} className="rounded-xl border bg-white p-2.5" />
                    </div>
                  ))}
                  {projectedTwin.question_2 && (
                    <PreviewMathHtml
                      className="text-[23px] leading-[1.65] font-semibold text-slate-800"
                      html={renderBoardMathHtml(projectedTwin.question_2, false)}
                    />
                  )}
                </div>
                <div className="col-span-4 rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/60 p-4 flex flex-col justify-between">
                  <span className="text-xs font-bold text-slate-400">✍️ 학생 풀이 / 선생님 판서 공간</span>
                  {showAnswers && projectedTwin.answer && (
                    <div className="rounded-xl bg-amber-50 border border-amber-200 p-3">
                      <div className="text-base font-black text-amber-800">
                        정답: <PreviewMathHtml as="span" html={renderBoardMathHtml(projectedTwin.answer, false)} />
                      </div>
                      {projectedTwin.explanation && (
                        <PreviewMathHtml
                          className="mt-1 text-xs text-slate-700"
                          html={renderBoardMathHtml(projectedTwin.explanation, false)}
                        />
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 우측 간단 학생 실시간 채점 드로어 */}
          {studentDrawerOpen && (
            <aside className="absolute right-3 top-14 bottom-14 w-[390px] z-40 rounded-2xl bg-white/95 backdrop-blur-md text-slate-800 shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
              <div className="px-3.5 py-2.5 bg-slate-50 border-b border-slate-200 flex items-center justify-between">
                <div>
                  <div className="text-xs font-black text-slate-800">👥 실시간 학생 채점판 ({selectedPage}쪽)</div>
                  <div className="text-[10.5px] text-slate-500">전원 O 처리 후 칸을 누르면 O → △ → X 순환</div>
                </div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={markAllStudentsO}
                    className="px-2.5 py-1 rounded-lg bg-emerald-600 hover:bg-emerald-700 text-white text-[11px] font-black"
                  >
                    ✓ 전원 O
                  </button>
                  <button
                    type="button"
                    onClick={() => setStudentDrawerOpen(false)}
                    className="px-2 py-1 text-xs font-bold text-slate-400 hover:text-slate-700"
                  >
                    ✕
                  </button>
                </div>
              </div>
              <div className="flex-1 overflow-auto p-2.5">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-1.5 px-2 text-left font-extrabold sticky left-0 bg-white">학생</th>
                      {pageProblems.map((pr) => (
                        <th key={pr.question_id} className="py-1.5 px-1.5 text-center font-extrabold whitespace-nowrap">
                          {pr.question_number}
                          {pr.sub_num ? `(${pr.sub_num})` : ""}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {DEMO_STUDENTS.map((stu) => (
                      <tr key={stu} className="border-b border-slate-100">
                        <td className="py-2 px-2 font-bold text-slate-700 whitespace-nowrap sticky left-0 bg-white">
                          {stu}
                        </td>
                        {pageProblems.map((pr) => {
                          const val = grades[`${selectedPage}|${stu}|${pr.question_id}`] || "";
                          const cellCls =
                            val === "O"
                              ? "bg-emerald-100 text-emerald-700 border-emerald-300"
                              : val === "△"
                                ? "bg-amber-100 text-amber-700 border-amber-300"
                                : val === "X"
                                  ? "bg-rose-100 text-rose-700 border-rose-300"
                                  : "bg-slate-50 text-slate-300 border-slate-200";
                          return (
                            <td key={pr.question_id} className="p-1 text-center">
                              <button
                                type="button"
                                onClick={() => cycleGradeCell(stu, pr.question_id)}
                                className={`w-8 h-8 rounded-lg border font-black text-sm transition active:scale-95 ${cellCls}`}
                              >
                                {val || "·"}
                              </button>
                            </td>
                          );
                        })}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </aside>
          )}

          {/* 판서 오버레이 캔버스 */}
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            className={`absolute inset-0 z-20 w-full h-full ${
              inkTool === "pointer" ? "pointer-events-none" : "cursor-crosshair touch-none"
            }`}
          />

          {/* 칠판 하단 플로팅 판서 & 상하 구간 네비게이션 */}
          <footer className="relative z-30 px-5 py-2 bg-slate-900/90 backdrop-blur-xs text-white flex items-center justify-between gap-3 shrink-0">
            <div className="flex items-center gap-1.5">
              {(
                [
                  ["pointer", "👆 조작"],
                  ["pen", "✏️ 펜"],
                  ["highlighter", "🖍️ 형광펜"],
                  ["eraser", "🧽 지우개"],
                ] as Array<[InkTool, string]>
              ).map(([t, lbl]) => (
                <button
                  key={t}
                  type="button"
                  onClick={() => setInkTool(t)}
                  className={`px-2.5 py-1 rounded-lg text-xs font-bold transition ${
                    inkTool === t ? "bg-sky-500 text-slate-950 font-black" : "bg-white/10 hover:bg-white/20"
                  }`}
                >
                  {lbl}
                </button>
              ))}
              {inkTool === "pen" && (
                <div className="flex items-center gap-1 ml-1">
                  {["#ef4444", "#2563eb", "#16a34a", isDark ? "#f8fafc" : "#0f172a"].map((c) => (
                    <button
                      key={c}
                      type="button"
                      onClick={() => setInkColor(c)}
                      className={`w-5 h-5 rounded-full border-2 ${inkColor === c ? "border-white scale-110" : "border-transparent"}`}
                      style={{ backgroundColor: c }}
                    />
                  ))}
                </div>
              )}
              <button
                type="button"
                onClick={() => setStrokesBySlide((prev) => ({ ...prev, [currentSlideKey]: [] }))}
                className="ml-1 px-2 py-1 rounded-lg bg-white/10 hover:bg-rose-500/30 text-[11px] font-bold text-slate-300"
              >
                판서 지우기
              </button>
            </div>

            <div className="flex items-center gap-1.5 flex-wrap justify-end">
              {(hasStackedItemsOnSlide || hasProblemUnitsOnSlide) && (
                <>
                  {hasStackedItemsOnSlide && (
                    <button
                      type="button"
                      onClick={toggleEvenSlideSpacing}
                      className={`px-2.5 py-1 rounded-xl border text-[11px] font-black transition ${
                        isEvenSlideSpacing
                          ? "bg-emerald-400 text-slate-950 border-emerald-300 shadow-xs"
                          : "bg-emerald-500/20 hover:bg-emerald-400/90 text-emerald-200 hover:text-slate-950 border-emerald-400/40"
                      }`}
                      title="현재 화면에 상하로 붙어 있는 문제·소문항들을 칠판 세로 높이에 맞춰 균등하게 벌려 판서 공간을 자동 확보합니다."
                    >
                      ⇕ 화면균등
                    </button>
                  )}
                  <div className="inline-flex items-center rounded-xl bg-white/10 border border-white/20 overflow-hidden">
                    <button
                      type="button"
                      disabled={!isEvenSlideSpacing && baseSlideGapPx <= 0}
                      onClick={() => adjustSlideWideGap(-GAP_STEP)}
                      className="px-2 py-1 text-xs font-black hover:bg-white/15 disabled:opacity-30 transition"
                      title="현재 화면의 상하 문제 간격을 일괄 축소합니다 (-20px)"
                    >
                      −
                    </button>
                    <span
                      className="px-2 py-1 text-[11px] font-extrabold text-sky-200 select-none"
                      title="현재 화면에 상하로 배치된 문제·소문항 사이의 기본 판서 여백 (20단위)"
                    >
                      ↕ 간격 {isEvenSlideSpacing ? "균등" : baseSlideGapPx > 0 ? `+${snapGapStep(baseSlideGapPx)}` : "기본"}
                    </span>
                    <button
                      type="button"
                      onClick={() => adjustSlideWideGap(GAP_STEP)}
                      className="px-2 py-1 text-xs font-black hover:bg-white/15 transition"
                      title="현재 화면의 상하 문제 간격을 일괄 확대합니다 (+20px)"
                    >
                      +
                    </button>
                    {hasAnyCustomGapOnSlide && (
                      <button
                        type="button"
                        onClick={resetCurrentSlideGaps}
                        className="px-2 py-1 text-[11px] font-black text-amber-300 hover:bg-white/20 border-l border-white/15 transition"
                        title="현재 화면의 상하 간격 설정을 기본값으로 초기화합니다."
                      >
                        ↺
                      </button>
                    )}
                  </div>
                  <div className="h-4 w-px bg-white/15 mx-0.5" />
                </>
              )}

              {safeSlideIdx > 0 && (
                <button
                  type="button"
                  disabled={slidePlanSaving}
                  onClick={() => mergeAdjacentSlides(safeSlideIdx - 1)}
                  className="px-2.5 py-1 rounded-xl bg-amber-500/20 hover:bg-amber-400 text-amber-200 hover:text-slate-950 border border-amber-400/40 text-[11px] font-black transition disabled:opacity-40"
                  title="현재 구간을 바로 앞 구간과 한 화면으로 합칩니다."
                >
                  🔗 이전과 병합
                </button>
              )}
              {currentSlide && currentSlide.itemKeys.length >= 2 && (
                <button
                  type="button"
                  disabled={slidePlanSaving}
                  onClick={() =>
                    splitSlideBeforeItemKey(
                      safeSlideIdx,
                      currentSlide.itemKeys[currentSlide.itemKeys.length - 1]
                    )
                  }
                  className="px-2.5 py-1 rounded-xl bg-indigo-500/25 hover:bg-indigo-400 text-indigo-200 hover:text-slate-950 border border-indigo-400/40 text-[11px] font-black transition disabled:opacity-40"
                  title="현재 구간의 마지막 카드(또는 마지막 소문항)를 다음 구간으로 분리합니다."
                >
                  ✂️ 구간 쪼개기
                </button>
              )}
              {safeSlideIdx + 1 < slides.length && (
                <button
                  type="button"
                  disabled={slidePlanSaving}
                  onClick={() => mergeAdjacentSlides(safeSlideIdx)}
                  className="px-2.5 py-1 rounded-xl bg-amber-500/20 hover:bg-amber-400 text-amber-200 hover:text-slate-950 border border-amber-400/40 text-[11px] font-black transition disabled:opacity-40"
                  title="현재 구간과 바로 다음 구간을 한 화면으로 합칩니다."
                >
                  🔗 다음과 병합
                </button>
              )}
              {hasCustomSlidePlan && (
                <button
                  type="button"
                  disabled={slidePlanSaving}
                  onClick={resetCurrentPageSlidePlan}
                  className="px-2.5 py-1 rounded-xl bg-white/10 hover:bg-white/25 text-amber-300 text-[11px] font-black transition disabled:opacity-40"
                  title="수동 구간 설정을 초기화하고 자동 배치로 되돌립니다."
                >
                  ↺ 자동
                </button>
              )}

              <div className="h-4 w-px bg-white/15 mx-0.5" />

              <button
                type="button"
                disabled={prevAvailablePage === null}
                onClick={() => {
                  if (prevAvailablePage !== null) {
                    setSelectedPage(prevAvailablePage);
                    setSlideCursor(0);
                  }
                }}
                className="px-2.5 py-1 rounded-xl bg-white/10 hover:bg-white/20 text-[11px] font-bold disabled:opacity-30"
                title={prevAvailablePage !== null ? `${prevAvailablePage}쪽으로 바로 이동` : "첫 번째 쪽입니다"}
              >
                ◀
              </button>
              <button
                type="button"
                disabled={!hasPrevSlideOrPage}
                onClick={goPrevSlideOrPage}
                className="px-3.5 py-1 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-black disabled:opacity-30"
              >
                ▲ 이전 구간
              </button>

              <div className="relative">
                <button
                  type="button"
                  onClick={() => setPagePickerOpen((cur) => (cur === "footer" ? null : "footer"))}
                  className="px-3 py-1 rounded-xl bg-white/10 hover:bg-white/20 border border-white/15 text-xs font-extrabold text-sky-300 text-center flex items-center justify-center gap-1.5 transition"
                  title="클릭하여 원하는 쪽 번호로 바로 이동합니다"
                >
                  <span>
                    p.{selectedPage} · {currentSlide ? currentSlide.slideIndex : "-"}
                  </span>
                </button>

                {pagePickerOpen === "footer" && (
                  <div className="absolute right-0 bottom-11 w-[380px] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3.5 z-50">
                    <div className="flex items-center justify-between pb-2 mb-2.5 border-b border-slate-100">
                      <span className="text-xs font-black text-slate-800">📖 페이지 지정 이동 ({pages.length}개 쪽)</span>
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
                        placeholder={`쪽 번호 입력 후 Enter (예: ${pages[0] || 1}~${pages[pages.length - 1] || 1})`}
                        className="flex-1 border border-slate-300 focus:border-indigo-500 focus:outline-none rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-800"
                      />
                      <button
                        type="submit"
                        disabled={!pageJumpInput}
                        className="px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black disabled:opacity-40"
                      >
                        이동
                      </button>
                    </form>
                    <div className="grid grid-cols-5 gap-1.5 max-h-[220px] overflow-y-auto pr-1">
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
                        <span>제외·숨김된 쪽: {cutOnlyPages.map((p) => `${p}쪽`).join(", ")}</span>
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

              <button
                type="button"
                disabled={!hasNextSlideOrPage}
                onClick={goNextSlideOrPage}
                className="px-3.5 py-1 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-black disabled:opacity-30"
              >
                다음 구간 ▼
              </button>
              <button
                type="button"
                disabled={nextAvailablePage === null}
                onClick={() => {
                  if (nextAvailablePage !== null) {
                    setSelectedPage(nextAvailablePage);
                    setSlideCursor(0);
                  }
                }}
                className="px-2.5 py-1 rounded-xl bg-white/10 hover:bg-white/20 text-[11px] font-bold disabled:opacity-30"
                title={nextAvailablePage !== null ? `${nextAvailablePage}쪽으로 바로 이동` : "마지막 쪽입니다"}
              >
                ▶
              </button>
            </div>
          </footer>
        </div>
        </BoardImageScaleContext.Provider>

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
                      title="메인 문항 번호 수정 (예: 1, 2, 확인1, 도전2)"
                      placeholder="예: 1"
                    />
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
                    <div className="flex items-center gap-2">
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
                    <PreviewMathHtml
                      className="text-[21px] leading-[1.6] font-bold text-slate-800"
                      html={renderBoardMathHtml(probForm.question, false)}
                    />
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
                          onClick={() => wrapInquiryLeadSelection("", "", "▢")}
                          className="px-2 py-0.5 rounded-md bg-indigo-50 hover:bg-indigo-100 text-indigo-800 border border-indigo-200 text-[11px] font-black"
                        >
                          ▭ 둥근 큰빈칸
                        </button>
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

                {/* 본문 텍스트 + 원클릭 색칠/형광펜 도구 */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <label className="text-xs font-black text-slate-700">
                        1. 문제 텍스트 (숫자나 글자를 드래그 선택한 뒤 아래 색칠 버튼을 누르세요)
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
                          title="'□ 안에' 안내문은 유지하고 답안 필기용 □ / \square 만 둥근 큰 빈칸(▢)으로 일괄 변환합니다"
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

                {/* 3. 하단 추가 발문 (question_2 — 여러 줄 입력 가능) */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-black text-slate-700">
                      3. 하단 추가 발문 (question_2, 선택 — 그림 아래에 이어지는 발문이나 풀이·답 필기선을 입력)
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
                          title="현재 하단 발문에 있는 작은 □ / \square 빈칸들을 모두 필기용 둥근 큰 빈칸(▢)으로 한 번에 바꿉니다"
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
                    💡 필기용 큰 빈칸: <code className="px-1 py-0.5 rounded bg-violet-50 text-violet-800 font-bold">▢</code> / 넓은 칸 <code className="px-1 py-0.5 rounded bg-violet-50 text-violet-800 font-bold">[큰빈칸:2]</code> · 각도 기호: <code className="px-1 py-0.5 rounded bg-[#eceaf6] text-[#4c4675] font-bold">[각도]</code> (<code className="px-1 py-0.5 rounded bg-slate-100 text-slate-600">[각도:분홍]</code>, <code className="px-1 py-0.5 rounded bg-slate-100 text-slate-600">[각도:선]</code>) · 인라인 그림 크기 조절: <code className="px-1 py-0.5 rounded bg-fuchsia-50 text-fuchsia-800 font-bold">[미니그림:1.5:URL]</code> · 언더라인 줄: <code className="px-1 py-0.5 rounded bg-slate-100 text-teal-800 font-bold">___</code>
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
                  <label className="block text-xs font-extrabold text-slate-600 mb-1">내용</label>
                  <textarea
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
      </div>
    </div>
  );
}

export default function BoardPreviewPage() {
  const router = useRouter();
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);

  useEffect(() => {
    const role = (localStorage.getItem("logica_instructor_role") || "").toUpperCase();
    const pos = localStorage.getItem("logica_instructor_position") || "";
    const isStrictSuperAdmin =
      role === "SUPER_ADMIN" ||
      pos.includes("최고관리자") ||
      pos.includes("대장");

    if (isStrictSuperAdmin) {
      setIsAuthorized(true);
    } else {
      setIsAuthorized(false);
      alert("⛔ 전자칠판 가로 재배치(임시)는 최고관리자 전용 메뉴입니다.");
      router.replace("/home");
    }
  }, [router]);

  if (!isAuthorized) {
    return (
      <div className="p-10 text-center font-bold text-slate-400">
        {isAuthorized === null ? "접근 권한을 확인하는 중..." : "권한이 없습니다."}
      </div>
    );
  }

  return (
    <Suspense fallback={<div className="p-10 text-center font-bold text-slate-400">가로 칠판 미리보기 로딩 중...</div>}>
      <BoardPreviewInner />
    </Suspense>
  );
}
