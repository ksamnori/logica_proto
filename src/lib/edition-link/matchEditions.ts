// src/lib/edition-link/matchEditions.ts
// 구판 교재와 개정 초안의 문항을 쪽·번호·본문으로 짝짓는 순수 함수 (DB 접근 없음)

export interface EditionQuestion {
  tqId: string;
  questionId: string;
  page: number;
  number: string;
  sub: number;
  unit: number; // 초안 단원 번호 (구판은 0)
  text: string;
  text2: string;
  options: unknown;
  answer: string;
  images: string[];
}

export type LinkStatus = "PENDING" | "SAME" | "DIFFERENT";
export type CheckFlag = "merged" | "answer" | "words" | "sub" | "page" | "short" | "twin";

export interface EditionPair {
  id: string; // `${초안 question_id}:${구판 question_id}`
  old: EditionQuestion;
  draft: EditionQuestion;
  sameRow: boolean; // 초안이 구판 문항을 그대로 쓰는 경우 (연결할 필요 없음)
  flags: CheckFlag[];
  onlyOld: string[];
  onlyDraft: string[];
  status: LinkStatus;
}

export const pairId = (draftQid: string, oldQid: string) => `${draftQid}:${oldQid}`;

export interface EditionBookName {
  key: string; // 예: "MAX 2-1 워크북"
  unit: number; // 0 이면 구판(전체 단원)
}

/** 교재명을 '시리즈 + 학기 + 본책/워크북' 키로 풉니다. '(구판)' 워크북은 비교 대상이 아니라서 null */
export function parseEditionBook(title: unknown, bookType: unknown): EditionBookName | null {
  const m = String(title || "")
    .normalize("NFC")
    .trim()
    .match(/^초등로지카 (PRO|MAX) (\d-\d)( 워크북)?(?: (\d)단원 개정 초안)?$/);
  if (!m) return null;
  const isWorkbook = Boolean(m[3]) || String(bookType || "").normalize("NFC").trim() === "워크북";
  return { key: `${m[1]} ${m[2]}${isWorkbook ? " 워크북" : ""}`, unit: m[4] ? Number(m[4]) : 0 };
}

/** 두 판의 표기법 차이(수식 기호, 빈칸, 그림 설명, 소문항 번호)를 걷어 낸 글 */
function plain(raw: string): string {
  return String(raw || "")
    .normalize("NFKC")
    .replace(/\[그림\s*정보\s*:[\s\S]*?\]\s*(?=$|[^\]])/g, " ")
    .replace(/\[(?:굵게|언더라인|밑줄):([^[\]]*)\]/g, "$1")
    .replace(/\[(?:넓은\s*)?(?:큰|작은|긴)?\s*빈칸[^\]]*\]|\\boxed\{[^{}]*(?:\{[^{}]*\})?[^{}]*\}|\\(?:square|Box)|[▢□]|_{2,}/g, " ")
    .replace(/\[서브번호숨김\]|\[서술형\]|\[\/?[A-Za-z_]+[^\]]*\]/g, " ")
    .replace(/\\(?:d|t)?frac\s*\{((?:[^{}]|\{[^{}]*\})*)\}\s*\{((?:[^{}]|\{[^{}]*\})*)\}/g, " $1/$2 ")
    .replace(/\\times/g, "×")
    .replace(/\\div/g, "÷")
    .replace(/\\(?:text|mathrm|mathbf)\{([^{}]*)\}/g, "$1")
    .replace(/\\[a-zA-Z]+/g, " ")
    .replace(/\(\s*\d{1,2}\s*\)/g, " ");
}

const compact = (raw: string) =>
  plain(raw)
    .replace(/[^0-9A-Za-z가-힣+\-×÷=<>/.]/g, "")
    .replace(/\.(?!\d)/g, "")
    .toLowerCase();

const numbersOf = (raw: string) => plain(raw).match(/\d+(?:\.\d+)?/g) || [];
const wordsOf = (raw: string) => plain(raw).match(/\d+(?:\.\d+)?|[A-Za-z]+|[가-힣]+/g) || [];

/** a 에만 있는 낱말 (같은 낱말이 여러 번 나오면 개수까지 비교) */
function onlyIn(a: string[], b: string[]): string[] {
  const left = new Map<string, number>();
  for (const w of b) left.set(w, (left.get(w) || 0) + 1);
  return a.filter((w) => {
    const n = left.get(w) || 0;
    if (n > 0) left.set(w, n - 1);
    return n === 0;
  });
}

const normNumber = (n: string) => n.replace(/\s/g, "").replace(/^Q0?(?=\d)/, "");

interface Prepared {
  q: EditionQuestion;
  s: string;
  grams: Map<string, number>;
  number: string;
  nums: string[];
}

function prepare(q: EditionQuestion): Prepared {
  const s = compact(q.text);
  const grams = new Map<string, number>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    grams.set(g, (grams.get(g) || 0) + 1);
  }
  return { q, s, grams, number: normNumber(q.number), nums: numbersOf(q.text) };
}

function similarity(a: Prepared, b: Prepared): { dice: number; contain: number } {
  if (a.s === b.s) return { dice: 1, contain: 1 };
  const la = a.s.length - 1;
  const lb = b.s.length - 1;
  if (la < 1 || lb < 1) return { dice: 0, contain: 0 };
  let common = 0;
  a.grams.forEach((n, g) => {
    common += Math.min(n, b.grams.get(g) || 0);
  });
  return { dice: (2 * common) / (la + lb), contain: common / Math.min(la, lb) };
}

const numbersCompatible = (a: Prepared, b: Prepared) =>
  onlyIn(a.nums, b.nums).length === 0 || onlyIn(b.nums, a.nums).length === 0;

