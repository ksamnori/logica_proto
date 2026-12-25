import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { PDFDocument } from "pdf-lib";
import { isConfidentialExamText, isConfidentialQuestionObj } from "@/lib/confidentialExamGuard";
import { verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import { describeCanonicalKey } from "@/lib/manuscriptIngestShared";
import {
  INGEST_UPLOAD_MENUS,
  asObject,
  isMissingSchemaError,
  jsonError,
  loadBatch,
} from "@/lib/manuscriptIngestServer";
import {
  buildQuestionDbInsertRow,
  isLockedQuestionError,
  isMissingV3ColumnError,
  mapDifficulty,
  stripV3QuestionColumns,
  upgradeLatexFracDeep,
} from "@/lib/questionDbRow";
import { compareNatural } from "@/app/(dashboard)/taxonomy-editor/taxonomyUtils";
import {
  fetchSupersededLineageInfo,
  filterLatestQuestionsAcrossPool,
  filterLatestQuestionsForBook,
  invalidateSupersededLineageCache,
  isHiddenQuestionRow,
  resolveCanonicalBookBundle,
} from "@/lib/questionLatestVersionFilter";
import {
  authenticateQuestionActor,
  buildQuestionSnapshotMeta,
  computeQuestionFieldDiffs,
  deleteTriggerLogsAfter,
  getLatestLogIdForQuestion,
  insertDetailedAuditLog,
} from "@/lib/questionMutationAuditServer";
import {
  classifyCandidateByTaxonomy,
  getTaxonomyTwinIndex,
  isMainTextbookRow,
  isWorkbookRow,
  resolveTaxonomyTwinScope,
  sanitizeTaxCode,
  type TaxonomyTwinScope,
} from "@/lib/taxonomyTwinMatcher";


export interface BoardPreviewPatchContext {
  req: NextRequest;
  staff: any;
  db: any;
  body: any;
}

export const ALLOWED_MENUS = [...INGEST_UPLOAD_MENUS, "/taxonomy-editor", "/board-preview"];

export function asJsonObject(v: unknown): Record<string, any> {
  if (typeof v === "string") {
    const trimmed = v.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        return asObject(JSON.parse(trimmed));
      } catch {
        return {};
      }
    }
  }
  return asObject(v);
}

export function parsePageInt(rec: Record<string, any>): number {
  const fromPageNum = parseInt(String(rec?.page_number ?? ""), 10);
  if (Number.isFinite(fromPageNum) && fromPageNum > 0) return fromPageNum;
  const prt = parseInt(String(rec?.final_printed_page ?? "").replace(/\D/g, ""), 10);
  if (Number.isFinite(prt) && prt > 0) return prt;
  const det = parseInt(String(rec?.detected_page_num ?? rec?.doc_page_seq ?? ""), 10);
  if (Number.isFinite(det) && det > 0) return det;
  return 1;
}

export function sortPreviewProblems(list: Array<Record<string, any>>) {
  return [...list].sort((a, b) => {
    const pA = Number(a.page_number) || 9999;
    const pB = Number(b.page_number) || 9999;
    if (pA !== pB) return pA - pB;

    const soA = Number(a.sort_order) || 0;
    const soB = Number(b.sort_order) || 0;
    if (soA > 0 && soB > 0 && soA !== soB) return soA - soB;

    const qCmp = compareNatural(
      String(a.question_number ?? "").trim().replace(/-0$/, ""),
      String(b.question_number ?? "").trim().replace(/-0$/, "")
    );
    if (qCmp !== 0) return qCmp;

    const sA = Number(a.sub_num) || 0;
    const sB = Number(b.sub_num) || 0;
    if (sA !== sB) return sA - sB;

    return (Number(a.sub_sub_num) || 0) - (Number(b.sub_sub_num) || 0);
  });
}

