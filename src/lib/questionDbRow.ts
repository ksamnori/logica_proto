// src/lib/questionDbRow.ts
// question_db 한 행을 만드는 공용 규칙 (서버·클라이언트 공용, 순수 함수)
// - /qdb-upload 페이지의 신규 삽입 행 규칙과 같은 정규화를 사용합니다. (값 정리 규칙을 바꿀 때는 두 곳을 함께 확인)
// - 원고 검수 반영(/api/manuscript-ingest), 개편 문항 생성(/api/question-bank/revision)에서 사용합니다.

import { extractV2QuestionColumns } from "@/lib/questionV2Utils";

export const normalizeNfc = (v: unknown): string | null => {
  if (v === null || v === undefined) return null;
  const s = String(v).normalize("NFC").trim();
  return s ? s : null;
};

/** 모든 LaTeX 분수 명령어(\frac)를 전자칠판 가독성 표준인 \dfrac 으로 통일합니다. */
export function upgradeLatexFracToDfrac(val: string): string {
  if (!val || !val.includes("frac")) return val;
  return val
    .replace(/\\frac(?![a-zA-Z])/g, "\\dfrac")
    .replace(/\\dd+frac(?![a-zA-Z])/g, "\\dfrac");
}

export function upgradeLatexFracNullable(val: unknown): string | null {
  if (val === null || val === undefined) return null;
  const s = String(val);
  return s ? upgradeLatexFracToDfrac(s) : null;
}

export function upgradeLatexFracDeep<T>(val: T): T {
  if (typeof val === "string") {
    return upgradeLatexFracToDfrac(val) as unknown as T;
  }
  if (Array.isArray(val)) {
    return val.map((item) => upgradeLatexFracDeep(item)) as unknown as T;
  }
  if (val && typeof val === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, any>)) {
      out[k] = upgradeLatexFracDeep(v);
    }
    return out as T;
  }
  return val;
}

export const safeJsonb = (val: unknown): any => {
  if (!val) return null;
  if (typeof val === "string") {
    try {
      return JSON.parse(val);
    } catch {
      return null;
    }
  }
  return typeof val === "object" ? val : null;
};

export const safeBoolean = (val: unknown, defaultVal: boolean): boolean => {
  if (val === true || val === "true") return true;
  if (val === false || val === "false") return false;
  return defaultVal;
};

export const safeInteger = (val: unknown, defaultVal: number | null = null): number | null => {
  const parsed = parseInt(String(val), 10);
  return isNaN(parsed) ? defaultVal : parsed;
};

export const clampVarchar = (val: unknown, maxLen = 20, fallback: string | null = null): string | null => {
  if (val === null || val === undefined) return fallback;
  const s = String(val).trim();
  if (!s || ["NONE", "NULL", "UNDEFINED"].includes(s.toUpperCase())) return fallback;
  return s.slice(0, maxLen);
};

export const mapDifficulty = (diff: unknown): string | null => {
  if (!diff) return null;
  const cleanDiff = String(diff).trim();
  if (cleanDiff === "중상") return "상";
  if (cleanDiff === "중하") return "중";
  const allowed = ["최상", "상", "중", "하", "최하"];
  return allowed.includes(cleanDiff) ? cleanDiff : null;
};

export const sanitizeTaxonomyLeafName = (val: unknown, maxLen = 100): string | null => {
  if (val === null || val === undefined) return null;
  let s = String(val).normalize("NFC").trim();
  if (!s || ["NONE", "NULL", "UNDEFINED"].includes(s.toUpperCase())) return null;
  if (/^(?:초등|중학|고등)학교\s*>\s*/.test(s)) {
    const parts = s.split(/\s*>\s*/).filter(Boolean);
    s = parts[parts.length - 1] || s;
  }
  return s.slice(0, maxLen);
};

export const sanitizeCurriculumId = (val: unknown): string | null => {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || ["NONE", "NULL", "미분류", "-"].includes(s.toUpperCase())) return null;
  const m = s.match(/[EMH]\d{2,3}(?:-[0-9A-Za-z]+)+/i);
  if (m) return m[0].toUpperCase();
  const tok = s.split(/[\s:()\[\]]+/)[0]?.trim() || "";
  return tok ? tok.slice(0, 50) : null;
};

export const sanitizeThinkingId = (val: unknown): string | null => {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || ["NONE", "NULL", "미분류", "-"].includes(s.toUpperCase())) return null;
  const m = s.match(/THK-\d{2}(?:-\d{2}){0,2}/i);
  if (m) return m[0].toUpperCase().slice(0, 20);
  return null;
};

