// src/lib/questionV2Utils.ts
// V2 문항 JSON(시각 수리 스펙 · 3단계 발문 · 대표 오답 시드 · 지문 해시) 파싱,
// 개편 교재 동일 문항 자동 재연결(content_hash) 및 하위 호환 DB 적재 유틸리티

import type { SupabaseClient } from "@supabase/supabase-js";

export interface SeedMisconceptionInput {
  wrong_answer: string;
  error_category?: string;
  cause?: string;
  nudge?: string;
}

export interface TutorHintsJson {
  hint_1_nudge?: string;
  hint_2_strategy?: string;
  hint_3_scaffold?: string;
  custom_forbidden?: string[];
  [key: string]: unknown;
}

const VALID_VISUAL_TYPES = new Set([
  "NONE",
  "PLANE_GEOMETRY",
  "COORDINATE_PLANE",
  "SOLID_3D",
  "PUZZLE_DIAGRAM",
  "DATA_CHART",
]);

const VALID_ERROR_CATEGORIES = new Set([
  "CONCEPT_DEFICIT",
  "VISUAL_MISREAD",
  "CALCULATION_SLIP",
  "CONDITION_MISSED",
  "OTHER",
]);

function parseJsonObjectSafe(val: unknown): Record<string, unknown> | null {
  if (!val) return null;
  if (typeof val === "object" && !Array.isArray(val)) {
    return val as Record<string, unknown>;
  }
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!trimmed || ["null", "none", "undefined", "{}"].includes(trimmed.toLowerCase())) {
      return null;
    }
    try {
      const parsed = JSON.parse(trimmed);
      return parsed && typeof parsed === "object" && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * PostgreSQL `public.compute_question_content_hash()` 및 코랩 `compute_content_hash()`와
 * 100% 동일한 SHA-256 지문 해시를 브라우저/서버 공통으로 산출합니다.
 */
export async function computeQuestionContentHash(
  question?: string | null,
  answer?: string | null
): Promise<string | null> {
  const qClean = String(question ?? "")
    .replace(/\[그림\s*정보\s*:[^\]]*\]/g, "")
    .replace(/\s+/g, "")
    .toLowerCase();
  if (!qClean) return null;

  const aClean = String(answer ?? "")
    .replace(/\s+/g, "")
    .toLowerCase();

  const raw = `${qClean}||${aClean}`;
  if (typeof globalThis.crypto !== "undefined" && globalThis.crypto.subtle) {
    const encoded = new TextEncoder().encode(raw);
    const buf = await globalThis.crypto.subtle.digest("SHA-256", encoded);
    const hex = Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
    return `sha256:${hex}`;
  }
  return null;
}

export function inferTargetGradeCode(
  explicitGrade?: unknown,
  taxonomyId?: unknown,
  bookName?: unknown
): string | null {
  const exp = String(explicitGrade ?? "").trim().toUpperCase();
  if (/^(K[67]|E[1-6]|M[1-3]|H[1-3])(?:-[12])?$/.test(exp)) {
    return exp.split("-")[0];
  }

  const tax = String(taxonomyId ?? "").trim().toUpperCase();
  const taxMatch = tax.match(/^([EMH][1-6])/);
  if (taxMatch) return taxMatch[1];

  const b = String(bookName ?? "").trim();
  if (/(6세|K6)/i.test(b)) return "K6";
  if (/(7세|K7|유아)/i.test(b)) return "K7";
  if (/(중등?\s*1|중1|\b7-[1-4]\b|M1)/i.test(b)) return "M1";
  if (/(중등?\s*2|중2|\b8-[1-4]\b|M2)/i.test(b)) return "M2";
  if (/(중등?\s*3|중3|\b9-[1-4]\b|M3)/i.test(b)) return "M3";
  for (let g = 1; g <= 6; g++) {
    const re = new RegExp(`(초등?\\s*${g}|초${g}|\\b${g}-[1-4]\\b|E${g})`, "i");
    if (re.test(b) && !b.includes("중")) return `E${g}`;
  }
  return null;
}