export function normalizeProblemRecord(
  q: Record<string, any>,
  placement?: Record<string, any> | null,
  fallbackIdx = 0
) {
  const rawMeta = asObject(placement?.raw_metadata);
  const qImg1 = q.image_url && String(q.image_url).trim() ? String(q.image_url).trim() : null;
  const qImg2 = q.image_2_url && String(q.image_2_url).trim() ? String(q.image_2_url).trim() : null;
  const isManualCrop1 = Boolean(
    qImg1 && (qImg1.includes("/crop_") || qImg1.includes("board_edit_") || qImg1.includes("/recrop_"))
  );
  const isManualCrop2 = Boolean(
    qImg2 && (qImg2.includes("/crop_") || qImg2.includes("board_edit_") || qImg2.includes("/recrop_"))
  );

  const droppedInReview1 =
    !isManualCrop1 &&
    (Boolean(rawMeta.image_deleted) || (Boolean(rawMeta._dropped_images) && !qImg1));
  const droppedInReview2 =
    !isManualCrop2 &&
    (Boolean(rawMeta.image_2_deleted) || (Boolean(rawMeta._dropped_images) && !qImg2));
  const hasFreshMetaImage =
    !droppedInReview1 && Boolean(rawMeta.image_url && String(rawMeta.image_url).trim());

  const pageNum = placement?.page_number
    ? Number(placement.page_number)
    : parsePageInt(q);
  const qNum = String(placement?.question_number ?? q.question_number ?? "1").trim();
  const subNum = Number(placement?.sub_num ?? q.sub_num ?? 0) || 0;
  const subSubNum = Number(placement?.sub_sub_num ?? q.sub_sub_num ?? 0) || 0;
  const sortOrder = Number(placement?.sort_order ?? q.sort_order ?? 0) || (fallbackIdx + 1) * 10;

  // 사용자가 에디터·미리보기에서 직접 올린 크롭 이미지(crop_*, board_edit_*)가 있으면 최우선 사용하고,
  // 그렇지 않으면 수록 메타데이터(raw_metadata)의 300dpi 원고 이미지 -> question_db 이미지 순으로 사용
  const resolvedImage1 = droppedInReview1
    ? null
    : isManualCrop1
      ? qImg1
      : hasFreshMetaImage
        ? String(rawMeta.image_url).trim()
        : qImg1;
  const resolvedImage2 = droppedInReview2
    ? null
    : isManualCrop2
      ? qImg2
      : hasFreshMetaImage && rawMeta.image_2_url && String(rawMeta.image_2_url).trim()
        ? String(rawMeta.image_2_url).trim()
        : qImg2;

  // 잠긴 문항이어서 question_db.question 에 그림 내부 중복 텍스트가 그대로 남아 있는 경우에만 rawMeta.question 으로 보정하고,
  // 사용자가 직접 수정한 q.question 은 항상 그대로 반영
  const qQuestionStr = String(q.question || "");
  const resolvedQuestion =
    hasFreshMetaImage &&
    rawMeta.question &&
    rawMeta.question_with_visual_text &&
    qQuestionStr === String(rawMeta.question_with_visual_text)
      ? String(rawMeta.question)
      : qQuestionStr;
  const resolvedVisualDesc =
    (q.visual_desc && String(q.visual_desc).trim()) ||
    (rawMeta.visual_desc && String(rawMeta.visual_desc).trim()) ||
    null;

  return {
    question_id: String(q.question_id || q.pipeline_question_id || `tmp-${fallbackIdx}`),
    staging_id: q.staging_id ? Number(q.staging_id) : null,
    content_locked: Boolean(q.content_locked),
    page_number: pageNum,
    final_printed_page: String(placement?.page_number || q.final_printed_page || pageNum),
    sort_order: sortOrder,
    question_number: qNum,
    sub_num: subNum,
    sub_sub_num: subSubNum,
    corner_name: String(placement?.corner_name || q.corner_name || rawMeta.corner_name || q.sub_unit || rawMeta.sub_unit || "").trim(),
    major_unit: String(q.major_unit || rawMeta.major_unit || "").trim(),
    sub_unit: String(q.sub_unit || rawMeta.sub_unit || "").trim(),
    learning_goal: q.learning_goal || rawMeta.learning_goal || null,
    question: resolvedQuestion,
    question_2: q.question_2 ? String(q.question_2) : null,
    options: Array.isArray(q.options) ? q.options : null,
    answer: q.answer != null ? String(q.answer) : null,
    explanation: q.explanation != null ? String(q.explanation) : null,
    solution: q.solution != null ? String(q.solution) : null,
    step_1_concept: q.step_1_concept || null,
    step_2_approach: q.step_2_approach || null,
    step_3_process: q.step_3_process || null,
    step_4_conclusion: q.step_4_conclusion || null,
    difficulty: q.difficulty || "중",
    problem_type: q.problem_type || "SUBJECTIVE",
    taxonomy_id: q.taxonomy_id || null,
    taxonomy_name: q.taxonomy_name || null,
    sub_taxonomy_id: q.sub_taxonomy_id || null,
    sub_taxonomy_name: q.sub_taxonomy_name || null,
    thk_taxonomy_id: q.thk_taxonomy_id || null,
    thk_taxonomy_name: q.thk_taxonomy_name || null,
    image_url: resolvedImage1,
    image_2_url: resolvedImage2,
    image_box: Object.keys(asJsonObject(rawMeta.image_box)).length
      ? asJsonObject(rawMeta.image_box)
      : Object.keys(asJsonObject(q.image_box)).length
        ? asJsonObject(q.image_box)
        : null,
    image_2_box: Object.keys(asJsonObject(rawMeta.image_2_box)).length
      ? asJsonObject(rawMeta.image_2_box)
      : Object.keys(asJsonObject(q.image_2_box)).length
        ? asJsonObject(q.image_2_box)
        : null,
    question_with_visual_text: rawMeta.question_with_visual_text
      ? String(rawMeta.question_with_visual_text)
      : null,
    is_shared_stem: (() => {
      if (!resolvedImage1) return false;
      const rb1 = asJsonObject(rawMeta.image_box);
      const qb1 = asJsonObject(q.image_box);
      if (rb1.user_detached_shared || qb1.user_detached_shared) return false;
      if (Object.prototype.hasOwnProperty.call(rb1, "is_shared_stem")) {
        return Boolean(rb1.is_shared_stem);
      }
      return Boolean(!isManualCrop1 && qb1.is_shared_stem);
    })(),
    is_shared_stem_2: (() => {
      if (!resolvedImage2) return false;
      const rb2 = asJsonObject(rawMeta.image_2_box);
      const qb2 = asJsonObject(q.image_2_box);
      if (rb2.user_detached_shared || qb2.user_detached_shared) return false;
      if (Object.prototype.hasOwnProperty.call(rb2, "is_shared_stem")) {
        return Boolean(rb2.is_shared_stem);
      }
      return Boolean(!isManualCrop2 && qb2.is_shared_stem);
    })(),
    visual_desc: resolvedVisualDesc,
    book_name: q.book_name || q.source_book_name || null,
  };
}

