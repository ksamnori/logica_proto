// src/lib/questionLatestVersionFilter.ts
// 문제은행(question_db) 전 페이지 공통 '최신 버전 문항 전용 노출' 필터 모듈
// - 학생 오답·성적·과제 이력 보존을 위해 DB 원본(구버전/잠긴 문항)은 삭제하지 않고 유지하되,
//   분류 에디터(/taxonomy-editor), 시험지 제작(/exam/step2), 쌍둥이 관리(/twin-manager),
//   교재 매핑(/mapper, /competency-mapper), 전자칠판 미리보기(/board-preview, /api/bridge/board/context)에서
//   중복 적재·구판·초안 고아·개편 이전 버전 문항을 자동 배제하고 최신 버전만 노출합니다.

import type { SupabaseClient } from "@supabase/supabase-js";
import { isAcademyBankBookName } from "@/lib/academyBank";

export interface SupersededLineageInfo {
  /** 다른 활성 문항의 origin_question_id 또는 REVISION_OF(비초안)로 대체된 구버전 question_id 집합 (소문자) */
  publishedSupersededIds: Set<string>;
  /** 초안(DRAFT) 교재를 포함한 전체 대체 구버전 question_id -> 최신 question_id 매핑 (소문자 키) */
  allSupersededByMap: Map<string, string>;
  /** 정식 출간(비초안) 교재 제목 집합 (NFC 정규화) — 초안에서 정식 출간 전환 시 즉시 허용 판단용 */
  publishedBookTitles: Set<string>;
  /** 초안(DRAFT) 전용 교재 제목 집합 (NFC 정규화, 동명 출간본이 없는 순수 초안) */
  draftBookTitles: Set<string>;
  /** 초안(DRAFT) 교재별 현재 유효 수록(textbook_question) question_id 집합 (소문자) */
  draftPlacedQidsByTitle: Map<string, Set<string>>;
  /** 출간 교재에는 수록되지 않고 초안(DRAFT) 교재에만 수록된 순수 초안 전용 question_id 집합 (소문자) */
  draftOnlyQuestionIds: Set<string>;
  fetchedAt: number;
}

export interface FilterLatestBookOptions {
  targetBook?: string;
  /** 선택 교재의 textbook_question 수록 question_id 집합 (소문자 또는 원본 모두 허용) */
  placedQidSet?: Iterable<string> | null;
  /** 원고 검수 파이프라인이 관리하는 초안(DRAFT) 교재 여부 */
  isManagedDraft?: boolean;
  /** 외부에서 조회한 전역 구버전(origin_question_id / REVISION_OF) ID 집합 */
  supersededIds?: Set<string> | null;
}

export interface FilterLatestBookResult<T = any> {
  latestRows: T[];
  hiddenLegacyRows: T[];
  hiddenCount: number;
  supersededByMap: Map<string, string>;
}

export interface FilterLatestPoolOptions {
  /** 사용자가 검색 필터에 직접 '구판'을 입력한 경우에만 true */
  allowOldEdition?: boolean;
  /** 원고 검수 등 초안 전용 화면에서 명시적으로 허용할 때만 true (기본 false: 모든 문제 풀에서 개정 초안 차단) */
  allowDraftEdition?: boolean;
  /** 초안(DRAFT) 교재의 고아 문항 방어 및 전역 계보 정보 */
  lineage?: SupersededLineageInfo | null;
  /** 추가 구버전 ID 집합 */
  supersededIds?: Set<string> | null;
}

const OLD_EDITION_RE = /\(\s*구판\s*\)|\[\s*구판\s*\]|(?:^|[\s_.-])구판(?:[\s_.-]|\.pdf|$)/i;
export const DRAFT_EDITION_BOOK_RE = /개정\s*초안|\(\s*(?:\d{4,8}\s*)?초안\s*\)|\[\s*(?:\d{4,8}\s*)?초안\s*\]/i;
export const DERIVED_BANK_BOOK_NAME = "문제은행 (파생)";
export const POSTGREST_EXCLUDE_PENDING_BATCH_TWIN_OR =
  "raw_source_tags.is.null,raw_source_tags->>generated_via.is.null,raw_source_tags->>generated_via.neq.ANTIGRAVITY_AGENT_QUOTA";
const COLLECTION_BUCKET_RE = /(?:평가|테스트|파생)/i;
const MULTI_STEP_PROMPT_RE = /물음에답하|단계별로구하|순서대로구하/;
const GENERIC_REFLECTION_RE = /인상적인내용은무엇|잊지않아야할것이있다면|고른이유는무엇/;

export const isDerivedBankBookName = (name: unknown): boolean => {
  const s = normalizeBookTitle(name);
  if (!s) return false;
  return s.replace(/\s+/g, "") === "문제은행(파생)";
};

function parseRawSourceTagsObject(raw: unknown): Record<string, any> | null {
  if (!raw) return null;
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, any>;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed || !trimmed.startsWith("{")) return null;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, any>;
      }
    } catch {}
  }
  return null;
}

/**
 * 현재 대량(6배수) 생성 파이프라인으로 생성 중이거나 개정 초안(DRAFT) 교재에서 파생된
 * 쌍둥이·유사 문항인지 판별합니다.
 * (/taxonomy-editor 의 '기타 - 문제은행 (파생)' 노출 차단용)
 */
export function isPendingBatchDerivedTwinRow(
  q: any,
  lineage?: Partial<
    Pick<SupersededLineageInfo, "draftBookTitles" | "publishedBookTitles" | "draftOnlyQuestionIds">
  > | null
): boolean {
  if (!q) return false;
  const tags = parseRawSourceTagsObject(q.raw_source_tags);
  if (tags) {
    const genVia = String(tags.generated_via || "").trim().toUpperCase();
    if (genVia === "ANTIGRAVITY_AGENT_QUOTA") {
      return true;
    }
    if (typeof tags.variant_slot === "number" && Boolean(tags.difficulty_shift)) {
      return true;
    }
    const gf =
      tags.generated_from &&
      typeof tags.generated_from === "object" &&
      !Array.isArray(tags.generated_from)
        ? tags.generated_from
        : null;
    if (gf) {
      const gfBook = normalizeBookTitle(gf.book_name);
      if (gfBook && isDraftEditionBookName(gfBook, lineage)) {
        return true;
      }
      const gfQid = String(gf.question_id || "").trim().toLowerCase();
      if (gfQid && lineage?.draftOnlyQuestionIds?.has(gfQid)) {
        return true;
      }
    }
  }
  const srcQid = String(q.source_question_id || "").trim().toLowerCase();
  if (srcQid && lineage?.draftOnlyQuestionIds?.has(srcQid)) {
    return true;
  }
  return false;
}