/** 표기만 다르고 같은 문제로 볼 만한지 */
function looksSame(a: Prepared, b: Prepared, sim: { dice: number; contain: number }): boolean {
  if (a.s && a.s === b.s) return true;
  const longEnough = Math.min(a.s.length, b.s.length) >= 12;
  return numbersCompatible(a, b) && (sim.dice >= 0.8 || (longEnough && sim.contain >= 0.9));
}

const compactAnswer = (raw: string) => compact(raw).replace(/번째|개|명|번|원|살/g, "");

function checkFlags(o: Prepared, d: Prepared, twin: boolean, merged: boolean): Pick<EditionPair, "flags" | "onlyOld" | "onlyDraft"> {
  const flags: CheckFlag[] = [];
  const same = o.s === d.s;
  const onlyOld = same ? [] : onlyIn(wordsOf(o.q.text), wordsOf(d.q.text));
  const onlyDraft = same ? [] : onlyIn(wordsOf(d.q.text), wordsOf(o.q.text));
  if (merged) flags.push("merged");
  if (!same) flags.push("words");
  if (o.q.answer && d.q.answer && compactAnswer(o.q.answer) !== compactAnswer(d.q.answer)) flags.push("answer");
  if (o.q.sub !== d.q.sub && o.q.sub > 0 && d.q.sub > 0) flags.push("sub");
  if (o.q.page !== d.q.page) flags.push("page");
  if (Math.min(o.s.length, d.s.length) < 12) flags.push("short");
  if (twin) flags.push("twin");
  return { flags, onlyOld: onlyOld.slice(0, 30), onlyDraft: onlyDraft.slice(0, 30) };
}

const siblingCount = (list: Prepared[], x: Prepared) =>
  list.filter((y) => y.q.page === x.q.page && y.number === x.number).length;

export interface Decisions {
  same: Set<string>; // pairId
  different: Set<string>;
}

/**
 * 구판 한 문항과 초안 한 문항씩 짝짓습니다. 같은 문제로 볼 만한 짝만 돌려줍니다.
 * 사람이 이미 결정한 짝은 짝짓기 결과와 상관없이 항상 먼저 자리를 잡습니다.
 */
export function matchEditions(oldQs: EditionQuestion[], draftQs: EditionQuestion[], decided: Decisions): EditionPair[] {
  const O = oldQs.map(prepare);
  const D = draftQs.map(prepare);
  const cands: Array<{ score: number; i: number; j: number; fixed: boolean; same: boolean }> = [];

  O.forEach((o, i) =>
    D.forEach((d, j) => {
      const id = pairId(d.q.questionId, o.q.questionId);
      const fixed = o.q.questionId === d.q.questionId || decided.same.has(id) || decided.different.has(id);
      const near = Math.abs(o.q.page - d.q.page) <= 4;
      const lenRatio = Math.min(o.s.length, d.s.length) / Math.max(1, Math.max(o.s.length, d.s.length));
      // 멀리 옮겨진 문항(단원 순서 변경)은 본문이 길고 거의 같을 때만 후보로 봅니다
      if (!fixed && !near && (Math.min(o.s.length, d.s.length) < 20 || lenRatio < 0.6)) return;
      const sim = similarity(o, d);
      if (!fixed && !near && sim.dice < 0.9) return;
      const longEnough = Math.min(o.s.length, d.s.length) >= 12;
      const base = Math.max(sim.dice, longEnough && sim.contain >= 0.9 ? 0.9 : 0);
      const position =
        (o.q.page === d.q.page ? 0.1 : 0) + (o.number === d.number ? 0.1 : 0) + (o.q.sub === d.q.sub ? 0.1 : 0);
      if (!fixed && base < 0.6 && !(position > 0.29 && base >= 0.35)) return;
      cands.push({
        score: base + position + (fixed ? 10 : 0),
        i,
        j,
        fixed,
        same: fixed || looksSame(o, d, sim),
      });
    })
  );
  cands.sort((a, b) => b.score - a.score);

  const usedO = new Set<number>();
  const usedD = new Set<number>();
  const out: EditionPair[] = [];
  for (const c of cands) {
    if (usedO.has(c.i) || usedD.has(c.j)) continue;
    usedO.add(c.i);
    usedD.add(c.j);
    if (!c.same) continue;
    const o = O[c.i];
    const d = D[c.j];
    const id = pairId(d.q.questionId, o.q.questionId);
    // 같은 쪽에 글이 똑같은 문항이 또 있으면 그림으로만 구별되므로 표시해 둡니다
    const twin =
      O.some((x, k) => k !== c.i && x.q.page === o.q.page && x.s === o.s) ||
      D.some((x, k) => k !== c.j && x.q.page === d.q.page && x.s === d.s);
    // 한쪽은 소문항으로 나뉘어 있고 다른 쪽은 한 문항이면 1:1 연결이 아닐 수 있습니다
    const merged =
      (d.q.sub === 0 && siblingCount(O, o) > 1 && siblingCount(D, d) === 1) ||
      (o.q.sub === 0 && siblingCount(D, d) > 1 && siblingCount(O, o) === 1);
    out.push({
      id,
      old: o.q,
      draft: d.q,
      sameRow: o.q.questionId === d.q.questionId,
      ...checkFlags(o, d, twin, merged),
      status: decided.same.has(id) ? "SAME" : decided.different.has(id) ? "DIFFERENT" : "PENDING",
    });
  }
  return out.sort(
    (a, b) => a.draft.unit - b.draft.unit || a.draft.page - b.draft.page || Number(a.draft.tqId) - Number(b.draft.tqId)
  );
}
