// src/lib/draft-merge/planMerge.ts
// MAX·PRO 초안의 같은 문제를 어떻게 합칠지 정하는 순수 함수 (DB 접근 없음)

import type { EditionPair, EditionQuestion } from "@/lib/edition-link/matchEditions";

export type Side = "MAX" | "PRO";
export type MergeReason = "answer" | "words" | "options" | "merged" | "sub" | "imageOneSide" | "imageDiff" | "bothUsed" | "taxonomy";
export type ImageState = "NONE" | "SAME_FILE" | "COMPARE" | "ONE_SIDE";

export interface MergeMeta {
  usedElsewhere: boolean; // 구판 등 초안이 아닌 교재에 실렸거나 잠긴 문항
  hasTwins: boolean;
  curated: boolean; // 최고관리자가 분류를 검수함
  taxonomyId: string;
  taxonomyName: string;
  difficulty: string;
}

export interface MergePlan {
  id: string;
  max: EditionQuestion;
  pro: EditionQuestion;
  onlyMax: string[];
  onlyPro: string[];
  keep: Side;
  reasons: MergeReason[]; // 하나라도 있으면 사람이 확인
  image: ImageState;
  answerFrom: Side | null; // 정답을 다른 쪽에서 가져오는 경우
  twins: "NONE" | "KEEP" | "MOVE"; // MOVE: 합쳐지는 쪽의 쌍둥이·유사 문제를 옮겨야 함
  taxonomy: { max: string; pro: string; from: Side; undecided: boolean };
  difficulty: { max: string; pro: string };
}

const other = (s: Side): Side => (s === "MAX" ? "PRO" : "MAX");

/** 남길 쪽: 다른 곳에서 쓰는 문항 > 쌍둥이가 있는 문항 > 분류를 검수한 문항 > 정답이 있는 문항 > MAX */
function chooseKeep(max: EditionQuestion, pro: EditionQuestion, m: MergeMeta, p: MergeMeta): Side {
  const checks: Array<[boolean, boolean]> = [
    [m.usedElsewhere, p.usedElsewhere],
    [m.hasTwins, p.hasTwins],
    [m.curated, p.curated],
    [Boolean(max.answer), Boolean(pro.answer)],
  ];
  for (const [a, b] of checks) if (a !== b) return a ? "MAX" : "PRO";
  return "MAX";
}

function imageState(max: EditionQuestion, pro: EditionQuestion): ImageState {
  if (max.images.length !== pro.images.length) return "ONE_SIDE";
  if (!max.images.length) return "NONE";
  return max.images.every((u, i) => u === pro.images[i]) ? "SAME_FILE" : "COMPARE";
}

const optionText = (v: unknown) => (v == null || v === "" || v === "[]" ? "" : typeof v === "string" ? v : JSON.stringify(v)).replace(/\s|^\[\]$/g, "");

/** pair.old = MAX 문항, pair.draft = PRO 문항 */
export function planMerge(pair: EditionPair, m: MergeMeta, p: MergeMeta): MergePlan {
  const { old: max, draft: pro } = pair;
  const keep = chooseKeep(max, pro, m, p);
  const image = imageState(max, pro);
  const reasons: MergeReason[] = [];
  for (const f of ["answer", "words", "merged", "sub"] as const) if (pair.flags.includes(f)) reasons.push(f);
  if (optionText(max.options) !== optionText(pro.options) || max.text2 !== pro.text2) reasons.push("options");
  if (image === "ONE_SIDE") reasons.push("imageOneSide");
  if (m.usedElsewhere && p.usedElsewhere) reasons.push("bothUsed");
  const sameTaxonomy = m.taxonomyId === p.taxonomyId;
  if (!sameTaxonomy && m.curated && p.curated) reasons.push("taxonomy");

  const keepQ = keep === "MAX" ? max : pro;
  const loseQ = keep === "MAX" ? pro : max;
  const keepMeta = keep === "MAX" ? m : p;
  const loseMeta = keep === "MAX" ? p : m;
  const takeOtherTaxonomy = !sameTaxonomy && ((loseMeta.curated && !keepMeta.curated) || !keepMeta.taxonomyId);
  const label = (x: MergeMeta) => x.taxonomyName || x.taxonomyId || "없음";
  return {
    id: pair.id,
    max,
    pro,
    onlyMax: pair.onlyOld,
    onlyPro: pair.onlyDraft,
    keep,
    reasons,
    image,
    answerFrom: !keepQ.answer && loseQ.answer ? other(keep) : null,
    twins: loseMeta.hasTwins ? "MOVE" : keepMeta.hasTwins ? "KEEP" : "NONE",
    taxonomy: {
      max: label(m),
      pro: label(p),
      from: takeOtherTaxonomy ? other(keep) : keep,
      undecided: !sameTaxonomy && !m.curated && !p.curated,
    },
    difficulty: { max: m.difficulty, pro: p.difficulty },
  };
}