/**
 * '문제은행 (파생)' 묶음에서 대량 생성 중인 쌍둥이·유사 문항을 제외한 정상 노출 대상 question_id 집합(소문자)을 조회합니다.
 * 조회 실패 시 null을 반환하여 호출 측이 안전하게 폴백할 수 있게 합니다.
 */
export async function fetchAllowedDerivedBankQuestionIds(
  supabaseClient: SupabaseClient,
  lineage?: Partial<
    Pick<SupersededLineageInfo, "draftBookTitles" | "publishedBookTitles" | "draftOnlyQuestionIds">
  > | null
): Promise<Set<string> | null> {
  try {
    const allowed = new Set<string>();
    const fetchCol = async (col: "book_name" | "source_book_name") => {
      let cursor: string | null = null;
      while (true) {
        let q = supabaseClient
          .from("question_db")
          .select("question_id, raw_source_tags")
          .eq(col, DERIVED_BANK_BOOK_NAME)
          .or(POSTGREST_EXCLUDE_PENDING_BATCH_TWIN_OR)
          .order("question_id", { ascending: true })
          .limit(1000);
        if (cursor !== null) q = q.gt("question_id", cursor);
        const { data, error } = await q;
        if (error) throw error;
        if (!data || data.length === 0) break;
        for (const row of data as any[]) {
          const qid = String(row?.question_id || "").trim().toLowerCase();
          if (!qid) continue;
          if (!isPendingBatchDerivedTwinRow(row, lineage)) {
            allowed.add(qid);
          }
        }
        if (data.length < 1000) break;
        cursor = String((data[data.length - 1] as any)?.question_id || "");
        if (!cursor) break;
      }
    };
    await Promise.all([fetchCol("book_name"), fetchCol("source_book_name")]);
    return allowed;
  } catch (e) {
    console.warn("[questionLatestVersionFilter] 파생 문제은행 허용 목록 조회 경고:", e);
    return null;
  }
}

export const isHiddenQuestionRow = (q: any): boolean =>
  Boolean(q && (q.is_hidden === true || q.is_hidden === "Y" || q.is_hidden === "true"));

export const normalizeBookTitle = (raw: unknown): string =>
  raw === null || raw === undefined ? "" : String(raw).normalize("NFC").trim();

export const isOldEditionBookName = (name: unknown): boolean => {
  const s = normalizeBookTitle(name);
  if (!s) return false;
  return OLD_EDITION_RE.test(s);
};

export function isDraftEditionBookName(
  name: unknown,
  lineage?: Partial<Pick<SupersededLineageInfo, "draftBookTitles" | "publishedBookTitles">> | null
): boolean {
  const s = normalizeBookTitle(name);
  if (!s) return false;
  if (lineage?.publishedBookTitles?.has(s)) return false;
  if (lineage?.draftBookTitles?.has(s)) return true;
  return DRAFT_EDITION_BOOK_RE.test(s);
}

export function isDraftEditionQuestionRow(
  q: any,
  lineage?: Partial<
    Pick<SupersededLineageInfo, "draftBookTitles" | "publishedBookTitles" | "draftOnlyQuestionIds">
  > | null
): boolean {
  if (!q) return false;
  const qidLower = String(q.question_id || "").trim().toLowerCase();
  if (qidLower && lineage?.draftOnlyQuestionIds?.has(qidLower)) {
    return true;
  }
  const bundle = resolveCanonicalBookBundle(q);
  if (bundle && lineage?.publishedBookTitles?.has(bundle)) {
    return false;
  }
  if (bundle && isDraftEditionBookName(bundle, lineage)) {
    return true;
  }
  const bn = normalizeBookTitle(q.book_name);
  if (bn && !lineage?.publishedBookTitles?.has(bn) && isDraftEditionBookName(bn, lineage)) {
    return true;
  }
  const sb = normalizeBookTitle(q.source_book_name);
  if (sb && !lineage?.publishedBookTitles?.has(sb) && isDraftEditionBookName(sb, lineage)) {
    return true;
  }
  return false;
}

export const isCollectionBucketName = (name: unknown): boolean => {
  const s = normalizeBookTitle(name);
  if (!s) return true;
  if (s === "문제은행 (파생)" || isAcademyBankBookName(s)) return true;
  return COLLECTION_BUCKET_RE.test(s);
};

/**
 * 한 문항 행이 실제로 소속된 단일 대표 교재(묶음) 이름을 결정합니다.
 * - source_book_name 이 '(구판)'인데 book_name 이 신판 이름으로 남은 행(예: MAX/PRO 3-1 워크북 767건)은 '(구판)' 묶음에만 귀속
 * - book_name 과 source_book_name 이 모두 있고 서로 다른 경우(예: book_name='...워크북 추가문제'로 분리 이동된 68건)는 최신 지정값인 book_name 에만 귀속
 * - book_name 이 비어 있는 레거시 행은 source_book_name 에 귀속
 */
export function resolveCanonicalBookBundle(q: any): string {
  if (!q) return "";
  const sb = normalizeBookTitle(q.source_book_name);
  const bn = normalizeBookTitle(q.book_name);
  if (sb && isOldEditionBookName(sb) && (!bn || !isOldEditionBookName(bn))) {
    return sb;
  }
  if (bn) return bn;
  return sb;
}

export function isOldEditionRowForTarget(q: any, targetBook?: string): boolean {
  const normTarget = normalizeBookTitle(targetBook);
  // 사용자가 명시적으로 '(구판)' 묶음을 선택한 경우에는 해당 구판 문항을 정상 노출
  if (normTarget && isOldEditionBookName(normTarget)) {
    return false;
  }
  return (
    isOldEditionBookName(q?.source_book_name) ||
    isOldEditionBookName(q?.book_name) ||
    isOldEditionBookName(q?.pdf_source)
  );
}