/**
 * 개편본으로 새로 만드는 문항의 교재 이름. 초안에서 고친 문항이 구판 이름을 물려받으면
 * 출간된 개정판으로 취급되어 구판 문항이 숨겨지므로, 초안에서는 초안 교재 이름을 쓴다.
 */
export async function resolveRevisionBookTitle(db: any, bookId: string | null | undefined, fallback: string): Promise<string> {
  if (!bookId) return fallback;
  const { data } = await db.from("textbook").select("title, edition_status").eq("book_id", bookId).maybeSingle();
  return data?.edition_status === "DRAFT" && data.title ? String(data.title) : fallback;
}

export function sanitizeSlideGroupMatrix(raw: unknown): string[][] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: string[][] = [];
  for (const g of raw) {
    if (!Array.isArray(g)) continue;
    const keys = g.map((k) => String(k || "").trim()).filter(Boolean);
    if (keys.length > 0) out.push(keys);
  }
  return out.length > 0 ? out : null;
}

export function sanitizeImageScalesMap(raw: unknown): Record<string, number> {
  const obj = asObject(raw);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || "").trim();
    const num = Number(v);
    if (!key || !Number.isFinite(num)) continue;
    if (num === -1 || (num >= 0.25 && num <= 5.0)) {
      out[key] = Math.round(num * 100) / 100;
    }
  }
  return out;
}

export function sanitizeItemGapsMap(raw: unknown): Record<string, number> {
  const obj = asObject(raw);
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj)) {
    const key = String(k || "").trim();
    const num = Number(v);
    if (!key || !Number.isFinite(num)) continue;
    if (num === -1) {
      out[key] = -1;
    } else if (num >= -360 && num <= 640) {
      const snapped = Math.round(num / 20) * 20;
      if (snapped !== 0) out[key] = snapped;
    }
  }
  return out;
}

export function normalizeNonProblemRecord(np: Record<string, any>, fallbackIdx = 0) {
  const pageNum = parsePageInt(np);
  const isSkipped = String(np.decision || "INCLUDE").toUpperCase() === "SKIP";
  return {
    non_problem_id: String(np.non_problem_id || np.placement_key || `np-${fallbackIdx}`),
    placement_key: String(np.placement_key || `${pageNum}|NP${fallbackIdx}`),
    page_number: pageNum,
    final_printed_page: String(np.final_printed_page || pageNum),
    sort_order: Number(np.sort_order) || 900 + fallbackIdx,
    block_type: String(np.block_type || "REFERENCE").toUpperCase(),
    title: np.title ? String(np.title) : null,
    content: String(np.content || "").trim(),
    corner_name: String(np.corner_name || np.sub_unit || "").trim(),
    major_unit: String(np.major_unit || "").trim(),
    sub_unit: String(np.sub_unit || "").trim(),
    related_question_number: np.related_question_number ? String(np.related_question_number) : null,
    card_image_url: np.card_image_url || null,
    image_url: np.image_url || np.card_image_url || null,
    image_box:
      np.block_bbox && typeof np.block_bbox === "object"
        ? np.block_bbox
        : np.image_box && typeof np.image_box === "object"
          ? np.image_box
          : null,
    is_hidden: Boolean(np.is_hidden || isSkipped),
  };
}

export const ALLOWED_NP_BLOCK_TYPES = new Set([
  "CONCEPT_NOTE",
  "SOLVING_TIP",
  "LEARNING_GOAL",
  "CONCEPT_BUBBLE",
  "FORMULA_BOX",
  "REFERENCE",
]);

