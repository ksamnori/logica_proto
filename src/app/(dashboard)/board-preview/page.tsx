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

const NP_VISIBILITY_STORAGE_KEY = "logica_board_np_visibility_v1";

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
      sharedImage: string | null;
      members: Array<{
        prob: PreviewProblem;
        subPrompt: string;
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
      weight: number;
    };

interface LandscapeSlide {
  slideIndex: number;
  totalInPage: number;
  bandLabel: string;
  pageNumber: number;
  units: LogicalUnit[];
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

/**
 * 300dpi 크롭 PNG 이미지를 원본 인디자인 포인트(pt) 비례 크기(기본 1pt ≈ 2.5px, 11pt 본문 ≈ 27px)로
 * 자동 확대 렌더링하되, 구버전 저해상도(96~144dpi) 레거시 이미지가 들어와도 작게 축소되지 않도록 보정하고,
 * 한 슬라이드(16:9) 높이를 넘겨 불필요한 세로 스크롤이 생기지 않도록 maxHeight 를 함께 제어합니다.
 */
function SmartCropImg({
  src,
  scale = 1.0,
  maxHeightVh = 54,
  className = "",
  alt = "",
}: {
  src: string;
  scale?: number;
  maxHeightVh?: number;
  className?: string;
  alt?: string;
}) {
  const [naturalDim, setNaturalDim] = useState<{ w: number; h: number } | null>(null);
  const cleanSrc = getCleanUrl(src);
  const isHiDpiIngest = cleanSrc.includes("/ingest/");

  const targetCssWidth = useMemo(() => {
    if (!naturalDim || naturalDim.w <= 0) return undefined;
    if (isHiDpiIngest) {
      // 300dpi(4.167px/pt) 기준: 0.62 배율이면 그림 속 11pt 글자가 칠판 26~28px 발문과 동일한 실물 비율로 큼직하게 표시됨
      // 단, 수 카드([9][8][4][6])처럼 높이가 얇은 단일 행 조각(naturalH <= 125px)은 가독성을 위해 1.16배 추가 확대
      const thinStripBoost = naturalDim.h > 0 && naturalDim.h <= 125 ? 1.16 : 1.0;
      return Math.round(naturalDim.w * 0.62 * thinStripBoost * scale);
    }
    // 구버전 Colab/수동 크롭(보통 96~144dpi) 레거시 이미지: 0.59를 곱해 축소하지 않고 1.45배 확대해 칠판에서 선명히 보이게 보정
    const tinyLegacyBoost = naturalDim.w < 360 ? 1.75 : 1.42;
    return Math.round(naturalDim.w * tinyLegacyBoost * scale);
  }, [naturalDim, isHiDpiIngest, scale]);

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={cleanSrc}
      alt={alt}
      onLoad={(e) => {
        const w = e.currentTarget.naturalWidth;
        const h = e.currentTarget.naturalHeight;
        if (w > 0 && h > 0) setNaturalDim({ w, h });
      }}
      style={
        targetCssWidth
          ? {
              width: `${targetCssWidth}px`,
              maxWidth: "100%",
              maxHeight: `${maxHeightVh}vh`,
              height: "auto",
              objectFit: "contain",
              objectPosition: "left top",
            }
          : {
              maxWidth: "100%",
              maxHeight: `${maxHeightVh}vh`,
              height: "auto",
              objectFit: "contain",
              objectPosition: "left top",
            }
      }
      className={className}
    />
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
        const disp = c === "□" ? "[[BLANK_1]]" : c;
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

/**
 * 수식($...$) 내부 최상위(중괄호 깊이 0)의 \square 및 \boxed{\phantom{...}} 는 칠판 네모 빈칸 토큰으로 분리하고,
 * 분수(\frac{\square}{5}) 등 중괄호 내부의 \square 는 MathJax가 그릴 수 있도록 \boxed{\phantom{0}} 로 치환
 */
function normalizeMathBlanksBeforeEscape(raw: string): string {
  // 1) 단독 수식 빈칸 및 원형 부등호 빈칸($\bigcirc$, $○$)
  let s = raw.replace(/\$\s*\\boxed\{\\phantom\{([0\s]*)\}\}\s*\$/g, (_m, ph: string) => {
    const len = Math.max(1, Math.min(6, (ph || "").length || 2));
    return `[[BLANK_${len}]]`;
  });
  s = s.replace(/\$\s*\\square\s*\$/g, "[[BLANK_1]]");
  s = s.replace(/\$\s*(?:\\bigcirc|○)\s*\$(?=\s*표)/g, "○");
  s = s.replace(/\$\s*(?:\\bigcirc|○)\s*\$/g, "[[CIRCLE_BLANK]]");

  // 2) 일반 수식($...$) 안에 섞여 있는 \square / \boxed{\phantom{...}} / \bigcirc 처리
  s = s.replace(/\$([^$\n]+)\$/g, (_full, mathBody: string) => {
    if (!mathBody.includes("\\square") && !mathBody.includes("\\boxed") && !mathBody.includes("\\bigcirc") && !mathBody.includes("○")) {
      return `$${mathBody}$`;
    }
    const body = mathBody.replace(/\\bigcirc/g, "○");
    // 중괄호 깊이 추적: 깊이 0 이면 수식을 잠시 닫고 [[BLANK_N]] / [[CIRCLE_BLANK]] 삽입 후 다시 열기, 깊이 >= 1 이면 \boxed{\phantom{0}}
    let depth = 0;
    let buf = "";
    const segments: string[] = [];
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
        if (buf.trim()) segments.push(`$${buf.trim()}$`);
        buf = "";
        segments.push("[[CIRCLE_BLANK]]");
        i++;
        continue;
      }
      if (body.startsWith("\\boxed{\\phantom{", i)) {
        const closePhantom = body.indexOf("}}", i + 16);
        if (closePhantom >= 0) {
          const ph = body.slice(i + 16, closePhantom);
          const len = Math.max(1, Math.min(6, ph.length || 2));
          if (depth === 0) {
            if (buf.trim()) segments.push(`$${buf.trim()}$`);
            buf = "";
            segments.push(`[[BLANK_${len}]]`);
          } else {
            buf += `\\boxed{\\phantom{${ph || "0"}}}`;
          }
          i = closePhantom + 2;
          continue;
        }
      }
      if (body.startsWith("\\square", i) && !/[A-Za-z]/.test(body[i + 7] || "")) {
        if (depth === 0) {
          if (buf.trim()) segments.push(`$${buf.trim()}$`);
          buf = "";
          segments.push("[[BLANK_1]]");
        } else {
          buf += "\\boxed{\\phantom{0}}";
        }
        i += 7;
        continue;
      }
      buf += ch;
      i++;
    }
    if (buf.trim()) segments.push(`$${buf.trim()}$`);
    return segments.join(" ");
  });

  // 수식 바깥에 단독으로 남은 \bigcirc, \square, □ 정리
  s = s
    .replace(/\\bigcirc(?=\s*표)/g, "○")
    .replace(/\\bigcirc/g, "[[CIRCLE_BLANK]]")
    .replace(/\\square\b/g, "[[BLANK_1]]")
    .replace(/□/g, "[[BLANK_1]]");
  return s;
}

/**
 * 깨짐 없는 칠판 전용 수식·빈칸·표·배지 렌더러
 * (반드시 원본 텍스트의 <, > 이스케이프를 먼저 끝낸 뒤 안전한 HTML 태그를 주입하여 <span...> 노출 버그 원천 차단)
 */