export function getVariantRoleKeyForVersion(q: any): { roleKey: string; isDerived: boolean } {
  const qNum = String(q?.question_number || "").trim();
  const varMatch = qNum.match(/-((?:T|S)\d+)$/i);
  if (varMatch) {
    return { roleKey: `VAR_${varMatch[1].toUpperCase()}`, isDerived: true };
  }
  const deriv = String(q?.derivation_type || "").trim().toUpperCase();
  const pid = String(q?.parent_question_id || "").trim();
  const hasParent = Boolean(pid && pid.toLowerCase() !== "null" && pid.toLowerCase() !== "undefined");
  if (
    deriv === "DERIVED" ||
    deriv === "AI_GENERATED" ||
    deriv === "파생" ||
    deriv === "TWIN" ||
    deriv === "쌍둥이" ||
    deriv === "유사" ||
    deriv === "SIMILAR" ||
    hasParent
  ) {
    return {
      roleKey: `DERIV_${deriv || "DERIVED"}_${hasParent ? pid.toLowerCase() : String(q?.question_id || "")}`,
      isDerived: true,
    };
  }
  return { roleKey: "ORIG", isDerived: false };
}

/**
 * 레거시 Colab OCR 데이터는 sub_num = 0 인 채로 question_number 또는 question 본문 안에
 * (1), (2), (3) 서브번호가 포함된 경우가 많으므로 실제 서브문항 슬롯 번호를 정밀 추출합니다.
 */
export function extractEffectiveSubSlot(q: any): number {
  const explicitSub = parseInt(String(q?.sub_num ?? q?._tq_sub_num ?? "0"), 10) || 0;
  if (explicitSub > 0) return explicitSub;

  const qNum = String(q?.question_number ?? q?._tq_question_number ?? "").trim();
  const parenInNum = qNum.match(/\((\d+)\)/);
  if (parenInNum) {
    const n = parseInt(parenInNum[1], 10) || 0;
    if (n > 0) return n;
  }

  const rawTxt = String(q?.question || q?.text_question || "")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .trim();
  if (!rawTxt) return 0;

  const leadMatch = rawTxt.match(/^\s*\(([1-9]\d?)\)/);
  if (leadMatch) {
    return parseInt(leadMatch[1], 10) || 0;
  }

  // "물음에 답하세요.\n\n(1) ..." 또는 문장 종결 뒤 단독 "(2) ..." 패턴 추출
  const inlineMatches = Array.from(rawTxt.matchAll(/(?:^|[.?!]\s+|\n\s*)\(([1-9])\)\s+/g));
  if (inlineMatches.length === 1) {
    return parseInt(inlineMatches[0][1], 10) || 0;
  }
  if (inlineMatches.length > 1) {
    // 공통 지문 뒤에 마지막 서브발문 번호가 붙은 경우 마지막 번호 사용
    return parseInt(inlineMatches[inlineMatches.length - 1][1], 10) || 0;
  }

  return 0;
}

const stripVisualMetaAndLatex = (raw: unknown): string => {
  if (raw === null || raw === undefined) return "";
  return String(raw)
    .normalize("NFC")
    .replace(/\[(?:그림|이미지)\s*정보[\s\S]*?\]/g, " ")
    .replace(/\[(?:색칠|주황|노랑|빨강|파랑|초록):([^\[\]\n]+)\]/g, "$1")
    .replace(/==([^=\n]+)==/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/\\boxed\{\s*\\phantom\{[^}]*\}\s*\}/g, "□")
    .replace(/\\(?:square|Box)\b/g, "□")
    .replace(/\\(?:text|mathrm|mathbf|mathsf|textbf)\{([^}]*)\}/g, "$1")
    .replace(/\\(?:dfrac|frac)\{([^}]*)\}\{([^}]*)\}/g, "$1/$2")
    .replace(/\\times\b/g, "×")
    .replace(/\\div\b/g, "÷")
    .replace(/\\cdot\b/g, "·")
    .replace(/\^\s*\\circ\b|\^\{\\circ\}/g, "°")
    .replace(/\\[a-zA-Z]+/g, " ")
    // 한글 자모(ㄱ-ㅎ), 원문자(㉠-㉻, ①-⑳), 도형 기호(○●△▲□■◇◆☆★)를 반드시 보존하여 소문항 오병합 방지
    .replace(/[^0-9a-zA-Z가-힣ㄱ-ㅎㅏ-ㅣ\u3200-\u327F\u2460-\u2473○●△▲□■◇◆☆★]/g, "")
    .toLowerCase();
};

export function normalizeFullQuestionTextForVersion(q: any): string {
  const p1 = stripVisualMetaAndLatex(q?.question ?? q?.text_question ?? q?.question_1 ?? "");
  const p2 = stripVisualMetaAndLatex(q?.question_2 ?? "");
  return `${p1}${p2}`;
}

/**
 * "물음에 답하세요." 이후 실제 하위 질문 텍스트만 분리 정규화 (STEP 1/2/3 단계형 문항 오병합 방지용)
 */
function normalizeSubPromptPortion(q: any): string {
  const fullRaw = `${q?.question ?? q?.text_question ?? ""} ${q?.question_2 ?? ""}`.normalize("NFC");
  const splitIdx = fullRaw.search(/물음에\s*답하(?:세요|시오)\s*[.?!]?/);
  if (splitIdx >= 0) {
    const after = fullRaw.slice(splitIdx).replace(/^물음에\s*답하(?:세요|시오)\s*[.?!]?\s*/, "");
    const normAfter = stripVisualMetaAndLatex(after);
    if (normAfter.length >= 4) return normAfter;
  }
  return normalizeFullQuestionTextForVersion(q);
}

export function diceBigramSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return a === b ? 1 : 0;
  const setA = new Set<string>();
  for (let i = 0; i < a.length - 1; i++) setA.add(a.slice(i, i + 2));
  const setB = new Set<string>();
  for (let i = 0; i < b.length - 1; i++) setB.add(b.slice(i, i + 2));
  let inter = 0;
  setA.forEach((g) => {
    if (setB.has(g)) inter++;
  });
  return (2 * inter) / (setA.size + setB.size);
}

const parseTimestampMs = (raw: unknown): number => {
  if (!raw) return 0;
  const ms = Date.parse(String(raw));
  return Number.isFinite(ms) ? ms : 0;
};

const hasValidImageUrl = (url: unknown): boolean => {
  if (!url || typeof url !== "string") return false;
  const t = url.trim();
  return Boolean(t && t !== "null" && t !== "undefined");
};

/**
 * 동일 문항의 여러 판본·중복 행 중 어느 행이 최신/정본인지 결정하는 우선순위 점수
 * (주의: 2026-11-28 일괄 마이그레이션으로 구버전 행들의 updated_at 이 동일 시각으로 갱신된 이력이 있으므로
 *  타임스탬프 비교 시에는 반드시 created_at 을 updated_at 보다 우선합니다.)
 */
