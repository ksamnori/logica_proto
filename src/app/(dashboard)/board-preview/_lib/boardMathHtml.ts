import { applyInlineColorHighlightHtml, getCleanUrl } from "@/utils/examRenderUtils";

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

const IMAGE_ALIGN_OPEN_RE = /\[(?:가운데|중앙|이미지\s*정렬|식\s*정렬):/;

/**
 * 중첩 대괄호('[가운데:13 - [큰빈칸:2] = ▢ (개)]' 등)를 안전하게 파싱하여
 * 전자칠판 이미지 정렬과 동일한 좌측 70% 영역 중앙(35% 중심축, 폭 초과 시 좌측 시작) 블록으로 변환합니다.
 */
function replaceImageAlignedTextBlocks(input: string): string {
  if (!IMAGE_ALIGN_OPEN_RE.test(input)) return input;
  let out = "";
  let pos = 0;
  const n = input.length;

  while (pos < n) {
    const rest = input.slice(pos);
    const mOpen = IMAGE_ALIGN_OPEN_RE.exec(rest);
    if (!mOpen) {
      out += rest;
      break;
    }
    const openIdx = pos + mOpen.index;
    const contentStart = openIdx + mOpen[0].length;
    let depth = 1;
    let closeIdx = -1;
    for (let k = contentStart; k < n; k++) {
      if (input[k] === "[") depth++;
      else if (input[k] === "]") {
        depth--;
        if (depth === 0) {
          closeIdx = k;
          break;
        }
      }
    }
    if (closeIdx < 0) {
      out += input.slice(pos);
      break;
    }

    let beforeChunk = input.slice(pos, openIdx);
    beforeChunk = beforeChunk.replace(/(?:<br\/>)?[ \t]*$/, (trail) =>
      trail.includes("<br/>") ? "" : trail
    );
    out += beforeChunk;

    const rawInner = replaceImageAlignedTextBlocks(input.slice(contentStart, closeIdx));
    const trimmedInner = rawInner.replace(/^(?:<br\/>\s*)+|(?:\s*<br\/>)+$/g, "").trim();

    let nextPos = closeIdx + 1;
    const afterSlice = input.slice(nextPos);
    const trailBrMatch = /^[ \t]*<br\/>(?!<div)/.exec(afterSlice);
    if (trailBrMatch) {
      nextPos += trailBrMatch[0].length;
    }

    if (trimmedInner) {
      const isFirstBlock = out.replace(/<br\/>|\s+/g, "").length === 0;
      const topMargin = isFirstBlock ? "margin-top:0px;" : "margin-top:8px;";
      out +=
        `<div data-board-img-align="1" style="display:flex;width:100%;justify-content:flex-start;${topMargin}margin-bottom:4px;">` +
        `<div style="display:flex;width:fit-content;max-width:100%;min-width:min(100%,calc(93.33% - 72px));justify-content:center;">` +
        `<div style="display:inline-block;max-width:100%;text-align:left;">${trimmedInner}</div>` +
        `</div>` +
        `</div>`;
    }
    pos = nextPos;
  }
  return out;
}

export const CIRCLED_NUMS = "①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳";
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

export function preSanitizeBoardLatex(raw: string): string {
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
export function normalizePairedShapeSquares(raw: string): string {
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

export function replaceConvertibleSmallBlanksWithBig(raw: string): string {
  if (!raw) return raw;
  const toBigBlankByPhantom = (ph?: string) =>
    (ph || "").trim().length >= 3 || (ph || "").length >= 3 ? "[큰빈칸:2]" : "▢";

  // 0) 검은 네모(■)와 짝을 이루는 도형 기호용 빈 네모(▫)는 답안 빈칸이 아니므로 먼저 보호
  let s = normalizePairedShapeSquares(raw);
  // 1) 단독 수식 빈칸($\square$, $\boxed{\phantom{...}}$) 우선 변환 (000 이상 넓이는 [큰빈칸:2])
  s = s.replace(
    /\$\s*(?:\\+square|\\+boxed\{\s*\\+phantom\{([^{}]*)\}(?:\s*\}|(?=\s*\$)))\s*\$/g,
    (m, ph: string | undefined, offset: number, full: string) => {
      if (SMALL_BLANK_PROMPT_TAIL_RE.test(full.slice(offset + m.length))) return m;
      return toBigBlankByPhantom(ph);
    }
  );

  // 2) 수식 블록 내부(\dfrac{\square}{6} 등 분수 내부 포함, \begin{array} 세로셈 제외) vs 수식 바깥 분리 변환
  let out = "";
  let last = 0;
  MATH_SPAN_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;

  const replaceOutside = (chunk: string, baseOffset: number, fullStr: string) =>
    chunk.replace(
      /\\+boxed\{\s*\\+phantom\{([^{}]*)\}(?:\s*\}|(?=\s|$))|\\+square\b|□/g,
      (m, ph: string | undefined, localOff: number) => {
        const after = fullStr.slice(baseOffset + localOff + m.length);
        if (SMALL_BLANK_PROMPT_TAIL_RE.test(after)) return m;
        return toBigBlankByPhantom(ph);
      }
    );

  while ((match = MATH_SPAN_TOKEN_RE.exec(s)) !== null) {
    out += replaceOutside(s.slice(last, match.index), last, s);
    const span = match[0];
    const afterSpan = s.slice(match.index + span.length);
    const isProtectedPromptBlankSpan =
      /^\$\s*(?:\\+square|□|\\+boxed\{\s*\\+phantom\{[^{}]*\}(?:\s*\})?)\s*\$$/.test(span) &&
      SMALL_BLANK_PROMPT_TAIL_RE.test(afterSpan);
    if (
      !isProtectedPromptBlankSpan &&
      span.startsWith("$") &&
      !span.startsWith("$$") &&
      !/\\begin\s*\{/.test(span) &&
      !span.includes("\n") &&
      (span.includes("\\square") || span.includes("□") || span.includes("boxed"))
    ) {
      const inner = span
        .slice(1, -1)
        .replace(
          /\\+boxed\{\s*\\+phantom\{([^{}]*)\}(?:\s*\}|(?=\s|$))/g,
          (_bm, ph: string) => toBigBlankByPhantom(ph)
        )
        .replace(/\\+square(?![A-Za-z])/g, "▢")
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

export function hasConvertibleSmallBlanks(raw: string): boolean {
  if (!raw || (!raw.includes("□") && !raw.includes("\\square") && !raw.includes("\\boxed"))) return false;
  return replaceConvertibleSmallBlanksWithBig(raw) !== raw;
}

const ROUND_BIG_BLANK_INNER_SRC =
  "(?:▢|\\[(?:큰\\s*빈칸|둥근\\s*큰?\\s*빈칸|큰\\s*네모|필기\\s*빈칸|필기칸)(?:\\s*:\\s*(?:0(?:\\.[0-9]+)?|1(?:\\.0+)?))?\\])";
const WIDE_BIG_BLANK_INNER_SRC =
  "(?:\\[(?:큰\\s*빈칸|둥근\\s*큰?\\s*빈칸|큰\\s*네모|필기\\s*빈칸|필기칸)\\s*:\\s*(?:1\\.[0-9]*[1-9][0-9]*|[2-8](?:\\.[0-9]+)?)\\]|\\[넓은\\s*큰?\\s*빈칸(?:\\s*:\\s*[0-9.]+)?\\])";

const ROUND_BIG_BLANK_RE_SRC = `(?:\\$\\s*${ROUND_BIG_BLANK_INNER_SRC}\\s*\\$|${ROUND_BIG_BLANK_INNER_SRC})`;
const WIDE_BIG_BLANK_RE_SRC = `(?:\\$\\s*${WIDE_BIG_BLANK_INNER_SRC}\\s*\\$|${WIDE_BIG_BLANK_INNER_SRC})`;

export function hasRoundBigBlanks(raw: string): boolean {
  if (!raw) return false;
  return new RegExp(ROUND_BIG_BLANK_RE_SRC).test(raw);
}

export function hasWideBigBlanks(raw: string): boolean {
  if (!raw) return false;
  return new RegExp(WIDE_BIG_BLANK_RE_SRC).test(raw);
}

/**
 * 문항 텍스트 내 둥근 큰 빈칸(▢, [큰빈칸])과 넓은 큰 빈칸([큰빈칸:2], [넓은큰빈칸])을 일괄 변경합니다.
 * - "to_wide": 모든 둥근 큰 빈칸 → 넓은 큰 빈칸([큰빈칸:2])
 * - "to_round": 모든 넓은 큰 빈칸 → 둥근 큰 빈칸(▢)
 * - "swap": 둥근 큰 빈칸 ↔ 넓은 큰 빈칸 동시 맞교환
 */
export function convertBigBlankWidthBatch(
  raw: string,
  mode: "to_wide" | "to_round" | "swap"
): string {
  if (!raw) return raw;
  if (mode === "to_wide") {
    return raw.replace(new RegExp(ROUND_BIG_BLANK_RE_SRC, "g"), "[큰빈칸:2]");
  }
  if (mode === "to_round") {
    return raw.replace(new RegExp(WIDE_BIG_BLANK_RE_SRC, "g"), "▢");
  }
  const combinedRe = new RegExp(`(${WIDE_BIG_BLANK_RE_SRC})|(${ROUND_BIG_BLANK_RE_SRC})`, "g");
  return raw.replace(combinedRe, (_m, wideHit?: string) => (wideHit ? "▢" : "[큰빈칸:2]"));
}


export function extractRecoverableStrippedVisualText(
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

  // 1-e) 소문항 단독 가로셈 줄 ('(1) 452-178', '② 100-37-15') 및 이미지위치 정렬 태그 내부 단독 가로셈 ('[가운데:452-178]')
  t = t.replace(
    /(^|\n)([ \t]*(?:\(\d+\)|[①-⑳])[ \t]*)(\d+(?:[ \t]*[+\-×÷−][ \t]*\d+)+)(?=[ \t]*(?:\n|$))/g,
    (_m, bol: string, subPre: string, expr: string) => `${bol}${subPre}${expr.replace(/-/g, "−")}`
  );
  t = t.replace(
    /(\[(?:가운데|중앙|이미지\s*정렬|식\s*정렬):[ \t]*)(\d+(?:[ \t]*[+\-×÷−][ \t]*\d+)+)(?=[ \t]*\])/g,
    (_m, openPre: string, expr: string) => `${openPre}${expr.replace(/-/g, "−")}`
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
export function renderBoardMathHtml(raw: string | null | undefined, dark = false): string {
  if (!raw) return "";
  let s = String(raw);

  // 잔여 노이즈 태그, 빈 수식 꼬리($ $), 인라인 일러스트 링크 표기(⟨자_100.ai⟩ 등) 제거 (첫 줄 앞쪽 의도적 들여쓰기 공백은 보존)
  s = s
    .replace(/\s*\$\s*\$\s*$/g, "")
    .replace(/⟨[^⟩]*⟩/g, " ")
    .replace(/\[(?:도형|서브번호표시|번호숨김|서브번호숨김|체크박스|번호표시)\]/g, " ")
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

  // (6-c) 선택한 텍스트·식('[가운데:...]', '[중앙:...]', '[이미지정렬:...]', '[식정렬:...]')을
  //       전자칠판 이미지와 동일한 기준(좌측 70% 영역의 정중앙 = 35% 중심축, 70% 초과 시 좌측 끝부터 최대 100% 확장)으로 배치
  s = replaceImageAlignedTextBlocks(s);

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

export type BoardStemParsedSegment =
  | { kind: "html"; html: string }
  | { kind: "fig"; url: string; mult: number }
  | { kind: "right_row"; leftHtml: string; url: string; mult: number };

export function parseBoardHtmlWithStemFigures(html: string): BoardStemParsedSegment[] | null {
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