function renderBoardMathHtml(raw: string | null | undefined, dark = false): string {
  if (!raw) return "";
  let s = String(raw);

  // 잔여 노이즈 태그, 빈 수식 꼬리($ $), 인라인 일러스트 링크 표기(⟨자_100.ai⟩ 등) 제거
  s = s
    .replace(/\s*\$\s*\$\s*$/g, "")
    .replace(/⟨[^⟩]*⟩/g, " ")
    .replace(/\[도형\]/g, " ")
    .replace(/[◀◁]\s*\|?\s*[▶▷]/g, "□")
    .trim();

  // 1) 빈칸/원기호 정규화 (HTML 태그가 아닌 [[BLANK_N]] 플레이스홀더 사용)
  s = normalizeMathBlanksBeforeEscape(s);

  // 2) \text{한글} 정리 (중첩 포함)
  while (/\\text\s*\{\s*\\text\s*\{/.test(s)) {
    s = s.replace(/\\text\s*\{\s*\\text\s*\{([^{}]+)\}\s*\}/g, "\\text{$1}");
  }
  s = s.replace(/\\text\s*\{([^{}]*[가-힣]+[^{}]*)\}/g, "$1");

  // 3) 원본 부등호(<, >) 안전 이스케이프 (HTML 주입 전!)
  s = s.replace(/&/g, "&amp;").replace(/</g, " &lt; ").replace(/>/g, " &gt; ");

  // 4) [표: ...] 블록을 실제 HTML 표로 변환
  s = replaceBalancedTableBlocks(s, dark);

  // 4-b) 글자 색칠·형광 강조([색칠:...], ==...==, [노랑:...], [빨강:...], [파랑:...], [초록:...]) 변환
  s = applyInlineColorHighlightHtml(s, dark);

  // 5) 줄바꿈 처리
  s = s.replace(/\t/g, " ").replace(/\n/g, "<br/>");

  // 6) 단계/서술형/풀이/답 라벨 배지 변환
  const badgeBase =
    "display:inline-block;vertical-align:middle;padding:1px 9px;margin:0 4px 0 0;border-radius:999px;font-size:0.76em;font-weight:800;line-height:1.45;";
  s = s.replace(
    /\[서술형\]/g,
    `<span style="${badgeBase}background:#059669;color:#ffffff;">서술형</span>`
  );
  s = s.replace(
    /\[(방법\s*\d+|규칙\s*\d+|단계\s*\d+|보기|조건\s*\d*)\]/g,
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
  s = s.replace(
    /(?:<br\/>)?\s*\[(식|풀이|답|이유|설명|방법|특징|규칙|물건|장소|편리한\s*점|같은\s*점|다른\s*점)\]/g,
    (_m, lbl: string) =>
      `<br/><span style="${badgeBase}margin-top:6px;background:${dark ? "#334155" : "#e0e7ff"};color:${dark ? "#e2e8f0" : "#1e3a8a"};">${lbl}</span> `
  );

  // 7) [[BLANK_N]] 플레이스홀더를 실제 초등 교재 스타일 둥근 네모 빈칸으로 치환
  const boxStyle = dark
    ? "display:inline-block;vertical-align:-0.16em;height:1.28em;margin:0 0.14em;border:2.2px solid #94a3b8;border-radius:6px;background:rgba(255,255,255,0.08);"
    : "display:inline-block;vertical-align:-0.16em;height:1.28em;margin:0 0.14em;border:2.2px solid #475569;border-radius:6px;background:#ffffff;box-shadow:inset 0 1px 2px rgba(15,23,42,0.08);";

  s = s.replace(/\[\[BLANK_(\d+)\]\]/g, (_m, nStr: string) => {
    const n = parseInt(nStr, 10) || 1;
    const wEm = n <= 1 ? 1.38 : Math.min(4.8, 1.1 + n * 0.58);
    return `<span style="${boxStyle}min-width:${wEm.toFixed(2)}em;"></span>`;
  });

  const circleStyle = dark
    ? "display:inline-block;vertical-align:-0.17em;width:1.32em;height:1.32em;margin:0 0.14em;border:2.2px solid #94a3b8;border-radius:9999px;background:rgba(255,255,255,0.08);"
    : "display:inline-block;vertical-align:-0.17em;width:1.32em;height:1.32em;margin:0 0.14em;border:2.2px solid #475569;border-radius:9999px;background:#ffffff;box-shadow:inset 0 1px 2px rgba(15,23,42,0.08);";
  s = s.replace(/\[\[CIRCLE_BLANK\]\]/g, `<span style="${circleStyle}"></span>`);

  return s;
}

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
    /[가-힣]{4,}/.test(restParas) &&
    /(?:답하세요|답하시오|구하세요|써넣으세요|봅시다|나타내세요|그리세요|고르세요|찾으세요|\?)\s*$/.test(restParas);
  if (looksLikeInquiryLead && restIsCompleteStem) {
    return { extractedLead: firstPara, restStem: restParas };
  }
  return { extractedLead: null, restStem: trimmed };
}

/** 다중 소문항(예: 1(1),(2) 또는 22(1)~(3))에서 공통 발문과 소문항별 발문을 분리 */
function splitCommonStemAndSubPrompts(members: PreviewProblem[]): {
  extractedSubTopic: string | null;
  commonStem: string;
  subPrompts: string[];
  sharedImage: string | null;
  ownImagesList: string[][];
} {
  const cleanedQuestions = members.map((m) => extractLeadingSubTopicHeader(m?.question || ""));
  const extractedSubTopic = cleanedQuestions.find((c) => Boolean(c.subTopic))?.subTopic || null;

  if (members.length <= 1) {
    const p = members[0];
    const imgs = [p?.image_url, p?.image_2_url].filter(Boolean) as string[];
    const qText = cleanedQuestions[0]?.restText || p?.question || "";
    const sNum = Number(p?.sub_num) || 0;
    if (sNum > 0) {
      const reSingle = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\))`);
      const mSingle = reSingle.exec(qText);
      if (mSingle) {
        const off = mSingle.index + (mSingle[0].length - mSingle[1].length);
        return {
          extractedSubTopic,
          commonStem: qText.slice(0, off).trim(),
          subPrompts: [qText.slice(off).trim()],
          sharedImage: null,
          ownImagesList: [imgs],
        };
      }
    }
    return {
      extractedSubTopic,
      commonStem: qText,
      subPrompts: [""],
      sharedImage: null,
      ownImagesList: [imgs],
    };
  }

  const firstImg = members[0]?.image_url || null;
  const allSameFirstImg = Boolean(firstImg && members.every((m) => m.image_url === firstImg));
  const sharedImage = allSameFirstImg ? firstImg : null;
  const ownImagesList = members.map((m) => {
    const arr = allSameFirstImg ? [m.image_2_url] : [m.image_url, m.image_2_url];
    return arr.filter(Boolean) as string[];
  });

  const texts = cleanedQuestions.map((c) => c.restText);
  const markerIndices: number[] = [];
  for (let idx = 0; idx < members.length; idx++) {
    const m = members[idx];
    const qText = texts[idx];
    const sNum = Number(m.sub_num) || 0;
    if (sNum <= 0) {
      markerIndices.push(-1);
      continue;
    }
    const re = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${sNum}\\s*\\))`);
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
    const allSharePrefix =
      (prefix0.length === 0 || prefix0.length >= 4) &&
      texts.every((qText, i) => qText.slice(0, markerIndices[i]).trim() === prefix0);
    if (allSharePrefix) {
      return {
        extractedSubTopic,
        commonStem: prefix0,
        subPrompts: texts.map((qText, i) => qText.slice(markerIndices[i]).trim()),
        sharedImage,
        ownImagesList,
      };
    }
  }

  const minLen = Math.min(...texts.map((t) => t.length));
  let commonLen = 0;
  while (commonLen < minLen && texts.every((t) => t[commonLen] === texts[0][commonLen])) {
    commonLen++;
  }
  const rawPrefix = texts[0].slice(0, commonLen);
  const lastBreak = Math.max(rawPrefix.lastIndexOf("\n"), rawPrefix.lastIndexOf(". "), rawPrefix.lastIndexOf("? "));
  const safeLen = lastBreak >= 10 ? lastBreak + 1 : commonLen >= 16 ? commonLen : 0;
  if (safeLen > 0) {
    return {
      extractedSubTopic,
      commonStem: texts[0].slice(0, safeLen).trim(),
      subPrompts: texts.map((t, idx) => {
        const rest = t.slice(safeLen).trim();
        return rest || `(${members[idx].sub_num})`;
      }),
      sharedImage,
      ownImagesList,
    };
  }

  return {
    extractedSubTopic,
    commonStem: "",
    subPrompts: texts,
    sharedImage,
    ownImagesList,
  };
}