export function scoreQuestionVersion(
  q: any,
  options?: {
    targetBook?: string;
    placedQidSet?: Set<string> | null;
    supersededIds?: Set<string> | null;
  }
): number {
  if (!q) return -1e9;
  const qidLower = String(q.question_id || "").trim().toLowerCase();
  const normTarget = normalizeBookTitle(options?.targetBook);
  let score = 0;

  if (options?.placedQidSet && qidLower && options.placedQidSet.has(qidLower)) {
    score += 10_000;
  }
  if (options?.supersededIds && qidLower && options.supersededIds.has(qidLower)) {
    score -= 8_000;
  }
  if (isOldEditionRowForTarget(q, normTarget)) {
    score -= 6_000;
  }
  if (q.origin_question_id && String(q.origin_question_id).trim()) {
    score += 1_500;
  }

  const bn = normalizeBookTitle(q.book_name);
  if (bn) {
    score += 500;
    if (normTarget && bn === normTarget) score += 300;
  }

  const imgUrl = String(q.image_url ?? q.image_1_url ?? "").trim();
  if (hasValidImageUrl(imgUrl)) {
    score += 350;
    if (imgUrl.includes("ingest/")) score += 450; // 300dpi 최신 인디자인 크롭 이미지 우선
  }

  const ans = String(q.answer ?? q.answer_1 ?? "").trim();
  if (ans && ans.toLowerCase() !== "none" && ans.toLowerCase() !== "null") {
    score += 140;
  }

  const tax = String(q.taxonomy_id || "").trim();
  if (tax && tax !== "미분류" && tax.toLowerCase() !== "null") {
    score += 90;
  }

  if (q.is_human_verified === true) {
    score += 80;
  }

  // created_at 최신순 가중치 (일 단위 ~ 초 단위 미세 가점, 최대 약 +400점 범위 내)
  const createdMs = parseTimestampMs(q.created_at);
  if (createdMs > 0) {
    // 2026-01-01 기준 경과 일수 * 1.2 (약 1년 = 438점 -> 3개월 차이면 약 +110점)
    const base2026 = 1767225600000;
    score += Math.max(-200, Math.min(600, ((createdMs - base2026) / 86_400_000) * 1.2));
  }

  return score;
}

export function compareQuestionVersionPriority(
  a: any,
  b: any,
  options?: {
    targetBook?: string;
    placedQidSet?: Set<string> | null;
    supersededIds?: Set<string> | null;
  }
): number {
  const diff = scoreQuestionVersion(b, options) - scoreQuestionVersion(a, options);
  if (Math.abs(diff) > 0.001) return diff;
  const cDiff = parseTimestampMs(b?.created_at) - parseTimestampMs(a?.created_at);
  if (cDiff !== 0) return cDiff;
  const uDiff = parseTimestampMs(b?.updated_at) - parseTimestampMs(a?.updated_at);
  if (uDiff !== 0) return uDiff;
  return String(b?.question_id || "").localeCompare(String(a?.question_id || ""));
}

function isDifferentUploadBatch(a: any, b: any, placedQidSet?: Set<string> | null): boolean {
  const idA = String(a?.question_id || "").trim().toLowerCase();
  const idB = String(b?.question_id || "").trim().toLowerCase();
  if (placedQidSet && placedQidSet.size > 0 && placedQidSet.has(idA) !== placedQidSet.has(idB)) {
    return true;
  }
  const hasBnA = Boolean(normalizeBookTitle(a?.book_name));
  const hasBnB = Boolean(normalizeBookTitle(b?.book_name));
  if (hasBnA !== hasBnB) return true;

  const pdfA = normalizeBookTitle(a?.pdf_source);
  const pdfB = normalizeBookTitle(b?.pdf_source);
  if (pdfA && pdfB && pdfA !== pdfB) return true;

  const tsA = parseTimestampMs(a?.created_at);
  const tsB = parseTimestampMs(b?.created_at);
  if (tsA > 0 && tsB > 0 && Math.abs(tsA - tsB) > 5 * 60 * 1000) {
    return true;
  }
  return false;
}

const normalizeSlotQuestionNum = (q: any): string => {
  const raw = String(q?._tq_question_number ?? q?.question_number ?? "")
    .normalize("NFC")
    .trim()
    .replace(/번$/g, "")
    .trim();
  // "22(1)" 과 "22" + sub_num=1 이 동일 슬롯으로 매칭되도록 괄호 서브번호 제거 (서브번호는 extractEffectiveSubSlot에서 분리)
  return raw.replace(/\(\d+\)\s*$/, "").trim().toLowerCase();
};

const extractSlotPageNum = (q: any): number => {
  const p =
    q?._tq_page_number ??
    q?.final_printed_page ??
    q?.detected_page_num ??
    q?.page_number ??
    "0";
  return parseInt(String(p).replace(/[^0-9]/g, ""), 10) || 0;
};

/**
 * 단일 교재(묶음) 내부에서 구판·초안 고아·개편 이전본·중복 업로드본을 제거하고 최신 버전만 반환합니다.
 */