export function reconcileChallengeStrategyNonProblems(
  nonProblems: Array<Record<string, any>>,
  problems: Array<Record<string, any>>
): Array<Record<string, any>> {
  const problemPages = new Set<number>(
    problems.map((p) => Number(p?.page_number) || 0).filter((n) => n > 0)
  );
  const byPage = new Map<number, Array<Record<string, any>>>();
  for (const np of nonProblems) {
    const pg = Number(np?.page_number) || 0;
    if (pg <= 0) continue;
    if (!byPage.has(pg)) byPage.set(pg, []);
    byPage.get(pg)!.push(np);
  }

  const overrides = new Map<string, Record<string, any>>();
  for (const [pg, items] of byPage.entries()) {
    if (problemPages.has(pg) || items.length < 2) continue;
    const tip2 = items.find(
      (x) =>
        String(x.block_type || "").toUpperCase() === "SOLVING_TIP" &&
        (/도전\s*2\s*(?:길잡이|힌트)/.test(String(x.title || "")) ||
          String(x.related_question_number || "").trim() === "도전2")
    );
    if (!tip2) continue;
    if (!tip2.corner_name || tip2.corner_name === "본문") {
      overrides.set(String(tip2.non_problem_id), { corner_name: "도전 문제 해결전략" });
    }
    for (const item of items) {
      if (item === tip2) continue;
      const bt = String(item.block_type || "").toUpperCase();
      const ttl = String(item.title || "").trim();
      if (
        bt === "CONCEPT_NOTE" &&
        (!ttl || ttl === "핵심 개념 정리" || ttl === "개념 노트") &&
        !item.related_question_number &&
        (Number(item.sort_order) || 0) <= (Number(tip2.sort_order) || 9999)
      ) {
        overrides.set(String(item.non_problem_id), {
          block_type: "SOLVING_TIP",
          title: "도전1 길잡이",
          related_question_number: "도전1",
          corner_name:
            !item.corner_name || item.corner_name === "본문"
              ? "도전 문제 해결전략"
              : item.corner_name,
        });
      }
    }
  }

  if (overrides.size === 0) return nonProblems;
  return nonProblems.map((np) => {
    const patch = overrides.get(String(np.non_problem_id));
    return patch ? { ...np, ...patch } : np;
  });
}

export interface CachedBatchPdfCoords {
  batchId: string;
  pdfBytes: Uint8Array;
  coordsPages: any[];
  fetchedAt: number;
}

const PDF_CROP_CACHE_TTL_MS = 5 * 60 * 1000;
const pdfCropBatchCache: CachedBatchPdfCoords[] = [];

export async function loadBatchPdfAndCoordsCached(
  db: any,
  targetBatch: Record<string, any>
): Promise<CachedBatchPdfCoords> {
  const bId = String(targetBatch.batch_id || "");
  const nowMs = Date.now();
  const hitIdx = pdfCropBatchCache.findIndex(
    (c) => c.batchId === bId && nowMs - c.fetchedAt < PDF_CROP_CACHE_TTL_MS
  );
  if (hitIdx >= 0) {
    return pdfCropBatchCache[hitIdx];
  }

  const filesObj = asObject(asObject(targetBatch.stats).files);
  const pdfPath = String(asObject(filesObj.pdf).storage_path || `${bId}/extract.pdf`).trim();
  const coordsPath = String(asObject(filesObj.coords).storage_path || `${bId}/coords.json`).trim();

  const [pdfDl, coordsDl] = await Promise.all([
    db.storage.from("manuscripts-raw").download(pdfPath),
    db.storage.from("manuscripts-raw").download(coordsPath),
  ]);

  if (pdfDl.error || !pdfDl.data) {
    throw new Error(`원본 PDF 파일을 불러올 수 없습니다 (${pdfDl.error?.message || pdfPath})`);
  }

  const pdfBytes = new Uint8Array(await pdfDl.data.arrayBuffer());
  let coordsPages: any[] = [];
  if (!coordsDl.error && coordsDl.data) {
    try {
      const parsed = JSON.parse(await coordsDl.data.text());
      if (Array.isArray(parsed?.pages)) coordsPages = parsed.pages;
    } catch {
      coordsPages = [];
    }
  }

  const entry: CachedBatchPdfCoords = {
    batchId: bId,
    pdfBytes,
    coordsPages,
    fetchedAt: nowMs,
  };
  const existingIdx = pdfCropBatchCache.findIndex((c) => c.batchId === bId);
  if (existingIdx >= 0) pdfCropBatchCache.splice(existingIdx, 1);
  pdfCropBatchCache.unshift(entry);
  if (pdfCropBatchCache.length > 2) pdfCropBatchCache.length = 2;
  return entry;
}
