import { renderPadBoardHtml } from "@/lib/clinic-pad-preview/padBoardHtml";

/**
 * 전자칠판 원고에만 쓰는 표기. 하나라도 있으면 시험지에서도 칠판 변환기로 조판합니다.
 * 시험지 변환기가 이미 처리하는 [가운데:], [색칠:] 등은 넣지 않아 기존 문제지의 모양은 그대로 둡니다.
 */
const BOARD_ONLY_MARKUP_RE = new RegExp(
  [
    "\\[(?:넓은\\s*)?큰\\s*빈칸(?:\\s*:[^\\[\\]]*)?\\]",
    "▢",
    "\\[(?:미니|인라인|작은|기호)\\s*그림:",
    "\\[(?:(?:오른쪽|우측)\\s*)?(?:도형|그림):",
    "\\[표:",
    "\\[각도2?(?:\\s*:[^\\[\\]]*)?\\]",
    "\\[(?:언더라인|밑줄|필기선|빈줄)[^\\[\\]]*\\]",
    "\\d[ \\t]+[○◯][ \\t]+\\d",
  ].join("|")
);

export const hasBoardOnlyMarkup = (raw: unknown): boolean => BOARD_ONLY_MARKUP_RE.test(String(raw ?? ""));

/** 칠판 전용 표기가 있으면 칠판 변환기로, 없으면 넘겨받은 기존 변환기로 조판 */
export const formatBoardAwareText = (raw: string, fallback: (s: string) => string): string =>
  hasBoardOnlyMarkup(raw) ? renderPadBoardHtml(raw) : fallback(raw);

/**
 * 소문항의 공통 지문을 자를 위치가 '[표: …]'나 '$…$' 안쪽이면, 그 표기가 공통 부분(prefix) 안에서
 * 끝나는 경우 끝까지 포함하고, 아니면 표기가 시작되기 전으로 당깁니다. (칠판 전용 표기가 있는 글에만 사용)
 */
export function clampCommonToMarkup(prefix: string, common: string): string {
  const cut = common.length;
  let depth = 0;
  let inMath = false;
  let open = 0;
  for (let i = 0; i < prefix.length; i++) {
    const isInside = depth > 0 || inMath;
    if (i >= cut && !isInside) return prefix.slice(0, i);
    const ch = prefix[i];
    if (!isInside && (ch === "$" || ch === "[")) open = i;
    if (ch === "\\") i++;
    else if (ch === "$") inMath = !inMath;
    else if (ch === "[") depth++;
    else if (ch === "]" && depth > 0) depth--;
  }
  return depth > 0 || inMath ? prefix.slice(0, open) : prefix;
}