export function filterLatestQuestionsForBook<T extends Record<string, any> = any>(
  rows: T[],
  options?: FilterLatestBookOptions
): FilterLatestBookResult<T> {
  const supersededByMap = new Map<string, string>();
  if (!Array.isArray(rows) || rows.length === 0) {
    return { latestRows: [], hiddenLegacyRows: [], hiddenCount: 0, supersededByMap };
  }

  const normTarget = normalizeBookTitle(options?.targetBook);
  const placedQidSet = new Set<string>();
  if (options?.placedQidSet) {
    for (const id of options.placedQidSet) {
      if (id) placedQidSet.add(String(id).trim().toLowerCase());
    }
  }
  const isManagedDraft = Boolean(options?.isManagedDraft && placedQidSet.size > 0);

  const hiddenLegacyRows: T[] = [];
  const externalTreeRows: T[] = [];
  let candidates: T[] = [];

  // 1) 숨김(is_hidden) 및 타 묶음/구판 오혼입(book_name vs source_book_name 불일치), 초안 고아 문항 1차 분리
  for (const q of rows) {
    if (!q || !q.question_id) continue;
    const qidLower = String(q.question_id).trim().toLowerCase();
    if (!qidLower) continue;

    if (isHiddenQuestionRow(q)) {
      hiddenLegacyRows.push(q);
      continue;
    }

    const isPlaced = placedQidSet.has(qidLower);
    const sb = normalizeBookTitle(q.source_book_name);
    const bn = normalizeBookTitle(q.book_name);
    const matchesTargetDirectly = !normTarget || sb === normTarget || bn === normTarget;

    // /taxonomy-editor 3단계에서 부모·쌍둥이 트리 표시를 위해 외부 묶음에서 불러온 연결 문항은 보존
    if (normTarget && !isPlaced && !matchesTargetDirectly) {
      externalTreeRows.push(q);
      continue;
    }

    // 초안(DRAFT) 교재는 textbook_question 수록 문항만 정본으로 인정 (과거 배치의 고아 문항 제거)
    if (isManagedDraft && !isPlaced) {
      const { isDerived } = getVariantRoleKeyForVersion(q);
      const pidLower = String(q.parent_question_id || "").trim().toLowerCase();
      if (!(isDerived && pidLower && placedQidSet.has(pidLower))) {
        hiddenLegacyRows.push(q);
        continue;
      }
    }

    // '(구판)' 행이 신판 book_name 을 달고 섞여 들어오거나, 다른 세부 묶음으로 이동된 별칭 행 배제
    if (normTarget && !isPlaced) {
      if (isOldEditionRowForTarget(q, normTarget)) {
        hiddenLegacyRows.push(q);
        continue;
      }
      const canonicalBundle = resolveCanonicalBookBundle(q);
      if (canonicalBundle && canonicalBundle !== normTarget) {
        hiddenLegacyRows.push(q);
        continue;
      }
    }

    candidates.push(q);
  }

  if (candidates.length <= 1) {
    return {
      latestRows: [...candidates, ...externalTreeRows],
      hiddenLegacyRows,
      hiddenCount: hiddenLegacyRows.length,
      supersededByMap,
    };
  }

  // 2) 교재 통째 재업로드 감지 (예: 문제해결사 pull up C1단계 ①/②권 — 구버전은 book_name=NULL, 신버전은 book_name=교재명 전체 적재)
  if (normTarget && !isCollectionBucketName(normTarget)) {
    const withBnOrig: T[] = [];
    const legacyNullBnPdfOrig: T[] = [];
    for (const q of candidates) {
      const { isDerived } = getVariantRoleKeyForVersion(q);
      if (isDerived) continue;
      const bn = normalizeBookTitle(q.book_name);
      const sb = normalizeBookTitle(q.source_book_name);
      const pdf = normalizeBookTitle(q.pdf_source);
      const qidLower = String(q.question_id).trim().toLowerCase();
      if (bn === normTarget) {
        withBnOrig.push(q);
      } else if (!bn && sb === normTarget && pdf && !placedQidSet.has(qidLower)) {
        legacyNullBnPdfOrig.push(q);
      }
    }

    if (
      withBnOrig.length >= 40 &&
      legacyNullBnPdfOrig.length >= 40 &&
      withBnOrig.length >= legacyNullBnPdfOrig.length * 0.7
    ) {
      const maxNewTs = Math.max(...withBnOrig.map((r) => parseTimestampMs(r.created_at)));
      const maxOldTs = Math.max(...legacyNullBnPdfOrig.map((r) => parseTimestampMs(r.created_at)));
      if (maxNewTs > maxOldTs + 5 * 60 * 1000) {
        const dropSet = new Set<T>(legacyNullBnPdfOrig);
        hiddenLegacyRows.push(...legacyNullBnPdfOrig);
        candidates = candidates.filter((q) => !dropSet.has(q));
      }
    }
  }

  // 3) 명시적 개편 계보(origin_question_id / REVISION_OF) 구버전 은닉
  const inSetSuperseded = new Set<string>();
  for (const q of candidates) {
    const originId = String(q.origin_question_id || "").trim().toLowerCase();
    if (originId && originId !== "null" && originId !== "undefined") {
      inSetSuperseded.add(originId);
      supersededByMap.set(originId, String(q.question_id).trim());
    }
  }

  if (inSetSuperseded.size > 0 || (options?.supersededIds && options.supersededIds.size > 0)) {
    const nextCandidates: T[] = [];
    for (const q of candidates) {
      const qidLower = String(q.question_id).trim().toLowerCase();
      const isSupersededHere = inSetSuperseded.has(qidLower);
      // 다른 초안 교재에서 개편본이 만들어졌더라도 현재 출간 교재의 정식 수록(placedQidSet) 문항이면 현재 교재에서는 유지
      const isSupersededGlobally =
        Boolean(options?.supersededIds?.has(qidLower)) && !placedQidSet.has(qidLower);
      if (isSupersededHere || isSupersededGlobally) {
        hiddenLegacyRows.push(q);
      } else {
        nextCandidates.push(q);
      }
    }
    candidates = nextCandidates;
  }

  // 4) 동일 슬롯(쪽 + 문항번호 + 유효 서브번호 + 소서브번호 + 파생역할) 중복/구버전 병합
  const isCollection = isCollectionBucketName(normTarget);
  const scoreOpts = {
    targetBook: normTarget,
    placedQidSet,
    supersededIds: options?.supersededIds || null,
  };

  const slotGroups = new Map<string, T[]>();
  const passthroughRows: T[] = [];

  for (const q of candidates) {
    const { roleKey } = getVariantRoleKeyForVersion(q);
    const pageNum = extractSlotPageNum(q);
    const qNum = normalizeSlotQuestionNum(q);
    const effSub = extractEffectiveSubSlot(q);
    const subSub = parseInt(String(q._tq_sub_sub_num ?? q.sub_sub_num ?? "0"), 10) || 0;

    if (pageNum > 0 && qNum && qNum !== "new") {
      const slotKey = `${roleKey}::${pageNum}::${qNum}::${effSub}::${subSub}`;
      const bucket = slotGroups.get(slotKey);
      if (bucket) bucket.push(q);
      else slotGroups.set(slotKey, [q]);
    } else {
      passthroughRows.push(q);
    }
  }

  let postSlotCandidates: T[] = [...passthroughRows];

  slotGroups.forEach((group) => {
    if (group.length === 1) {
      postSlotCandidates.push(group[0]);
      return;
    }

    const sorted = [...group].sort((a, b) => compareQuestionVersionPriority(a, b, scoreOpts));
    const winners: T[] = [];

    for (const cand of sorted) {
      const candQNum = normalizeSlotQuestionNum(cand);
      const candFull = normalizeFullQuestionTextForVersion(cand);
      const candSubPrompt = normalizeSubPromptPortion(cand);
      const candAns = stripVisualMetaAndLatex(cand.answer ?? cand.answer_1 ?? "");
      const hasMultiStepPrompt = MULTI_STEP_PROMPT_RE.test(candFull);

      let collapsedInto: T | null = null;

      for (const win of winners) {
        const winIdLower = String(win.question_id || "").trim().toLowerCase();
        const candIdLower = String(cand.question_id || "").trim().toLowerCase();
        // textbook_question 에 각각 정식 수록된 두 문항은 고유 placement_key 를 가진 별개 문항이므로 절대 병합하지 않음
        if (placedQidSet.has(winIdLower) && placedQidSet.has(candIdLower)) {
          continue;
        }

        const winFull = normalizeFullQuestionTextForVersion(win);
        const winSubPrompt = normalizeSubPromptPortion(win);
        const winAns = stripVisualMetaAndLatex(win.answer ?? win.answer_1 ?? "");
        const diffBatch = isDifferentUploadBatch(win, cand, placedQidSet);

        // 동일 배치에서 서로 다른 인제스트 크롭 이미지(ingest/*)나 서로 다른 visual_desc 를 가진 경우는 별개 시각 문항으로 보호
        if (!diffBatch) {
          const winImg = String(win.image_url || "").trim();
          const candImg = String(cand.image_url || "").trim();
          if (winImg && candImg && winImg !== candImg) {
            continue;
          }
          const winVd = stripVisualMetaAndLatex(win.visual_desc || "");
          const candVd = stripVisualMetaAndLatex(cand.visual_desc || "");
          if (winVd && candVd && winVd !== candVd) {
            continue;
          }
        }

        if (isCollection || candQNum === "q") {
          // 비번호 개념빈칸('Q') 또는 평가·파생 모음집은 지문이 완전히 같고 정답이 충돌하지 않을 때만 중복 제거
          if (
            candFull.length >= 8 &&
            candFull === winFull &&
            (!candAns || !winAns || candAns === winAns || diffBatch)
          ) {
            collapsedInto = win;
            break;
          }
          continue;
        }

        // 일반 교재 번호 슬롯:
        // (A) 동일 배치 내 중복 적재 (예: 동일 지문이 2~6회 중복 들어간 행)
        if (!hasMultiStepPrompt && candFull.length >= 8 && winFull.length >= 8) {
          const fullSim = diceBigramSimilarity(candFull, winFull);
          if (fullSim >= 0.95) {
            collapsedInto = win;
            break;
          }
        } else if (hasMultiStepPrompt && candFull.length >= 8 && candFull === winFull) {
          // "물음에 답하세요." 단계형 문항은 전체 텍스트가 100% 같을 때만 동일 배치 중복으로 판정 (STEP 1/2/3 보호)
          if (!candAns || !winAns || candAns === winAns || diffBatch) {
            collapsedInto = win;
            break;
          }
        }

        // (B) 서로 다른 업로드 배치/PDF(예: 1교 vs 2교, 구업로드 vs 신업로드)에서 같은 쪽·번호 문항이 갱신된 경우
        if (diffBatch && candSubPrompt.length >= 6 && winSubPrompt.length >= 6) {
          const subSim = diceBigramSimilarity(candSubPrompt, winSubPrompt);
          if (subSim >= 0.68) {
            collapsedInto = win;
            break;
          }
        }
      }

      if (collapsedInto) {
        hiddenLegacyRows.push(cand);
        supersededByMap.set(
          String(cand.question_id).trim().toLowerCase(),
          String(collapsedInto.question_id).trim()
        );
      } else {
        winners.push(cand);
      }
    }

    postSlotCandidates.push(...winners);
  });

  // 5) 판본 간 쪽번호가 1~2쪽 밀린 이종 배치(diffBatch) 구체 지문(24자 이상) 중복 병합
  if (!isCollection && postSlotCandidates.length > 1) {
    const sortedAll = [...postSlotCandidates].sort((a, b) =>
      compareQuestionVersionPriority(a, b, scoreOpts)
    );
    const bySubAndRole = new Map<string, T[]>();
    const keptFinal = new Set<T>();

    for (const cand of sortedAll) {
      const { roleKey } = getVariantRoleKeyForVersion(cand);
      const effSub = extractEffectiveSubSlot(cand);
      const subSub = parseInt(String(cand._tq_sub_sub_num ?? cand.sub_sub_num ?? "0"), 10) || 0;
      const candFull = normalizeFullQuestionTextForVersion(cand);

      if (candFull.length < 24 || GENERIC_REFLECTION_RE.test(candFull)) {
        keptFinal.add(cand);
        continue;
      }

      const key = `${roleKey}::${effSub}::${subSub}`;
      const bucket = bySubAndRole.get(key) || [];
      const candIdLower = String(cand.question_id || "").trim().toLowerCase();
      const candPage = extractSlotPageNum(cand);
      const candAns = stripVisualMetaAndLatex(cand.answer ?? cand.answer_1 ?? "");
      const candVd = stripVisualMetaAndLatex(cand.visual_desc || "");
      let matchedWinner: T | null = null;

      for (const win of bucket) {
        const winIdLower = String(win.question_id || "").trim().toLowerCase();
        if (placedQidSet.has(winIdLower) && placedQidSet.has(candIdLower)) continue;
        if (!isDifferentUploadBatch(win, cand, placedQidSet)) continue;

        const winPage = extractSlotPageNum(win);
        if (candPage > 0 && winPage > 0 && Math.abs(candPage - winPage) > 4) continue;

        const winAns = stripVisualMetaAndLatex(win.answer ?? win.answer_1 ?? "");
        if (candAns && winAns && candAns !== winAns) continue;

        const winVd = stripVisualMetaAndLatex(win.visual_desc || "");
        if (candVd && winVd && candVd !== winVd) continue;

        const winFull = normalizeFullQuestionTextForVersion(win);
        if (candFull === winFull) {
          matchedWinner = win;
          break;
        }
      }

      if (matchedWinner) {
        hiddenLegacyRows.push(cand);
        supersededByMap.set(
          String(cand.question_id).trim().toLowerCase(),
          String(matchedWinner.question_id).trim()
        );
      } else {
        bucket.push(cand);
        bySubAndRole.set(key, bucket);
        keptFinal.add(cand);
      }
    }

    postSlotCandidates = postSlotCandidates.filter((q) => keptFinal.has(q));
  }

  // 외부 트리 문항 중, 이미 은닉된 구버전 부모에만 매달린 고아 자식이 아닌 항목만 합류
  const hiddenQidLowerSet = new Set(
    hiddenLegacyRows.map((r) => String(r.question_id || "").trim().toLowerCase())
  );
  const validExternalRows = externalTreeRows.filter((ext) => {
    const pid = String(ext.parent_question_id || "").trim().toLowerCase();
    if (pid && hiddenQidLowerSet.has(pid)) return false;
    return !isHiddenQuestionRow(ext);
  });

  return {
    latestRows: [...postSlotCandidates, ...validExternalRows],
    hiddenLegacyRows,
    hiddenCount: hiddenLegacyRows.length,
    supersededByMap,
  };
}

