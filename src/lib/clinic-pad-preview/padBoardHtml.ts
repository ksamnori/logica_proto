// src/lib/clinic-pad-preview/padBoardHtml.ts
// 전자칠판 변환기(renderBoardMathHtml)를 학생 패드 문제 영역(QuestionDisplay)에서 쓰기 위한 연결부
import {
  parseBoardHtmlWithStemFigures,
  renderBoardMathHtml,
} from "@/app/(dashboard)/board-preview/_lib/boardMathHtml";

const MATH_SPAN_RE = /\$\$[\s\S]+?\$\$|\$(?:\\.|[^$\\])+\$/g;

/** 칠판 변환기가 건드리지 않는 사용자 정의 영역 문자. 변환이 끝난 뒤 ○ 답칸으로 되돌립니다. */
const CIRCLE_SLOT = "\uE0C1";
const CIRCLE_SLOT_HTML =
  '<span data-pad-circle-blank="1" style="display:inline-block;vertical-align:-0.34em;width:1.28em;height:1.28em;margin:0 0.3em;border:2.2px solid #475569;border-radius:9999px;background:#ffffff;"></span>';

/**
 * '분수 ○ 분수', '5 ○ 3'처럼 두 값 사이에 놓인 ○를 답칸으로 표시해 둡니다.
 * 그대로 넘기면 칠판 변환기는 앞뒤 수식의 $ 사이를 수식으로 오인하고('$ ○ $'),
 * 기존 패드 변환기는 숫자 뒤의 ○를 각도(°)로 바꿉니다.
 * '90○'(붙여 쓴 각도), '○ 안에', '○표'는 대상이 아닙니다.
 */
function markComparisonCircles(raw: string): string {
  const spans: Array<[number, number]> = [];
  for (const m of raw.matchAll(MATH_SPAN_RE)) spans.push([m.index, m.index + m[0].length]);
  const isInsideMath = (i: number) => spans.some(([a, b]) => i >= a && i < b);
  const endsMath = (i: number) => spans.some(([, b]) => b === i);
  const startsMath = (i: number) => spans.some(([a]) => a === i);

  return raw.replace(/([ \t]*)[○◯]([ \t]*)/g, (full, pre: string, post: string, offset: number) => {
    const circleIdx = offset + pre.length;
    if (isInsideMath(circleIdx)) return full;
    const after = offset + full.length;
    const leftOk =
      endsMath(offset) || (pre.length > 0 && /[0-9)\]□▢]/.test(raw[offset - 1] || ""));
    const rightOk = startsMath(after) || /[0-9([□▢]/.test(raw[after] || "");
    return leftOk && rightOk ? `${pre}${CIRCLE_SLOT}${post}` : full;
  });
}

const escapeAttr = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const figureHtml = (url: string, mult: number, basePx: number) =>
  `<img src="${escapeAttr(url)}" crossorigin="anonymous" alt="문제 그림" style="display:block;width:auto;max-width:min(100%,${Math.round(
    basePx * mult
  )}px);height:auto;" />`;

/** 문제 아래에 붙는 이미지. 관제탑·필기 겹쳐보기도 같은 HTML을 쓰므로 어디서나 크기가 같다 */
export const padQuestionImageHtml = (url: string, style: string): string =>
  url
    ? `<img src="${escapeAttr(url)}" crossorigin="anonymous" alt="문제 이미지" class="mt-4 rounded-lg border border-slate-200" style="${style} object-fit: contain;" />`
    : "";

/** question_db 원문 → 패드 표시용 HTML (표·큰 빈칸·각도·풀이선·본문 그림 등 칠판 표기 지원) */
export function renderPadBoardHtml(raw: string | null | undefined): string {
  if (!raw) return "";
  const source = markComparisonCircles(String(raw).replace(/<br\s*\/?>/gi, "\n"));
  const html = renderBoardMathHtml(source, false);
  const segments = parseBoardHtmlWithStemFigures(html);

  const out = segments
    ? segments
        .map((seg) => {
          if (seg.kind === "html") return `<div>${seg.html}</div>`;
          if (seg.kind === "fig") {
            return `<div style="margin:10px 0;">${figureHtml(seg.url, seg.mult, 420)}</div>`;
          }
          return (
            `<div style="display:flex;align-items:flex-start;gap:16px;margin:6px 0;">` +
            `<div style="flex:1;min-width:0;">${seg.leftHtml}</div>` +
            `<div style="flex:0 1 auto;max-width:48%;">${figureHtml(seg.url, seg.mult, 260)}</div></div>`
          );
        })
        .join("")
    : html;

  return out.split(CIRCLE_SLOT).join(CIRCLE_SLOT_HTML);
}