export function extractV2QuestionColumns(
  q: Record<string, any>,
  fallbackBookName?: string
): Record<string, any> {
  const visualSpec =
    parseJsonObjectSafe(q.visual_spec) || parseJsonObjectSafe(q.visual_spec_json);
  const visualDescRaw =
    typeof q.visual_desc === "string" && q.visual_desc.trim() !== "" && q.visual_desc !== "null"
      ? q.visual_desc.normalize("NFC").trim()
      : null;

  const hasImage =
    Boolean(q.image_url && String(q.image_url).trim() && String(q.image_url) !== "null") ||
    Boolean(q.image_2_url && String(q.image_2_url).trim() && String(q.image_2_url) !== "null");

  const hasVisual =
    q.has_visual === true ||
    q.has_visual === "true" ||
    Boolean(visualDescRaw) ||
    Boolean(visualSpec) ||
    hasImage;

  const rawVisType = String(q.visual_type ?? "").trim().toUpperCase();
  const visualType = hasVisual
    ? VALID_VISUAL_TYPES.has(rawVisType) && rawVisType !== "NONE"
      ? rawVisType
      : visualSpec && typeof visualSpec.kind === "string" && VALID_VISUAL_TYPES.has(visualSpec.kind.toUpperCase())
        ? visualSpec.kind.toUpperCase()
        : hasImage
          ? "PLANE_GEOMETRY"
          : "NONE"
    : "NONE";

  let tutorHints = parseJsonObjectSafe(q.tutor_hints);
  if (!tutorHints && (q.hint_1_nudge || q.hint_2_strategy || q.hint_3_scaffold)) {
    tutorHints = {
      hint_1_nudge: String(q.hint_1_nudge ?? "").trim(),
      hint_2_strategy: String(q.hint_2_strategy ?? "").trim(),
      hint_3_scaffold: String(q.hint_3_scaffold ?? "").trim(),
    };
  }

  const originQid =
    typeof q.origin_question_id === "string" &&
    q.origin_question_id.trim() !== "" &&
    q.origin_question_id !== "null"
      ? q.origin_question_id.trim()
      : null;

  const contentHash =
    typeof q.content_hash === "string" && q.content_hash.trim() !== ""
      ? q.content_hash.trim()
      : null;

  const targetGradeCode = inferTargetGradeCode(
    q.target_grade_code,
    q.taxonomy_id,
    q.book_name || q.source_book_name || fallbackBookName || q.pdf_source
  );

  return {
    content_hash: contentHash,
    origin_question_id: originQid,
    target_grade_code: targetGradeCode,
    has_visual: hasVisual,
    visual_type: visualType,
    visual_desc: visualDescRaw,
    visual_spec: visualSpec,
    tutor_hints: tutorHints,
  };
}

export const V2_QUESTION_DB_COLUMN_KEYS = [
  "content_hash",
  "origin_question_id",
  "target_grade_code",
  "has_visual",
  "visual_type",
  "visual_desc",
  "visual_spec",
  "tutor_hints",
] as const;

export function stripV2QuestionColumns<T extends Record<string, any>>(row: T): Partial<T> {
  const copy: Record<string, any> = { ...row };
  for (const k of V2_QUESTION_DB_COLUMN_KEYS) {
    delete copy[k];
  }
  return copy as Partial<T>;
}

/**
 * 개편 교재 업로드 시 각 문항의 `content_hash`를 계산하고,
 * 기존 `question_db`에 동일한 지문+정답 문항이 이미 존재하면
 * 새 랜덤 UUID 대신 기존 `question_id`(및 기존 크롭 이미지 URL·IRT 통계)를 자동 재연결합니다.
 */