/**
 * 단원·유형 검색 등 여러 교재가 섞인 문제 풀(/exam/step2, /competency-mapper, 전자칠판 브리지 등)에서
 * 구판·초안 고아·개편 구버전·중복 업로드 문항을 일괄 제거하고 최신 버전만 반환합니다.
 */
export function filterLatestQuestionsAcrossPool<T extends Record<string, any> = any>(
  rows: T[],
  options?: FilterLatestPoolOptions
): T[] {
  if (!Array.isArray(rows) || rows.length === 0) return [];

  const allowOldEdition = Boolean(options?.allowOldEdition);
  const allowDraftEdition = Boolean(options?.allowDraftEdition);
  const lineage = options?.lineage || cachedLineageMemory || null;

  // 풀 내부에서도 origin_question_id 가 가리키는 구버전 ID 즉시 수집
  const combinedSuperseded = new Set<string>();
  if (lineage?.publishedSupersededIds) {
    lineage.publishedSupersededIds.forEach((id) => combinedSuperseded.add(id));
  }
  if (options?.supersededIds) {
    options.supersededIds.forEach((id) => combinedSuperseded.add(String(id).trim().toLowerCase()));
  }
  for (const q of rows) {
    if (!q || isHiddenQuestionRow(q)) continue;
    const originId = String(q.origin_question_id || "").trim().toLowerCase();
    if (originId && originId !== "null" && originId !== "undefined") {
      combinedSuperseded.add(originId);
    }
  }

  // 대표 교재별로 그룹핑하여 교재 내 최신 버전 판별 수행
  const byBundle = new Map<string, T[]>();
  const orderIndex = new Map<T, number>();

  for (let i = 0; i < rows.length; i++) {
    const q = rows[i];
    if (!q || !q.question_id || isHiddenQuestionRow(q)) continue;

    if (!allowOldEdition && isOldEditionRowForTarget(q)) {
      continue;
    }

    if (!allowDraftEdition && isDraftEditionQuestionRow(q, lineage)) {
      continue;
    }

    const qidLower = String(q.question_id).trim().toLowerCase();
    if (combinedSuperseded.has(qidLower)) {
      continue;
    }

    const bundle = resolveCanonicalBookBundle(q) || "__UNBUNDLED__";

    if (!allowDraftEdition && bundle !== "__UNBUNDLED__" && isDraftEditionBookName(bundle, lineage)) {
      continue;
    }

    // 초안(DRAFT) 교재 문항이 명시적 허용(allowDraftEdition)으로 풀에 포함된 경우에도 유효 수록 문항만 허용
    if (lineage?.draftBookTitles?.has(bundle)) {
      const placedSet = lineage.draftPlacedQidsByTitle.get(bundle);
      if (placedSet && placedSet.size > 0 && !placedSet.has(qidLower)) {
        continue;
      }
    }

    orderIndex.set(q, i);
    const arr = byBundle.get(bundle);
    if (arr) arr.push(q);
    else byBundle.set(bundle, [q]);
  }

  const survivors: T[] = [];
  byBundle.forEach((group, bundle) => {
    const targetBook = bundle === "__UNBUNDLED__" ? "" : bundle;
    const isDraft = Boolean(targetBook && lineage?.draftBookTitles?.has(targetBook));
    const placedSet = targetBook ? lineage?.draftPlacedQidsByTitle.get(targetBook) || null : null;
    const { latestRows } = filterLatestQuestionsForBook(group, {
      targetBook,
      placedQidSet: placedSet,
      isManagedDraft: isDraft && Boolean(placedSet && placedSet.size > 0),
      supersededIds: combinedSuperseded,
    });
    survivors.push(...latestRows);
  });

  survivors.sort((a, b) => (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0));
  return survivors;
}