export const sanitizeCognitiveLevel = (val: unknown): string | null => {
  if (val === null || val === undefined) return null;
  const s = String(val).trim();
  if (!s || s === "미지정" || ["NONE", "NULL"].includes(s.toUpperCase())) return null;
  if (s.includes("추론") || s.includes("문제")) return "추론 및 문제 해결";
  if (s.includes("적용") || s.includes("응용")) return "적용 및 응용";
  if (s.includes("이해") || s.includes("연산")) return "이해 및 연산";
  return s.slice(0, 20);
};

export const sanitizeProblemType = (val: unknown): string | null => {
  if (val === null || val === undefined) return null;
  const s = String(val).trim().toUpperCase();
  if (!s || ["NONE", "NULL"].includes(s)) return null;
  if (s.includes("MULTIPLE_CHOICE") || s.includes("객관식")) return "MULTIPLE_CHOICE";
  if (s.includes("DESCRIPTIVE") || s.includes("서술형")) return "DESCRIPTIVE";
  if (s.includes("SUBJECTIVE") || s.includes("주관식") || s.includes("단답형")) return "SUBJECTIVE";
  return String(val).trim().slice(0, 20);
};

/** V3(판본·잠금) 및 출처 추적 마이그레이션 이후 추가된 question_db 선택 컬럼. 마이그레이션 전 DB에 보낼 때는 제거해야 함 */
export const V3_QUESTION_DB_COLUMN_KEYS = [
  "text_fingerprint",
  "visual_fingerprint",
  "source_fingerprint",
  "source_question_id",
] as const;

/**
 * 복제·수동 크롭·AI 파생 문항의 출처 원본 ID(source_question_id)를 정규화합니다.
 * - 시험지 임시 접미사(_added_N) 제거, 빈 값/'null'/'undefined' 필터링, 자기참조(selfQuestionId 동일) 원천 차단
 */
export function normalizeSourceQuestionId(
  val: unknown,
  selfQuestionId?: unknown
): string | null {
  if (val === null || val === undefined) return null;
  const cleaned = String(val)
    .trim()
    .replace(/_added_\d+$/i, "");
  if (!cleaned) return null;
  if (["null", "undefined", "none", "-"].includes(cleaned.toLowerCase())) {
    return null;
  }
  if (selfQuestionId !== null && selfQuestionId !== undefined) {
    const cleanSelf = String(selfQuestionId)
      .trim()
      .replace(/_added_\d+$/i, "");
    if (cleanSelf && cleaned === cleanSelf) return null;
  }
  return cleaned;
}

/** 서버만 바꿀 수 있는 잠금 관련 컬럼 (클라이언트 입력에서 항상 제거) */
export const SERVER_ONLY_QUESTION_DB_KEYS = [
  "content_locked",
  "locked_at",
  "lock_reason",
  "image_revision",
] as const;

export function stripV3QuestionColumns<T extends Record<string, any>>(row: T): Partial<T> {
  const copy: Record<string, any> = { ...row };
  for (const k of V3_QUESTION_DB_COLUMN_KEYS) delete copy[k];
  return copy as Partial<T>;
}

export function stripServerOnlyColumns<T extends Record<string, any>>(row: T): Partial<T> {
  const copy: Record<string, any> = { ...row };
  for (const k of SERVER_ONLY_QUESTION_DB_KEYS) delete copy[k];
  return copy as Partial<T>;
}

/** 파이프라인/업로드 JSON의 매칭용 지문 3종 + 출처 원본 ID(source_question_id, 값이 있을 때만) */
export function extractV3Fingerprints(q: Record<string, any>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of V3_QUESTION_DB_COLUMN_KEYS) {
    if (k === "source_question_id") continue;
    const v = q?.[k];
    if (typeof v === "string" && v.trim() && v.trim().toLowerCase() !== "null") {
      out[k] = v.trim();
    }
  }
  const tags = safeJsonb(q?.raw_source_tags) || safeJsonb(q?.source_tag);
  const resolvedSourceId = normalizeSourceQuestionId(
    q?.source_question_id ?? tags?.generated_from?.question_id,
    q?.question_id
  );
  if (resolvedSourceId) {
    out.source_question_id = resolvedSourceId;
  }
  return out;
}

/**
 * 업로드 JSON 한 문항 → question_db 신규 삽입 행
 * (/qdb-upload 의 questionsToUpsert 규칙과 동일 + V3 지문)
 */