export async function ensureHashesAndRelinkExistingQuestions<T extends Record<string, any>>(
  supabase: SupabaseClient,
  items: T[],
  enableRelink: boolean
): Promise<{ items: T[]; relinkedCount: number; hashSupported: boolean }> {
  const cloned = items.map((it) => ({ ...it })) as Array<Record<string, any>>;

  // 1) 누락된 content_hash 브라우저 즉시 계산
  await Promise.all(
    cloned.map(async (it) => {
      if (!it.content_hash) {
        const computed = await computeQuestionContentHash(it.question, it.answer);
        if (computed) it.content_hash = computed;
      }
    })
  );

  if (!enableRelink) {
    return { items: cloned as T[], relinkedCount: 0, hashSupported: true };
  }

  // 2) 이미 question_id 자체가 DB에 존재하는 문항 제외 후 신규 UUID 문항만 content_hash 매칭 조회
  const allIds = Array.from(new Set(cloned.map((q) => q.question_id).filter(Boolean)));
  const existingIdSet = new Set<string>();
  for (let i = 0; i < allIds.length; i += 150) {
    const chunk = allIds.slice(i, i + 150);
    const { data, error } = await supabase
      .from("question_db")
      .select("question_id")
      .in("question_id", chunk);
    if (!error && data) {
      data.forEach((r: any) => existingIdSet.add(String(r.question_id)));
    }
  }

  const candidateHashes = Array.from(
    new Set(
      cloned
        .filter((q) => q.question_id && !existingIdSet.has(String(q.question_id)) && q.content_hash)
        .map((q) => String(q.content_hash))
    )
  );

  if (candidateHashes.length === 0) {
    return { items: cloned as T[], relinkedCount: 0, hashSupported: true };
  }

  const hashToLegacyRow = new Map<string, any>();
  for (let i = 0; i < candidateHashes.length; i += 120) {
    const hChunk = candidateHashes.slice(i, i + 120);
    const { data, error } = await supabase
      .from("question_db")
      .select(
        "question_id, content_hash, image_url, image_2_url, image_box, image_2_box, answer_image_url, answer_image_box, taxonomy_id, taxonomy_name, sub_taxonomy_id, sub_taxonomy_name, thk_taxonomy_id, thk_taxonomy_name"
      )
      .in("content_hash", hChunk);

    if (error) {
      // 아직 V2 마이그레이션 SQL이 실행되지 않은 경우 안전하게 패스
      return { items: cloned as T[], relinkedCount: 0, hashSupported: false };
    }
    (data || []).forEach((row: any) => {
      if (row?.content_hash && !hashToLegacyRow.has(row.content_hash)) {
        hashToLegacyRow.set(row.content_hash, row);
      }
    });
  }

  let relinkedCount = 0;
  for (const q of cloned) {
    if (!q.question_id || existingIdSet.has(String(q.question_id)) || !q.content_hash) continue;
    const matched = hashToLegacyRow.get(String(q.content_hash));
    if (!matched) continue;

    q.question_id = matched.question_id;
    // 개편 JSON에 아직 크롭 이미지를 넣지 않았더라도 구판에서 잘라둔 이미지를 그대로 승계
    if (!q.image_url && matched.image_url) {
      q.image_url = matched.image_url;
      if (!q.image_box && matched.image_box) q.image_box = matched.image_box;
    }
    if (!q.image_2_url && matched.image_2_url) {
      q.image_2_url = matched.image_2_url;
      if (!q.image_2_box && matched.image_2_box) q.image_2_box = matched.image_2_box;
    }
    if (!q.answer_image_url && matched.answer_image_url) {
      q.answer_image_url = matched.answer_image_url;
      if (!q.answer_image_box && matched.answer_image_box) q.answer_image_box = matched.answer_image_box;
    }
    // 분류 정보가 비어 있으면 구판 분류 승계
    if (!q.taxonomy_id && matched.taxonomy_id) {
      q.taxonomy_id = matched.taxonomy_id;
      q.taxonomy_name = q.taxonomy_name || matched.taxonomy_name;
    }
    if (!q.sub_taxonomy_id && matched.sub_taxonomy_id) {
      q.sub_taxonomy_id = matched.sub_taxonomy_id;
      q.sub_taxonomy_name = q.sub_taxonomy_name || matched.sub_taxonomy_name;
    }
    if (!q.thk_taxonomy_id && matched.thk_taxonomy_id) {
      q.thk_taxonomy_id = matched.thk_taxonomy_id;
      q.thk_taxonomy_name = q.thk_taxonomy_name || matched.thk_taxonomy_name;
    }
    relinkedCount++;
  }

  return { items: cloned as T[], relinkedCount, hashSupported: true };
}

/**
 * V2 JSON 내 `seed_misconceptions` 배열을 `question_misconception_pattern` 사전에 시드로 적재합니다.
 * 기존 누적 발생 카운트(`occurrence_count`)가 덮어써지지 않도록 중복 키는 무시합니다.
 */
export async function syncSeedMisconceptionsToDb(
  supabase: SupabaseClient,
  items: Array<Record<string, any>>
): Promise<number> {
  const rows: Array<Record<string, any>> = [];
  const dedup = new Set<string>();

  for (const q of items) {
    const qid = String(q?.question_id ?? "").trim();
    if (!qid || !Array.isArray(q?.seed_misconceptions)) continue;

    for (const m of q.seed_misconceptions as SeedMisconceptionInput[]) {
      const wrongAns = String(m?.wrong_answer ?? "").trim();
      const nudge = String(m?.nudge ?? "").trim();
      if (!wrongAns || !nudge) continue;

      const rawCat = String(m?.error_category ?? "CONCEPT_DEFICIT").trim().toUpperCase();
      const cat = VALID_ERROR_CATEGORIES.has(rawCat) ? rawCat : "CONCEPT_DEFICIT";
      const key = `${qid}::${wrongAns}::${cat}`;
      if (dedup.has(key)) continue;
      dedup.add(key);

      rows.push({
        question_id: qid,
        canonical_wrong_answer: wrongAns,
        wrong_process_signature: m?.cause ? String(m.cause).trim() : null,
        error_category: cat,
        custom_nudge_hint: nudge,
        source: "AI_SEED",
      });
    }
  }

  if (rows.length === 0) return 0;

  let inserted = 0;
  for (let i = 0; i < rows.length; i += 100) {
    const chunk = rows.slice(i, i + 100);
    const { error } = await supabase
      .from("question_misconception_pattern")
      .upsert(chunk, {
        onConflict: "question_id,canonical_wrong_answer,error_category",
        ignoreDuplicates: true,
      });
    if (error) {
      // V2 SQL 미적용 환경에서는 업로드 전체가 실패하지 않도록 조용히 생략
      return inserted;
    }
    inserted += chunk.length;
  }
  return inserted;
}