// 서버·클라이언트 공용 경량 메모리 캐시 (60초 TTL — DB 부하 제로화)
const LINEAGE_CACHE_TTL_MS = 60 * 1000;
let cachedLineageMemory: SupersededLineageInfo | null = null;
let inflightLineagePromise: Promise<SupersededLineageInfo> | null = null;

export function invalidateSupersededLineageCache(): void {
  cachedLineageMemory = null;
}

// DB(PostgREST)는 .limit() 값과 상관없이 한 번에 최대 1,000행만 돌려준다
const DB_PAGE_SIZE = 1000;
const LINEAGE_CONCURRENCY = 8;

async function runInBatches<T>(tasks: Array<() => PromiseLike<T>>): Promise<T[]> {
  const out: T[] = [];
  for (let i = 0; i < tasks.length; i += LINEAGE_CONCURRENCY) {
    out.push(...(await Promise.all(tasks.slice(i, i + LINEAGE_CONCURRENCY).map((task) => task()))));
  }
  return out;
}

/** 초안 교재들의 수록 문항을 끝까지 읽는다 */
async function fetchAllDraftPlacements(supabaseClient: SupabaseClient, draftIds: string[]): Promise<any[]> {
  const page = async (from: number) => {
    const { data, count, error } = await supabaseClient
      .from("textbook_question")
      .select("book_id, question_id", from === 0 ? { count: "exact" } : undefined)
      .in("book_id", draftIds)
      .order("tq_id", { ascending: true })
      .range(from, from + DB_PAGE_SIZE - 1);
    if (error) throw error;
    return { rows: data || [], count };
  };
  const first = await page(0);
  const rest: Array<() => Promise<{ rows: any[]; count: number | null }>> = [];
  for (let from = DB_PAGE_SIZE; from < (first.count ?? 0); from += DB_PAGE_SIZE) rest.push(() => page(from));
  return [first, ...(await runInBatches(rest))].flatMap((p) => p.rows);
}