function bandName(idx: number, total: number): string {
  if (total === 1) return "전체";
  if (total === 2) return idx === 0 ? "상단" : "하단";
  if (total === 3) return idx === 0 ? "상단" : idx === 1 ? "중단" : "하단";
  return `구간 ${idx + 1}`;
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
 * A4 세로 1쪽을 오직 상·하 방향(100% 가로 풀폭)으로만 분할합니다.
 * - 좌·우 세로 2분할/3분할(칼럼 쪼개기)은 어떤 쪽에서도 절대 사용하지 않습니다.
 * - 한 화면 안에서 스크롤을 내려야 다음 문제나 도전 힌트가 나오는 일이 없도록,
 *   그림이 있는 문항·다중 소문항·비문항(개념노트/도전힌트)은 기본 모드(auto_band)에서 각각 독립된 가로 화면 1장씩 배정합니다.
 */
function buildLandscapeSlidesForPage(
  pageNumber: number,
  pageProblems: PreviewProblem[],
  pageNonProblems: PreviewNonProblem[],
  splitMode: SplitMode,
  npVisibility: NpVisibilityMap
): LandscapeSlide[] {
  type StreamEntry =
    | { type: "PROB_RAW_GROUP"; sortOrder: number; qnum: string; members: PreviewProblem[] }
    | { type: "NP_RAW"; sortOrder: number; np: PreviewNonProblem };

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
    if (String(np.block_type || "").toUpperCase() === "LEARNING_GOAL") {
      const relQ = String(np.related_question_number || "").trim();
      if (relQ) {
        const matchedGrp = probGroups.find((g) => g.qnum === relQ);
        if (matchedGrp) return Math.max(1, matchedGrp.sortOrder - 2);
      }
      if (!np.sort_order || np.sort_order >= 900) return 1;
    }
    return np.sort_order || 900;
  };

  const stream: StreamEntry[] = [
    ...probGroups.map((g) => ({ type: "PROB_RAW_GROUP" as const, sortOrder: g.sortOrder, qnum: g.qnum, members: g.members })),
    ...pageNonProblems.map((np) => ({ type: "NP_RAW" as const, sortOrder: resolveNpSortOrder(np), np })),
  ].sort((a, b) => a.sortOrder - b.sortOrder);

  const units: LogicalUnit[] = [];
  let pendingGoal: string | null = null;
  let pendingGoalNp: PreviewNonProblem | null = null;

  const partitionHeaderAndLead = (
    candidates: Array<string | null | undefined>,
    rawCommonStem: string
  ): { subTopicRibbon: string | null; inquiryLead: string | null; cleanCommonStem: string } => {
    const subTopics: string[] = [];
    const proseLeads: string[] = [];
    for (const raw of candidates) {
      const g = String(raw || "").trim();
      if (!g || g === rawCommonStem) continue;
      if (isNumberedSubTopicText(g)) {
        if (!subTopics.includes(g)) subTopics.push(g);
      } else {
        if (!proseLeads.includes(g)) proseLeads.push(g);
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
    if (item.type === "NP_RAW" && item.np.block_type === "LEARNING_GOAL") {
      pendingGoal = pendingGoal ? `${pendingGoal} · ${item.np.content}` : item.np.content;
      pendingGoalNp = item.np;
      continue;
    }

    if (item.type === "NP_RAW") {
      // 개념 노트 등 일반 비문항에는 탐구 학습목표(pendingGoal)를 소모하지 않고 다음 대표 문항으로 넘김
      units.push({
        kind: "NON_PROB_BLOCK",
        id: `np-${item.np.non_problem_id}`,
        np: item.np,
        sortOrder: item.sortOrder,
        goalRibbon: null,
        weight: 1.8,
      });
      continue;
    }

    const allMems = item.members;
    const { extractedSubTopic, commonStem: rawCommonStem, subPrompts, sharedImage, ownImagesList } =
      splitCommonStemAndSubPrompts(allMems);
    const groupPendingGoal = pendingGoal;
    pendingGoal = null;
    pendingGoalNp = null;

    const { subTopicRibbon, inquiryLead, cleanCommonStem } = partitionHeaderAndLead(
      [groupPendingGoal, allMems[0]?.learning_goal, extractedSubTopic],
      rawCommonStem
    );

    // 소문항마다 그림+문장이 함께 있으면(예: p.6 1(1), 1(2) 또는 p.12 확인3(1), (2)) 스크롤이 생기지 않도록 1~2개씩 여유 있게 분리
    const subImgCount = ownImagesList.filter((arr) => arr.length > 0).length;
    const hasLongSubPrompts = subPrompts.some((sp) => sp.replace(/^\(\s*\d+\s*\)\s*/, "").trim().length >= 22);
    const maxSubsPerSlide =
      allMems.length >= 2 && subImgCount >= 2 && (hasLongSubPrompts || Boolean(sharedImage))
        ? 1
        : allMems.length >= 2 && subImgCount >= 2
          ? 2
          : allMems.length >= 4
            ? 2
            : 3;

    for (let s = 0; s < allMems.length; s += maxSubsPerSlide) {
      const sliceMems = allMems.slice(s, s + maxSubsPerSlide);
      const slicePrompts = subPrompts.slice(s, s + maxSubsPerSlide);
      const sliceImgs = ownImagesList.slice(s, s + maxSubsPerSlide);
      const hasAnyImg = Boolean(sharedImage) || sliceImgs.some((arr) => arr.length > 0);
      const weight = sliceMems.length >= 2 ? 1.85 : hasAnyImg ? 1.55 : 0.85;
      const hasSliceSubCards = allMems.length >= 2 || Boolean(slicePrompts[0]);

      units.push({
        kind: "PROB_GROUP",
        id: `pg-${pageNumber}-${item.qnum}-${s}-${sliceMems[0]?.question_id}`,
        qnum: item.qnum,
        corner: sliceMems[0]?.corner_name || sliceMems[0]?.sub_unit || "",
        sortOrder: item.sortOrder + s,
        subTopicRibbon,
        inquiryLead,
        commonStem: cleanCommonStem,
        sharedImage: allMems.length >= 2 ? sharedImage : null,
        members: sliceMems.map((prob, mIdx) => ({
          prob,
          subPrompt: hasSliceSubCards ? slicePrompts[mIdx] : "",
          ownImages: sliceImgs[mIdx] || [],
        })),
        hasAnyImage: hasAnyImg,
        weight,
      });
    }
  }

  if (pendingGoal && pendingGoalNp && npVisibility.LEARNING_GOAL && probGroups.length === 0) {
    units.unshift({
      kind: "NON_PROB_BLOCK",
      id: `np-${pendingGoalNp.non_problem_id}`,
      np: { ...pendingGoalNp, content: pendingGoal },
      sortOrder: 1,
      goalRibbon: null,
      weight: 1.0,
    });
  }

  if (units.length === 0) return [];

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

  // 뷰어 상태
  const [selectedPage, setSelectedPage] = useState<number>(0);
  const [slideCursor, setSlideCursor] = useState<number>(0);
  const [splitMode, setSplitMode] = useState<SplitMode>("auto_band");
  const [imgScale, setImgScale] = useState<number>(1.15);
  const [themeKey, setThemeKey] = useState<SeriesThemeKey>("PRO");
  const [conceptViewMode, setConceptViewMode] = useState<ConceptViewMode>("card_image");
  const [showAnswers, setShowAnswers] = useState<boolean>(false);
  const [npVisibility, setNpVisibility] = useState<NpVisibilityMap>(DEFAULT_NP_VISIBILITY);
  const [cutProblems, setCutProblems] = useState<PreviewProblem[]>([]);
  const [qCutDrawerOpen, setQCutDrawerOpen] = useState<boolean>(false);
  const [hiddenDrawerOpen, setHiddenDrawerOpen] = useState<boolean>(false);
  const [actionBusy, setActionBusy] = useState<boolean>(false);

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
    question: string;
    question_2: string;
    answer: string;
    explanation: string;
    difficulty: string;
    visual_desc: string;
    image_url: string;
    image_2_url: string;
  }>({
    question: "",
    question_2: "",
    answer: "",
    explanation: "",
    difficulty: "중",
    visual_desc: "",
    image_url: "",
    image_2_url: "",
  });
  const [editingNp, setEditingNp] = useState<PreviewNonProblem | null>(null);
  const [npForm, setNpForm] = useState<{
    title: string;
    content: string;
    card_image_url: string;
  }>({ title: "", content: "", card_image_url: "" });
  const [editSaving, setEditSaving] = useState(false);
  const [editUploadingSlot, setEditUploadingSlot] = useState<"" | "img1" | "img2" | "np">("");
  const questionTextareaRef = useRef<HTMLTextAreaElement | null>(null);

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
          setNpVisibility((prev) => ({ ...prev, ...parsed }));
        }
      }
    } catch {
      /* ignore */
    }
    if (!document.getElementById("MathJax-script") && !mathJaxLoadedRef.current) {
      mathJaxLoadedRef.current = true;
      (window as any).MathJax = {
        tex: {
          inlineMath: [
            ["$", "$"],
            ["\\(", "\\)"],
          ],
          displayMath: [
            ["$$", "$$"],
            ["\\[", "\\]"],
          ],
        },
        startup: { typeset: false },
      };
      const script = document.createElement("script");
      script.id = "MathJax-script";
      script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-chtml.js";
      script.async = true;
      document.head.appendChild(script);
    }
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
          setSelectedSourceKey(`batch:${initBatchId}`);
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
    for (const np of nonProblems) {
      if (np.is_hidden) continue;
      const cat = classifyNonProblemCategory(np);
      map[cat] = (map[cat] || 0) + 1;
    }
    const subTopics = new Set<string>();
    const proseGoals = new Set<string>();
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
    map.LEARNING_GOAL += proseGoals.size;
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

  const pageProblems = useMemo(
    () => problems.filter((p) => p.page_number === selectedPage),
    [problems, selectedPage]
  );
  const pageNonProblems = useMemo(
    () => visibleNonProblems.filter((n) => n.page_number === selectedPage),
    [visibleNonProblems, selectedPage]
  );

  const slides = useMemo(
    () => buildLandscapeSlidesForPage(selectedPage, pageProblems, pageNonProblems, splitMode, npVisibility),
    [selectedPage, pageProblems, pageNonProblems, splitMode, npVisibility]
  );

  const safeSlideIdx = Math.min(Math.max(0, slideCursor), Math.max(0, slides.length - 1));
  const currentSlide = slides[safeSlideIdx] || null;
  const currentSlideKey = `${selectedSourceKey}|p${selectedPage}|s${safeSlideIdx}|${splitMode}`;

  useEffect(() => {
    const timer = setTimeout(() => {
      const mj = (window as any).MathJax;
      const stage = document.getElementById("board-preview-stage");
      if (mj?.typesetPromise && stage) {
        mj.typesetClear?.([stage]);
        mj.typesetPromise([stage]).catch(() => {});
      }
    }, 60);
    return () => clearTimeout(timer);
  }, [currentSlide, showAnswers, conceptViewMode, projectedTwin, themeKey]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (["INPUT", "SELECT", "TEXTAREA"].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        if (safeSlideIdx + 1 < slides.length) setSlideCursor(safeSlideIdx + 1);
        else {
          const pIdx = pages.indexOf(selectedPage);
          if (pIdx >= 0 && pIdx + 1 < pages.length) {
            setSelectedPage(pages[pIdx + 1]);
            setSlideCursor(0);
          }
        }
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        if (safeSlideIdx > 0) setSlideCursor(safeSlideIdx - 1);
        else {
          const pIdx = pages.indexOf(selectedPage);
          if (pIdx > 0) {
            setSelectedPage(pages[pIdx - 1]);
            setSlideCursor(0);
          }
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [safeSlideIdx, slides.length, pages, selectedPage]);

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
          questionId: baseProb.question_id,
          originalQuestion: baseProb.question,
          visualDesc: baseProb.visual_desc || "",
          originalAnswer: baseProb.answer || "",
          originalExplanation: baseProb.explanation || baseProb.solution || "",
          taxonomyName: baseProb.taxonomy_name || baseProb.sub_unit || baseProb.major_unit || "초등 수학",
          problemType: baseProb.problem_type || "SUBJECTIVE",
          twinCount: aiTwinType === "TWIN" ? 1 : 0,
          similarCount: aiTwinType === "SIMILAR" ? 1 : 0,
          targetDifficulty: aiTwinDiff,
        }),
      });
      const json = await res.json();
      const generated = Array.isArray(json?.twins) ? json.twins[0] : Array.isArray(json?.questions) ? json.questions[0] : null;
      if (!res.ok || !generated) {
        alert(json?.error || "AI 문항 생성에 실패했습니다.");
        return;
      }
      setProjectedTwin({
        ...generated,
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
    setEditingProb(
      subTopic && !prob.learning_goal
        ? { ...prob, learning_goal: subTopic }
        : prob
    );
    setProbForm({
      question: restText || prob.question || "",
      question_2: prob.question_2 || "",
      answer: prob.answer || "",
      explanation: prob.explanation || prob.solution || "",
      difficulty: prob.difficulty || "중",
      visual_desc: prob.visual_desc || "",
      image_url: prob.image_url || "",
      image_2_url: prob.image_2_url || "",
    });
  };

  const openNonProblemEditor = (np: PreviewNonProblem) => {
    setEditingProb(null);
    setEditingNp(np);
    setNpForm({
      title: np.title || "",
      content: np.content || "",
      card_image_url: np.card_image_url || np.image_url || "",
    });
  };

  const wrapQuestionSelection = (openTag: string, closeTag: string, fallbackInner = "5") => {
    const el = questionTextareaRef.current;
    const val = probForm.question;
    if (!el) {
      setProbForm((prev) => ({ ...prev, question: `${prev.question}${openTag}${fallbackInner}${closeTag}` }));
      return;
    }
    const start = el.selectionStart ?? val.length;
    const end = el.selectionEnd ?? val.length;
    const selected = val.slice(start, end) || fallbackInner;
    const nextVal = `${val.slice(0, start)}${openTag}${selected}${closeTag}${val.slice(end)}`;
    setProbForm((prev) => ({ ...prev, question: nextVal }));
    setTimeout(() => {
      el.focus();
      const cursor = start + openTag.length + selected.length + closeTag.length;
      el.setSelectionRange(cursor, cursor);
    }, 10);
  };

  const clearColorHighlightInSelection = () => {
    const el = questionTextareaRef.current;
    const val = probForm.question;
    const stripTags = (s: string) =>
      s
        .replace(/\[(?:색칠|주황|노랑|빨강|파랑|초록):([^\[\]\n]+)\]/g, "$1")
        .replace(/==([^=\n]+)==/g, "$1");

    if (!el || el.selectionStart === el.selectionEnd) {
      setProbForm((prev) => ({ ...prev, question: stripTags(prev.question) }));
      return;
    }
    const start = el.selectionStart;
    const end = el.selectionEnd;
    const cleaned = stripTags(val.slice(start, end));
    setProbForm((prev) => ({ ...prev, question: `${val.slice(0, start)}${cleaned}${val.slice(end)}` }));
  };

  const moveDuplicateSubTextToVisualDesc = () => {
    if (!editingProb) return;
    const sNum = Number(editingProb.sub_num) || 0;
    const qVal = probForm.question;
    if (sNum > 0) {
      const re = new RegExp(`(\\(\\s*${sNum}\\s*\\))([\\s\\S]*)$`);
      const m = re.exec(qVal);
      if (m && m[2] && m[2].trim()) {
        const moved = m[2].trim();
        const trimmedQ = `${qVal.slice(0, m.index)}${m[1]}`.trim();
        const nextVd = probForm.visual_desc
          ? probForm.visual_desc.includes(moved)
            ? probForm.visual_desc
            : `${probForm.visual_desc}\n(${sNum}) ${moved}`
          : `(${sNum}) ${moved}`;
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
        setProbForm((prev) => ({ ...prev, image_url: json.publicUrl }));
      } else if (slot === "img2") {
        setProbForm((prev) => ({ ...prev, image_2_url: json.publicUrl }));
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

  const saveProblemEdit = async () => {
    if (!editingProb) return;
    setEditSaving(true);
    try {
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
          question: probForm.question,
          question_2: probForm.question_2 || null,
          answer: probForm.answer || null,
          explanation: probForm.explanation || null,
          difficulty: probForm.difficulty || "중",
          visual_desc: probForm.visual_desc || null,
          image_url: probForm.image_url.trim() || null,
          image_2_url: probForm.image_2_url.trim() || null,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "문항 저장 실패");
      }

      const nextQid = String(json.question_id || editingProb.question_id);
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === editingProb.question_id
            ? {
                ...p,
                question_id: nextQid,
                question: probForm.question,
                question_2: probForm.question_2.trim() || null,
                answer: probForm.answer.trim() || null,
                explanation: probForm.explanation.trim() || null,
                difficulty: probForm.difficulty || "중",
                visual_desc: probForm.visual_desc.trim() || null,
                image_url: probForm.image_url.trim() || null,
                image_2_url: probForm.image_2_url.trim() || null,
              }
            : p
        )
      );
      setEditingProb(null);
    } catch (e: any) {
      alert(e?.message || "문항 저장 중 오류");
    } finally {
      setEditSaving(false);
    }
  };

  const saveNonProblemEdit = async () => {
    if (!editingNp) return;
    setEditSaving(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_non_problem",
          non_problem_id: editingNp.non_problem_id,
          batch_id: sourceMeta?.batch_id || null,
          title: npForm.title.trim() || null,
          content: npForm.content,
          card_image_url: npForm.card_image_url.trim() || null,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "비문항 저장 실패");
      }
      setNonProblems((prev) =>
        prev.map((n) =>
          n.non_problem_id === editingNp.non_problem_id
            ? {
                ...n,
                title: npForm.title.trim() || null,
                content: npForm.content,
                card_image_url: npForm.card_image_url.trim() || null,
                image_url: npForm.card_image_url.trim() || null,
              }
            : n
        )
      );
      setEditingNp(null);
    } catch (e: any) {
      alert(e?.message || "비문항 저장 중 오류");
    } finally {
      setEditSaving(false);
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
        setProblems((prev) => prev.filter((p) => !targetIds.has(p.question_id)));
        setCutProblems((prev) => {
          const existingIds = new Set(prev.map((x) => x.question_id));
          return [...prev, ...targetProbs.filter((p) => !existingIds.has(p.question_id))];
        });
        if (editingProb && targetIds.has(editingProb.question_id)) {
          setEditingProb(null);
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
        <div className="rounded-xl bg-slate-800/95 border border-slate-700 px-3.5 py-2.5 flex flex-wrap items-center gap-2.5">
          <div className="flex items-center gap-2">
            <span className="text-base font-black text-white">🖥️ 전자칠판 상하분할 가로 프리뷰</span>
            <span className="text-[11px] px-2 py-0.5 rounded-full bg-amber-400/20 text-amber-300 font-bold border border-amber-400/30">
              A4 상·중·하 분할 풀폭
            </span>
          </div>

          <select
            className="bg-slate-900 border border-slate-600 rounded-lg px-2.5 py-1.5 text-xs font-bold text-slate-100 max-w-[320px]"
            value={selectedSourceKey}
            onChange={(e) => setSelectedSourceKey(e.target.value)}
          >
            {books.length > 0 && (
              <optgroup label="📚 DB 적재 교재 (question_db + question_db_n)">
                {books.map((b) => {
                  const k = b.book_id ? `book:${b.book_id}` : `name:${b.title}`;
                  const tag =
                    b.edition_status === "DRAFT"
                      ? "[초안] "
                      : b.edition_status === "PUBLISHED"
                        ? "[출간] "
                        : "";
                  return (
                    <option key={k} value={k}>
                      {tag}
                      {b.title}
                    </option>
                  );
                })}
              </optgroup>
            )}
            {batches.length > 0 && (
              <optgroup label="📥 원고 검수 대기실 배치 (반영 전 미리보기)">
                {batches.map((bt) => (
                  <option key={`batch:${bt.batch_id}`} value={`batch:${bt.batch_id}`}>
                    [{bt.status === "APPLIED" ? "반영됨" : "검수대기"}] {bt.label} · 문항 {bt.problems_total} / 비문항 {bt.non_problems_total}
                  </option>
                ))}
              </optgroup>
            )}
          </select>

          <button
            type="button"
            disabled={loading || !selectedSourceKey}
            onClick={() => loadSourceData(selectedSourceKey, true)}
            className="px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-200 disabled:opacity-40"
            title="DB의 최신 수정 내역(이미지·텍스트)을 현재 페이지 위치를 유지한 채 새로 불러옵니다."
          >
            🔄 새로고침
          </button>

          {/* 쪽 선택 */}
          <div className="flex items-center gap-1 bg-slate-900 rounded-lg border border-slate-700 px-1.5 py-1">
            <button
              type="button"
              className="px-2 py-0.5 text-xs font-bold rounded hover:bg-slate-800 disabled:opacity-30"
              disabled={pages.indexOf(selectedPage) <= 0}
              onClick={() => {
                const idx = pages.indexOf(selectedPage);
                if (idx > 0) {
                  setSelectedPage(pages[idx - 1]);
                  setSlideCursor(0);
                }
              }}
            >
              ◀ 이전 쪽
            </button>
            <select
              className="bg-transparent text-xs font-extrabold text-sky-300 px-1.5 py-0.5"
              value={selectedPage}
              onChange={(e) => {
                setSelectedPage(Number(e.target.value));
                setSlideCursor(0);
              }}
            >
              {pages.map((pg) => (
                <option key={pg} value={pg} className="bg-slate-900 text-white">
                  교재 {pg}쪽
                </option>
              ))}
            </select>
            <button
              type="button"
              className="px-2 py-0.5 text-xs font-bold rounded hover:bg-slate-800 disabled:opacity-30"
              disabled={pages.indexOf(selectedPage) < 0 || pages.indexOf(selectedPage) >= pages.length - 1}
              onClick={() => {
                const idx = pages.indexOf(selectedPage);
                if (idx >= 0 && idx + 1 < pages.length) {
                  setSelectedPage(pages[idx + 1]);
                  setSlideCursor(0);
                }
              }}
            >
              다음 쪽 ▶
            </button>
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
          </div>

          {/* 크롭 그림 배율 */}
          <div className="flex items-center gap-1 bg-slate-900 rounded-lg border border-slate-700 p-1 text-[11px] font-bold">
            {(
              [
                [0.95, "그림 기본"],
                [1.15, "그림 크게"],
                [1.35, "그림 최대"],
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

        {errorMsg && (
          <div className="rounded-xl bg-rose-950/70 border border-rose-700 px-4 py-3 text-sm font-bold text-rose-200">
            ❌ {errorMsg}
          </div>
        )}

        {/* 메인 16:9 전자칠판 스테이지 */}
        <div
          id="board-preview-stage"
          className={`relative w-full aspect-[16/9] max-h-[82vh] mx-auto rounded-2xl overflow-hidden shadow-2xl border border-slate-700 flex flex-col select-none ${theme.stageBg}`}
        >
          {/* 칠판 상단 헤더 바 */}
          <header className={`relative z-30 px-5 py-2.5 flex items-center justify-between gap-3 shrink-0 shadow-md ${theme.headerBg} ${theme.headerText}`}>
            <div className="flex items-center gap-2.5">
              {/* 좌상단 단축 버튼 -> 해당 페이지의 문제 번호 리스트 -> 쌍둥이/유사 선택 */}
              <div className="relative">
                <button
                  type="button"
                  onClick={() => setQMenuOpen((o) => !o)}
                  className="px-3 py-1.5 rounded-xl bg-white/15 hover:bg-white/25 backdrop-blur-xs border border-white/25 text-xs font-black flex items-center gap-1.5 shadow-xs"
                >
                  <span>➕ 추가 문제</span>
                  <span className="px-1.5 py-0.5 rounded-full bg-white/20 text-[11px]">{pageProblems.length}</span>
                </button>

                {qMenuOpen && (
                  <div className="absolute left-0 top-11 w-[420px] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 p-3 z-50">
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

              <div className="h-5 w-px bg-white/20" />
              <div>
                <div className="text-xs font-extrabold opacity-90">
                  {sourceMeta?.title || "교재 선택"} {pageMajorUnit ? `· ${pageMajorUnit}` : ""}
                </div>
                <div className="text-sm font-black tracking-tight">
                  p.{selectedPage} · {pageCornerTitle}
                </div>
              </div>
            </div>

            {/* 중앙: A4 상·중·하 구간 탭 */}
            <div className="flex items-center gap-1.5 bg-black/20 px-2 py-1 rounded-full border border-white/15">
              {slides.map((sl, idx) => (
                <button
                  key={sl.slideIndex}
                  type="button"
                  onClick={() => setSlideCursor(idx)}
                  className={`px-3 py-1 rounded-full text-xs font-black transition ${
                    idx === safeSlideIdx ? "bg-white text-slate-900 shadow-xs" : "text-white/80 hover:text-white"
                  }`}
                >
                  {sl.bandLabel} ({sl.slideIndex}/{sl.totalInPage})
                </button>
              ))}
            </div>

            {/* 우상단: 정답 토글 + 학생 실시간 채점 메뉴 */}
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowAnswers((v) => !v)}
                className={`px-3 py-1.5 rounded-xl text-xs font-black border transition ${
                  showAnswers ? "bg-amber-400 text-slate-950 border-amber-300" : "bg-white/15 border-white/25 hover:bg-white/25"
                }`}
              >
                {showAnswers ? "🙈 정답 숨기기" : "👁️ 정답·풀이"}
              </button>
              <button
                type="button"
                onClick={() => setStudentDrawerOpen((v) => !v)}
                className={`px-3 py-1.5 rounded-xl text-xs font-black border transition ${
                  studentDrawerOpen ? "bg-emerald-400 text-slate-950 border-emerald-300" : "bg-white/15 border-white/25 hover:bg-white/25"
                }`}
              >
                👥 학생 채점
              </button>
            </div>
          </header>

          {/* 칠판 본문 영역: A4를 상하로 자른 풀폭 가로 슬라이드 (세로 3열 분할 금지!) */}
          <div className="relative flex-1 min-h-0 px-7 py-5 overflow-y-auto custom-scroll">
            {loading && (
              <div className="h-full flex items-center justify-center text-base font-bold text-slate-400">
                교재 페이지를 상·중·하 가로 화면으로 분할하고 있습니다...
              </div>
            )}

            {!loading && !currentSlide && (
              <div className="h-full flex flex-col items-center justify-center text-slate-400 gap-2">
                <div className="text-lg font-black">표시할 문항이 없습니다.</div>
                <div className="text-xs">상단에서 DB 적재 교재 또는 검수 대기 배치를 선택해 주세요.</div>
              </div>
            )}

            {!loading && currentSlide && (
              <div className="min-h-full flex flex-col gap-5">
                {currentSlide.units.map((unit) => {
                  // 1) 비문항(question_db_n: 개념 노트 / 풀이 팁 등) 풀폭 카드
                  if (unit.kind === "NON_PROB_BLOCK") {
                    const np = unit.np;
                    const typeLbl = NP_TYPE_LABEL[np.block_type] || np.block_type;
                    const cardImg = np.card_image_url || np.image_url;
                    const useImageCard = conceptViewMode === "card_image" && Boolean(cardImg);

                    return (
                      <div
                        key={unit.id}
                        className={`flex-1 rounded-2xl border-2 px-7 py-5 flex flex-col shadow-xs ${theme.conceptBg} ${theme.conceptBorder}`}
                      >
                        {unit.goalRibbon && (
                          <div className="mb-3 px-3.5 py-1.5 rounded-xl bg-white/85 border border-sky-200 text-sm font-extrabold text-sky-900 w-fit">
                            🎯 {unit.goalRibbon}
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

                        {useImageCard ? (
                          <div className="flex-1 flex items-center justify-start bg-white rounded-xl p-4 border border-sky-100 overflow-x-auto">
                            <SmartCropImg src={String(cardImg)} scale={imgScale} alt={typeLbl} />
                          </div>
                        ) : (
                          <div className="flex-1 flex flex-col justify-between gap-4">
                            <div
                              className={`text-[24px] leading-[1.72] font-semibold tracking-tight ${theme.bodyText}`}
                              dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(np.content, isDark) }}
                            />
                            {cardImg && np.block_type !== "CONCEPT_NOTE" && (
                              <div className="mt-2">
                                <SmartCropImg
                                  src={String(cardImg)}
                                  scale={imgScale}
                                  className="rounded-xl border bg-white p-2"
                                />
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  }

                  // 2) 문항(단일 문항 또는 다중 소문항 묶음) — A4 상/중/하 구간 그대로 100% 풀폭 배치!
                  const isCheckProb = unit.qnum.includes("확인") || unit.qnum.includes("도전");
                  const isMultiSub = unit.members.length >= 2;
                  const hasSubCards = isMultiSub || Boolean(unit.members[0]?.subPrompt);
                  const firstProb = unit.members[0]?.prob;

                  return (
                    <div
                      key={unit.id}
                      className={`flex-1 rounded-2xl border px-7 py-6 shadow-xs flex flex-col justify-between ${theme.cardBg} ${theme.cardBorder}`}
                    >
                      <div className="space-y-4">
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

                        {/* 상단: 번호 배지 + 원본 교재 스타일 파란 대표 탐구문(첫 줄) + 검은색 공통 발문(둘째 줄) */}
                        <div className="flex items-start gap-3.5">
                          <span
                            className={`shrink-0 mt-0.5 px-4 py-1 rounded-xl text-xl font-black shadow-xs ${
                              isCheckProb ? theme.checkBadgeBg : `${theme.badgeBg} ${theme.badgeText}`
                            }`}
                          >
                            {unit.qnum}
                            {!hasSubCards && firstProb?.sub_num ? `(${firstProb.sub_num})` : ""}
                          </span>

                          <div className="flex-1 min-w-0 space-y-2.5">
                            {unit.inquiryLead && (
                              <div
                                className={`text-[24px] leading-[1.62] font-extrabold tracking-tight ${
                                  isDark ? "text-sky-300" : "text-[#1a56db]"
                                }`}
                                dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(unit.inquiryLead, isDark) }}
                              />
                            )}

                            {unit.commonStem && (
                              <div
                                className={`text-[24.5px] leading-[1.65] font-bold tracking-tight ${theme.bodyText}`}
                                dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(unit.commonStem, isDark) }}
                              />
                            )}

                            {/* 공통 발문 그림(예: 22번의 공통 수식 카드, 단일 문항의 큰 표/도형) */}
                            {unit.sharedImage && (
                              <div className="pt-1">
                                <SmartCropImg
                                  src={unit.sharedImage}
                                  scale={imgScale}
                                  className="rounded-xl bg-white p-2.5 border border-slate-200/90"
                                />
                              </div>
                            )}

                            {!isMultiSub && !unit.members[0]?.subPrompt && firstProb && (
                              <>
                                {unit.members[0].ownImages.length > 0 && (
                                  <div className="pt-2 flex flex-wrap items-start gap-4">
                                    {unit.members[0].ownImages.map((u) => (
                                      <SmartCropImg
                                        key={u}
                                        src={u}
                                        scale={imgScale}
                                        className="rounded-xl bg-white p-3 border border-slate-200/90"
                                      />
                                    ))}
                                  </div>
                                )}

                                {firstProb.question_2 && (
                                  <div
                                    className={`text-[23px] leading-[1.65] font-semibold ${theme.bodyText}`}
                                    dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(firstProb.question_2, isDark) }}
                                  />
                                )}

                                {Array.isArray(firstProb.options) && firstProb.options.length > 0 && (
                                  <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5 pt-2 max-w-4xl">
                                    {firstProb.options.map((opt: any, oIdx: number) => (
                                      <div
                                        key={oIdx}
                                        className={`px-4 py-2 rounded-xl border text-[21px] font-semibold ${
                                          isDark ? "border-slate-700 bg-slate-800" : "border-slate-200 bg-slate-50"
                                        } ${theme.bodyText}`}
                                        dangerouslySetInnerHTML={{
                                          __html: `${"①②③④⑤"[oIdx] || `${oIdx + 1}.`} ${renderBoardMathHtml(
                                            typeof opt === "string" ? opt : opt?.text || JSON.stringify(opt),
                                            isDark
                                          )}`,
                                        }}
                                      />
                                    ))}
                                  </div>
                                )}
                              </>
                            )}
                          </div>

                          <div className="shrink-0 flex items-center gap-1.5">
                            <span className="text-xs px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 font-bold">
                              난이도 {firstProb?.difficulty || "중"}
                            </span>
                            {firstProb && !isMultiSub && !unit.members[0]?.subPrompt && (
                              <>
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

                        {/* 소문항 배치((1), (2), (3)) — 풀폭 상하 배치로 가로로 긴 그림도 축소 없이 큼직하게 표시 (단일 슬라이스 소문항도 공통발문 + 소문항 구분 유지) */}
                        {(isMultiSub || Boolean(unit.members[0]?.subPrompt)) && (
                          <div className="space-y-4 pt-2 pl-2">
                            {unit.members.map(({ prob, subPrompt, ownImages }) => {
                              if (!isMultiSub && !subPrompt) return null;
                              const onlySubMarker = /^\(\s*\d+\s*\)$/.test(subPrompt.trim());
                              return (
                                <div
                                  key={prob.question_id}
                                  className={`relative rounded-2xl border px-5 py-4 space-y-3 ${
                                    isDark ? "bg-slate-800/70 border-slate-700" : "bg-slate-50/70 border-slate-200/80"
                                  }`}
                                >
                                  <div className="flex items-start justify-between gap-3">
                                    <div className="flex-1 min-w-0 space-y-3">
                                      {(!onlySubMarker || ownImages.length === 0) && subPrompt && (
                                        <div
                                          className={`text-[23px] leading-[1.62] font-bold ${theme.bodyText}`}
                                          dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(subPrompt, isDark) }}
                                        />
                                      )}
                                      {ownImages.length > 0 && (
                                        <div className="flex flex-wrap items-start gap-4 pt-1">
                                          {ownImages.map((u) => (
                                            <SmartCropImg
                                              key={u}
                                              src={u}
                                              scale={imgScale}
                                              className="rounded-xl bg-white p-2.5 border border-slate-200"
                                            />
                                          ))}
                                        </div>
                                      )}
                                      {prob.question_2 && (
                                        <div
                                          className={`text-[22px] leading-[1.65] font-semibold whitespace-pre-line ${theme.bodyText}`}
                                          dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(prob.question_2, isDark) }}
                                        />
                                      )}
                                    </div>
                                    <div className="shrink-0 flex items-center gap-1.5">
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
                                  {showAnswers && (prob.answer || prob.explanation) && (
                                    <div className="pt-2.5 border-t border-amber-300/60 text-base font-bold text-amber-700 dark:text-amber-300">
                                      <span>정답: </span>
                                      <span dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(prob.answer, isDark) }} />
                                      {prob.explanation && (
                                        <div
                                          className="mt-1 text-sm font-medium opacity-90"
                                          dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(prob.explanation, isDark) }}
                                        />
                                      )}
                                    </div>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>

                      {!isMultiSub && !unit.members[0]?.subPrompt && showAnswers && firstProb && (firstProb.answer || firstProb.explanation) && (
                        <div className="mt-4 pt-3 border-t border-amber-200 text-lg font-bold text-amber-700 dark:text-amber-300">
                          정답: <span dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(firstProb.answer, isDark) }} />
                          {(firstProb.explanation || firstProb.step_3_process) && (
                            <div
                              className="mt-1 text-sm font-medium text-slate-600 dark:text-slate-300"
                              dangerouslySetInnerHTML={{
                                __html: renderBoardMathHtml(firstProb.explanation || firstProb.step_3_process, isDark),
                              }}
                            />
                          )}
                        </div>
                      )}
                    </div>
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
                  <div
                    className="text-[25px] leading-[1.7] font-bold text-slate-800"
                    dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(projectedTwin.question, false) }}
                  />
                  {projectedTwin.svg && (
                    <div
                      className="max-w-lg rounded-xl border p-3 bg-slate-50"
                      dangerouslySetInnerHTML={{ __html: String(projectedTwin.svg) }}
                    />
                  )}
                  {[projectedTwin.image_url, projectedTwin.image_2_url].filter(Boolean).map((u: string) => (
                    <SmartCropImg key={u} src={u} scale={imgScale} className="rounded-xl border bg-white p-2.5" />
                  ))}
                  {projectedTwin.question_2 && (
                    <div
                      className="text-[23px] leading-[1.65] font-semibold text-slate-800"
                      dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(projectedTwin.question_2, false) }}
                    />
                  )}
                </div>
                <div className="col-span-4 rounded-2xl border-2 border-dashed border-slate-200 bg-slate-50/60 p-4 flex flex-col justify-between">
                  <span className="text-xs font-bold text-slate-400">✍️ 학생 풀이 / 선생님 판서 공간</span>
                  {showAnswers && projectedTwin.answer && (
                    <div className="rounded-xl bg-amber-50 border border-amber-200 p-3">
                      <div className="text-base font-black text-amber-800">
                        정답: <span dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(projectedTwin.answer, false) }} />
                      </div>
                      {projectedTwin.explanation && (
                        <div
                          className="mt-1 text-xs text-slate-700"
                          dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(projectedTwin.explanation, false) }}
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

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={safeSlideIdx <= 0 && pages.indexOf(selectedPage) <= 0}
                onClick={() => {
                  if (safeSlideIdx > 0) setSlideCursor(safeSlideIdx - 1);
                  else {
                    const pIdx = pages.indexOf(selectedPage);
                    if (pIdx > 0) {
                      setSelectedPage(pages[pIdx - 1]);
                      setSlideCursor(0);
                    }
                  }
                }}
                className="px-3.5 py-1 rounded-xl bg-white/15 hover:bg-white/25 text-xs font-black disabled:opacity-30"
              >
                ▲ 이전 구간
              </button>
              <span className="text-xs font-extrabold text-sky-300 min-w-[140px] text-center">
                {selectedPage}쪽 · {currentSlide ? `${currentSlide.bandLabel} (${currentSlide.slideIndex}/${currentSlide.totalInPage})` : "-"}
              </span>
              <button
                type="button"
                disabled={
                  safeSlideIdx + 1 >= slides.length &&
                  (pages.indexOf(selectedPage) < 0 || pages.indexOf(selectedPage) >= pages.length - 1)
                }
                onClick={() => {
                  if (safeSlideIdx + 1 < slides.length) setSlideCursor(safeSlideIdx + 1);
                  else {
                    const pIdx = pages.indexOf(selectedPage);
                    if (pIdx >= 0 && pIdx + 1 < pages.length) {
                      setSelectedPage(pages[pIdx + 1]);
                      setSlideCursor(0);
                    }
                  }
                }}
                className="px-3.5 py-1 rounded-xl bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-black disabled:opacity-30"
              >
                다음 구간 ▼
              </button>
            </div>
          </footer>
        </div>

        {/* 전자칠판 내 문항 즉시 수정 모달 */}
        {editingProb && (
          <div
            onPaste={(e) => handleModalPaste(e, "img1")}
            className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-4"
          >
            <div className="w-full max-w-4xl max-h-[92vh] rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
              <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between gap-3">
                <div className="flex items-center gap-2.5 flex-wrap">
                  <span className="px-2.5 py-1 rounded-lg bg-amber-400 text-slate-950 text-xs font-black">
                    p.{editingProb.page_number} · {editingProb.question_number}
                    {editingProb.sub_num ? `(${editingProb.sub_num})` : ""}
                  </span>
                  {editingProb.learning_goal && (
                    <span className="px-2.5 py-1 rounded-full bg-[#8ca7b5] text-white text-xs font-extrabold">
                      {editingProb.learning_goal}
                    </span>
                  )}
                  <span className="text-sm font-black">전자칠판 문항 즉시 수정</span>
                  <span className="text-[11px] text-slate-300">
                    (글자 드래그 후 색칠 버튼 클릭 또는 스크린샷 Ctrl+V 붙여넣기 가능)
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => setEditingProb(null)}
                  className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-bold"
                >
                  ✕ 닫기
                </button>
              </div>

              <div className="flex-1 overflow-y-auto p-5 space-y-4">
                {/* 실시간 칠판 렌더링 미리보기 */}
                <div className="rounded-2xl border-2 border-indigo-200 bg-[#f4f7fb] p-4 space-y-2.5">
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-black text-indigo-700">🖥️ 칠판 실시간 표시 미리보기</span>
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
                    {editingProb.learning_goal && !isNumberedSubTopicText(editingProb.learning_goal) && (
                      <div
                        className="text-[20px] leading-[1.58] font-extrabold text-[#1a56db]"
                        dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(editingProb.learning_goal, false) }}
                      />
                    )}
                    <div
                      className="text-[21px] leading-[1.6] font-bold text-slate-800"
                      dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(probForm.question, false) }}
                    />
                  </div>
                  {(probForm.image_url || probForm.image_2_url) && (
                    <div className="flex flex-wrap items-start gap-3 bg-white rounded-xl p-3 border border-slate-200">
                      {[probForm.image_url, probForm.image_2_url].filter(Boolean).map((u) => (
                        <SmartCropImg key={u} src={u} scale={0.95} maxHeightVh={28} className="rounded-lg border p-1.5" />
                      ))}
                    </div>
                  )}
                  {probForm.question_2.trim() && (
                    <div
                      className="text-[19px] leading-[1.62] font-semibold text-slate-800 bg-white rounded-xl p-3.5 border border-indigo-200"
                      dangerouslySetInnerHTML={{ __html: renderBoardMathHtml(probForm.question_2, false) }}
                    />
                  )}
                </div>

                {/* 본문 텍스트 + 원클릭 색칠/형광펜 도구 */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-black text-slate-700">
                      1. 문제 텍스트 (숫자나 글자를 드래그 선택한 뒤 아래 색칠 버튼을 누르세요)
                    </label>
                    <div className="flex flex-wrap items-center gap-1">
                      <button
                        type="button"
                        onClick={() => wrapQuestionSelection("[색칠:", "]")}
                        className="px-2.5 py-1 rounded-lg bg-orange-100 hover:bg-orange-200 text-orange-900 border border-orange-300 text-xs font-black"
                        title="선택한 글자에 원본 교재와 같은 주황색 색칠 박스를 입힙니다 ([색칠:5])"
                      >
                        🖍️ 주황 색칠
                      </button>
                      <button
                        type="button"
                        onClick={() => wrapQuestionSelection("[노랑:", "]")}
                        className="px-2.5 py-1 rounded-lg bg-yellow-100 hover:bg-yellow-200 text-yellow-900 border border-yellow-300 text-xs font-black"
                      >
                        💛 노랑 형광
                      </button>
                      <button
                        type="button"
                        onClick={() => wrapQuestionSelection("[빨강:", "]")}
                        className="px-2 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-black"
                      >
                        🔴 빨강
                      </button>
                      <button
                        type="button"
                        onClick={() => wrapQuestionSelection("[파랑:", "]")}
                        className="px-2 py-1 rounded-lg bg-blue-50 hover:bg-blue-100 text-blue-700 border border-blue-200 text-xs font-black"
                      >
                        🔵 파랑
                      </button>
                      <button
                        type="button"
                        onClick={() => wrapQuestionSelection("[초록:", "]")}
                        className="px-2 py-1 rounded-lg bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-xs font-black"
                      >
                        🟢 초록
                      </button>
                      <button
                        type="button"
                        onClick={() => wrapQuestionSelection("□", "", "")}
                        className="px-2 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 text-xs font-black"
                      >
                        ⬜ 빈칸(□)
                      </button>
                      <button
                        type="button"
                        onClick={clearColorHighlightInSelection}
                        className="px-2 py-1 rounded-lg bg-white hover:bg-slate-100 text-slate-500 border border-slate-200 text-xs font-bold"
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
                      <button
                        type="button"
                        onClick={moveDuplicateSubTextToVisualDesc}
                        className="px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black shadow-xs"
                        title="잘라 넣은 그림 안에 이미 소문항 숫자/수식이 들어 있을 때, 중복되는 본문 텍스트를 화면에서 숨기고 AI 쌍둥이 생성 참고용(visual_desc)으로 자동 이동합니다."
                      >
                        🖼️ 그림만 표시 (중복 소문항 텍스트 숨김)
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {(
                      [
                        ["img1", "메인 이미지 (image_url)", "image_url"],
                        ["img2", "보조 이미지 (image_2_url)", "image_2_url"],
                      ] as const
                    ).map(([slot, label, fieldKey]) => {
                      const curUrl = probForm[fieldKey];
                      return (
                        <div key={slot} className="rounded-xl bg-white border border-slate-200 p-3 space-y-2">
                          <div className="flex items-center justify-between">
                            <span className="text-xs font-extrabold text-slate-600">{label}</span>
                            <div className="flex items-center gap-1.5">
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
                                  onClick={() => setProbForm((prev) => ({ ...prev, [fieldKey]: "" }))}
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
                              이미지 없음 (파일 선택 또는 캡처 후 Ctrl+V)
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* 3. 하단 추가 발문 (question_2 — 여러 줄 입력 가능) */}
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-black text-slate-700">
                      3. 하단 추가 발문 (question_2, 선택 — 그림 아래에 이어지는 발문이나 보기·빈칸 줄을 Enter로 줄바꿈하여 입력)
                    </label>
                    <span className="text-[11px] font-semibold text-slate-400">
                      수식($...$), 빈칸(□), 색칠([색칠:...]) 태그 동일 지원
                    </span>
                  </div>
                  <textarea
                    rows={4}
                    value={probForm.question_2}
                    onChange={(e) => setProbForm((prev) => ({ ...prev, question_2: e.target.value }))}
                    className="w-full rounded-xl border border-slate-300 px-3.5 py-2.5 text-sm font-semibold text-slate-800 leading-relaxed focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    placeholder={"그림 아래에 이어지는 질문이나 식·빈칸을 여러 줄로 입력하세요.\n예:\n· 가장 큰 수 : □\n· 가장 작은 수 : □"}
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
                <div>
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
            <div className="w-full max-w-2xl rounded-2xl bg-white text-slate-800 shadow-2xl border border-slate-200 flex flex-col overflow-hidden">
              <div className="px-5 py-3.5 bg-sky-900 text-white flex items-center justify-between">
                <span className="text-sm font-black">📘 비문항({NP_TYPE_LABEL[editingNp.block_type] || editingNp.block_type}) 즉시 수정</span>
                <button
                  type="button"
                  onClick={() => setEditingNp(null)}
                  className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-xs font-bold"
                >
                  ✕ 닫기
                </button>
              </div>
              <div className="p-5 space-y-3.5">
                <div>
                  <label className="block text-xs font-extrabold text-slate-600 mb-1">제목</label>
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
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-extrabold text-slate-600">카드 이미지 (캡처 후 Ctrl+V 가능)</span>
                    <div className="flex items-center gap-1.5">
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
                          onClick={() => setNpForm((prev) => ({ ...prev, card_image_url: "" }))}
                          className="px-2 py-1 rounded-lg bg-rose-50 text-rose-700 border border-rose-200 text-xs font-extrabold"
                        >
                          🗑️ 삭제
                        </button>
                      )}
                    </div>
                  </div>
                  {npForm.card_image_url && (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img src={getCleanUrl(npForm.card_image_url)} alt="비문항 이미지" className="max-h-36 object-contain mx-auto" />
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