export function buildQuestionDbInsertRow(q: Record<string, any>, finalBookName: string): Record<string, any> {
  const row: Record<string, any> = {
    question_id: q.question_id,
    item_id: q.item_id || null,
    parent_question_id: q.parent_question_id || null,
    pdf_source: normalizeNfc(q.pdf_source),
    detected_page_num: safeInteger(q.detected_page_num),
    final_printed_page: clampVarchar(q.final_printed_page, 20, null),
    question_number: clampVarchar(q.question_number, 20, null),
    sub_num: safeInteger(q.sub_num, 0),
    sub_sub_num: safeInteger(q.sub_sub_num, 0),
    problem_type: sanitizeProblemType(q.problem_type),
    difficulty: mapDifficulty(q.difficulty),
    solving_probability: safeInteger(q.solving_probability),
    question: upgradeLatexFracToDfrac(String(q.question || "")),
    question_2: upgradeLatexFracNullable(q.question_2),
    options: upgradeLatexFracDeep(safeJsonb(q.options)),
    answer: upgradeLatexFracNullable(q.answer),
    step_1_concept: upgradeLatexFracNullable(q.step_1_concept),
    step_2_approach: upgradeLatexFracNullable(q.step_2_approach),
    step_3_process: upgradeLatexFracNullable(q.step_3_process),
    step_4_conclusion: upgradeLatexFracNullable(q.step_4_conclusion),
    image_box: safeJsonb(q.image_box),
    image_url: q.image_url || null,
    image_type: clampVarchar(q.image_type, 20, null),
    is_new_trend: safeBoolean(q.is_new_trend, false),
    ai_status: clampVarchar(q.ai_status, 20, "대기"),
    exposure_tier: clampVarchar(q.exposure_tier, 20, "PUBLIC"),
    curriculum_type: clampVarchar(q.curriculum_type, 20, "COMMON"),
    related_question_ids: safeJsonb(q.related_question_ids),
    classification_status: clampVarchar(q.classification_status, 20, "PENDING"),
    engine_ver: clampVarchar(q.engine_ver, 20, null),
    derivation_type: clampVarchar(q.derivation_type, 20, null),
    group_id: clampVarchar(q.group_id, 50, null),
    taxonomy_id: sanitizeCurriculumId(q.taxonomy_id),
    taxonomy_name: sanitizeTaxonomyLeafName(q.taxonomy_name, 100),
    sub_taxonomy_id: sanitizeCurriculumId(q.sub_taxonomy_id),
    sub_taxonomy_name: sanitizeTaxonomyLeafName(q.sub_taxonomy_name, 100),
    cognitive_level: sanitizeCognitiveLevel(q.cognitive_level),
    verification_status: clampVarchar(q.verification_status, 20, "PENDING"),
    is_human_verified: safeBoolean(q.human_verified, false) || safeBoolean(q.is_human_verified, false),
    answer_image_box: safeJsonb(q.answer_image_box),
    answer_image_url: q.answer_image_url || null,
    answer_image_type: clampVarchar(q.answer_image_type, 20, null),
    thk_taxonomy_id: sanitizeThinkingId(q.thk_taxonomy_id),
    thk_taxonomy_name: clampVarchar(q.thk_taxonomy_name, 100, null),
    is_hidden: safeBoolean(q.is_hidden, false),
    parent_relations: safeJsonb(q.parent_relations),
    raw_source_tags: safeJsonb(q.raw_source_tags) || safeJsonb(q.source_tag),
    explanation: upgradeLatexFracNullable(q.explanation),
    solution: upgradeLatexFracNullable(q.solution),
    image_2_box:
      typeof q.image_2_box === "string" ? q.image_2_box : q.image_2_box ? JSON.stringify(q.image_2_box) : null,
    image_2_url: q.image_2_url || null,
    image_2_type: clampVarchar(q.image_2_type, 20, null),
    answer_image_2_url: q.answer_image_2_url || null,
    ai_gradable: safeBoolean(q.ai_gradable, true),
    book_name: finalBookName || normalizeNfc(q.book_name),
    source_book_name: finalBookName || normalizeNfc(q.source_book_name) || normalizeNfc(q.book_name),
    ...extractV2QuestionColumns(q, finalBookName, true),
    ...extractV3Fingerprints(q),
    updated_at: new Date().toISOString(),
  };
  return stripServerOnlyColumns(row);
}

/** 잠긴 문항을 수정하려다 DB 트리거(trg_question_db_lock_guard)에 막힌 오류인지 */
export function isLockedQuestionError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const msg = String(err.message || "");
  return err.code === "P0001" && (msg.includes("잠긴 문항") || msg.includes("잠금"));
}

/** DB에 아직 V3/출처 추적 컬럼이 없어서 난 오류인지 (마이그레이션 전 환경 호환) */
export function isMissingV3ColumnError(err: { code?: string; message?: string } | null | undefined): boolean {
  if (!err) return false;
  const msg = String(err.message || "");
  return (
    (err.code === "PGRST204" || err.code === "42703" || /column|schema cache/i.test(msg)) &&
    V3_QUESTION_DB_COLUMN_KEYS.some((k) => msg.includes(k))
  );
}