/**
 * DB에서 개편 계보(origin_question_id, question_relation.REVISION_OF) 및
 * 초안(DRAFT) 교재의 유효 수록(textbook_question) 목록을 초경량 쿼리로 조회합니다.
 */
export async function fetchSupersededLineageInfo(
  supabaseClient: SupabaseClient,
  forceRefresh: boolean = false
): Promise<SupersededLineageInfo> {
  if (
    !forceRefresh &&
    cachedLineageMemory &&
    Date.now() - cachedLineageMemory.fetchedAt < LINEAGE_CACHE_TTL_MS
  ) {
    return cachedLineageMemory;
  }
  if (!forceRefresh && inflightLineagePromise) {
    return inflightLineagePromise;
  }

  inflightLineagePromise = (async () => {
    const publishedSupersededIds = new Set<string>();
    const allSupersededByMap = new Map<string, string>();
    const publishedBookTitles = new Set<string>();
    const draftBookTitles = new Set<string>();
    const draftPlacedQidsByTitle = new Map<string, Set<string>>();
    const draftOnlyQuestionIds = new Set<string>();

    try {
      const [originRes, allTbRes, relRes] = await Promise.all([
        supabaseClient
          .from("question_db")
          .select("question_id, origin_question_id, book_name, source_book_name, is_hidden")
          .not("origin_question_id", "is", null)
          .limit(5000),
        supabaseClient
          .from("textbook")
          .select("book_id, title, edition_status")
          .limit(3000),
        supabaseClient
          .from("question_relation")
          .select("from_question_id, to_question_id")
          .eq("relation_type", "REVISION_OF")
          .limit(5000),
      ]);

      const draftBookIdToTitle = new Map<string, string>();
      const nonDraftBookIdSet = new Set<string>();
      const rawDraftTitles = new Set<string>();
      if (Array.isArray(allTbRes.data)) {
        for (const tb of allTbRes.data) {
          const title = normalizeBookTitle(tb?.title);
          const bid = String(tb?.book_id || "").trim();
          const status = String(tb?.edition_status || "").trim().toUpperCase();
          if (status === "DRAFT") {
            if (title) rawDraftTitles.add(title);
            if (bid && title) draftBookIdToTitle.set(bid, title);
          } else {
            if (title) publishedBookTitles.add(title);
            if (bid) nonDraftBookIdSet.add(bid);
          }
        }
      }
      rawDraftTitles.forEach((title) => {
        if (!publishedBookTitles.has(title)) {
          draftBookTitles.add(title);
        }
      });

      if (draftBookIdToTitle.size > 0) {
        const draftIds = Array.from(draftBookIdToTitle.keys());
        const allDraftPlacedLowerToOrig = new Map<string, string>();
        for (const row of await fetchAllDraftPlacements(supabaseClient, draftIds)) {
          const title = draftBookIdToTitle.get(String(row?.book_id || "").trim());
          const rawQid = String(row?.question_id || "").trim();
          const qid = rawQid.toLowerCase();
          if (!qid) continue;
          allDraftPlacedLowerToOrig.set(qid, rawQid);
          if (!title) continue;
          let set = draftPlacedQidsByTitle.get(title);
          if (!set) {
            set = new Set<string>();
            draftPlacedQidsByTitle.set(title, set);
          }
          set.add(qid);
        }

        // 초안(DRAFT) 교재에 수록된 question_id 중, 기존 출간/보관 교재에도 함께 연결(LINK_EXISTING)된 문항은 보존하고
        // 오직 초안 교재에만 수록된 신규/개편 초안 전용 문항만 draftOnlyQuestionIds 에 분리
        const draftOrigIds = Array.from(allDraftPlacedLowerToOrig.values());
        const sharedWithPublishedLower = new Set<string>();
        const sharedQueries: Array<() => PromiseLike<any[]>> = [];
        for (let i = 0; i < draftOrigIds.length; i += 200) {
          const chunk = draftOrigIds.slice(i, i + 200);
          sharedQueries.push(async () => {
            const { data, error } = await supabaseClient
              .from("textbook_question")
              .select("book_id, question_id")
              .in("question_id", chunk)
              .limit(DB_PAGE_SIZE);
            if (error) throw error;
            return data || [];
          });
        }
        for (const pr of (await runInBatches(sharedQueries)).flat()) {
          const pBid = String(pr?.book_id || "").trim();
          const pQid = String(pr?.question_id || "").trim().toLowerCase();
          if (pQid && pBid && !draftBookIdToTitle.has(pBid) && (nonDraftBookIdSet.size === 0 || nonDraftBookIdSet.has(pBid))) {
            sharedWithPublishedLower.add(pQid);
          }
        }
        allDraftPlacedLowerToOrig.forEach((_orig, qidLower) => {
          if (!sharedWithPublishedLower.has(qidLower)) {
            draftOnlyQuestionIds.add(qidLower);
          }
        });
      }

      if (Array.isArray(originRes.data)) {
        for (const r of originRes.data) {
          if (!r || isHiddenQuestionRow(r)) continue;
          const newId = String(r.question_id || "").trim();
          const oldId = String(r.origin_question_id || "").trim().toLowerCase();
          if (!newId || !oldId) continue;
          allSupersededByMap.set(oldId, newId);
          const bundle = resolveCanonicalBookBundle(r);
          // 초안(DRAFT) 교재에서만 시험 중인 개편 문항은 정식 출간 전까지 기존 출간 교재 문항을 전역 풀에서 가리지 않음
          if (!draftBookTitles.has(bundle)) {
            publishedSupersededIds.add(oldId);
          }
        }
      }

      if (Array.isArray(relRes.data)) {
        for (const rel of relRes.data) {
          const fromId = String(rel?.from_question_id || "").trim();
          const toId = String(rel?.to_question_id || "").trim().toLowerCase();
          if (fromId && toId && !allSupersededByMap.has(toId)) {
            allSupersededByMap.set(toId, fromId);
          }
        }
      }
    } catch (e) {
      console.warn("[questionLatestVersionFilter] lineage 조회 경고(폴백 동작):", e);
    } finally {
      inflightLineagePromise = null;
    }

    const info: SupersededLineageInfo = {
      publishedSupersededIds,
      allSupersededByMap,
      publishedBookTitles,
      draftBookTitles,
      draftPlacedQidsByTitle,
      draftOnlyQuestionIds,
      fetchedAt: Date.now(),
    };
    cachedLineageMemory = info;
    return info;
  })();

  return inflightLineagePromise;
}
