// src/app/api/board-preview/route.ts
// 전자칠판(16:9 가로 화면) 재배치 임시 미리보기용 데이터 조회 API
// - mode=list          : 미리보기 가능한 교재(textbook / question_db) 및 원고 검수 배치(ingest_batch) 목록
// - book_id / book_name: DB(question_db + textbook_question + question_db_n)에 적재된 문항·비문항·쌍둥이 조회
// - batch_id           : 아직 초안 반영 전인 검수 대기(REVIEW) 원고 배치도 즉시 가로 화면으로 시뮬레이션 가능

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

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ALLOWED_MENUS = [...INGEST_UPLOAD_MENUS, "/taxonomy-editor", "/board-preview"];

function asJsonObject(v: unknown): Record<string, any> {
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

function parsePageInt(rec: Record<string, any>): number {
  const fromPageNum = parseInt(String(rec?.page_number ?? ""), 10);
  if (Number.isFinite(fromPageNum) && fromPageNum > 0) return fromPageNum;
  const prt = parseInt(String(rec?.final_printed_page ?? "").replace(/\D/g, ""), 10);
  if (Number.isFinite(prt) && prt > 0) return prt;
  const det = parseInt(String(rec?.detected_page_num ?? rec?.doc_page_seq ?? ""), 10);
  if (Number.isFinite(det) && det > 0) return det;
  return 1;
}

function sortPreviewProblems(list: Array<Record<string, any>>) {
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

function normalizeProblemRecord(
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

function sanitizeSlideGroupMatrix(raw: unknown): string[][] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const out: string[][] = [];
  for (const g of raw) {
    if (!Array.isArray(g)) continue;
    const keys = g.map((k) => String(k || "").trim()).filter(Boolean);
    if (keys.length > 0) out.push(keys);
  }
  return out.length > 0 ? out : null;
}

function sanitizeImageScalesMap(raw: unknown): Record<string, number> {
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

function sanitizeItemGapsMap(raw: unknown): Record<string, number> {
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

function normalizeNonProblemRecord(np: Record<string, any>, fallbackIdx = 0) {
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

const ALLOWED_NP_BLOCK_TYPES = new Set([
  "CONCEPT_NOTE",
  "SOLVING_TIP",
  "LEARNING_GOAL",
  "CONCEPT_BUBBLE",
  "FORMULA_BOX",
  "REFERENCE",
]);

function reconcileChallengeStrategyNonProblems(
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

interface CachedBatchPdfCoords {
  batchId: string;
  pdfBytes: Uint8Array;
  coordsPages: any[];
  fetchedAt: number;
}

const PDF_CROP_CACHE_TTL_MS = 5 * 60 * 1000;
const pdfCropBatchCache: CachedBatchPdfCoords[] = [];

async function loadBatchPdfAndCoordsCached(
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

export async function GET(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, ALLOWED_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { db } = auth.staff;

  const sp = new URL(req.url).searchParams;
  const mode = sp.get("mode") || "";
  const bookId = (sp.get("book_id") || "").trim();
  const bookNameParam = (sp.get("book_name") || "").normalize("NFC").trim();
  const batchId = (sp.get("batch_id") || "").trim();

  if (mode === "pdf_crop_context") {
    const reqPageStr = (sp.get("page_number") || "").trim();
    const reqQid = (sp.get("question_id") || "").trim();
    const reqStagingId = Number(sp.get("staging_id") || 0) || 0;
    if (!reqPageStr) {
      return jsonError(400, "재타겟팅할 페이지 번호(page_number)가 필요합니다.");
    }

    const candidateBatchIds: string[] = [];
    if (batchId) candidateBatchIds.push(batchId);

    if (reqStagingId > 0) {
      const { data: stRow } = await db
        .from("question_ingest_staging")
        .select("batch_id")
        .eq("staging_id", reqStagingId)
        .maybeSingle();
      if (stRow?.batch_id && !candidateBatchIds.includes(String(stRow.batch_id))) {
        candidateBatchIds.push(String(stRow.batch_id));
      }
    }

    if (reqQid && !reqQid.startsWith("tmp-")) {
      if (bookId) {
        const { data: tqRow } = await db
          .from("textbook_question")
          .select("ingest_batch_id")
          .eq("book_id", bookId)
          .eq("question_id", reqQid)
          .maybeSingle();
        if (tqRow?.ingest_batch_id && !candidateBatchIds.includes(String(tqRow.ingest_batch_id))) {
          candidateBatchIds.push(String(tqRow.ingest_batch_id));
        }
      }
      const { data: stByQ } = await db
        .from("question_ingest_staging")
        .select("batch_id")
        .eq("matched_question_id", reqQid)
        .limit(5);
      for (const r of stByQ || []) {
        if (r?.batch_id && !candidateBatchIds.includes(String(r.batch_id))) {
          candidateBatchIds.push(String(r.batch_id));
        }
      }
    }

    if (bookId) {
      const { data: bookBatches } = await db
        .from("ingest_batch")
        .select("batch_id")
        .eq("target_book_id", bookId)
        .in("status", ["APPLIED", "REVIEW"])
        .order("created_at", { ascending: false })
        .limit(5);
      for (const b of bookBatches || []) {
        if (b?.batch_id && !candidateBatchIds.includes(String(b.batch_id))) {
          candidateBatchIds.push(String(b.batch_id));
        }
      }
    }

    if (candidateBatchIds.length === 0) {
      return jsonError(404, "이 문항과 연결된 원본 인디자인 PDF 배치(ingest_batch)를 찾을 수 없습니다.");
    }

    const { data: batchRows } = await db
      .from("ingest_batch")
      .select("batch_id, canonical_key, target_book_id, status, stats, created_at")
      .in("batch_id", candidateBatchIds);

    const orderedBatches = candidateBatchIds
      .map((id) => (batchRows || []).find((b: any) => String(b.batch_id) === id))
      .filter(Boolean) as Record<string, any>[];

    const targetBatch =
      orderedBatches.find((b) => Boolean(asObject(asObject(b.stats).files).pdf)) || orderedBatches[0];
    if (!targetBatch) {
      return jsonError(404, "원본 PDF 배치 메타데이터를 찾을 수 없습니다.");
    }

    try {
      const cached = await loadBatchPdfAndCoordsCached(db, targetBatch);
      const srcDoc = await PDFDocument.load(cached.pdfBytes, { ignoreEncryption: true });
      const totalPages = srcDoc.getPageCount();

      let matchedArrIdx = cached.coordsPages.findIndex(
        (p: any) => String(p?.pageName ?? "").trim() === reqPageStr
      );
      if (matchedArrIdx < 0) {
        matchedArrIdx = cached.coordsPages.findIndex(
          (p: any) => Number(p?.pageName) > 0 && Number(p.pageName) === Number(reqPageStr)
        );
      }
      const matchedCoordsPage = matchedArrIdx >= 0 ? cached.coordsPages[matchedArrIdx] : null;

      // coords.json 의 pageIndex 는 1-based(첫 쪽 = 1)이므로 배열 인덱스(0-based)를 최우선 사용
      const firstCoordPageIdx = Number(cached.coordsPages[0]?.pageIndex);
      const isOneBasedCoordIndex = Number.isFinite(firstCoordPageIdx) && firstCoordPageIdx === 1;

      let pageIndex =
        matchedArrIdx >= 0
          ? matchedArrIdx
          : matchedCoordsPage && Number.isFinite(Number(matchedCoordsPage.pageIndex))
            ? Number(matchedCoordsPage.pageIndex) - (isOneBasedCoordIndex ? 1 : 0)
            : Math.max(0, Math.min(totalPages - 1, (Number(reqPageStr) || 1) - 1));

      if (pageIndex < 0 || pageIndex >= totalPages) {
        pageIndex = Math.max(0, Math.min(totalPages - 1, 0));
      }

      const singleDoc = await PDFDocument.create();
      const [copiedPage] = await singleDoc.copyPages(srcDoc, [pageIndex]);
      singleDoc.addPage(copiedPage);
      const { width: pdfPageW, height: pdfPageH } = copiedPage.getSize();
      const singleBytes = await singleDoc.save();
      const pdfBase64 = Buffer.from(singleBytes).toString("base64");

      const pageW = Number(matchedCoordsPage?.width) || pdfPageW || 637.8;
      const pageH = Number(matchedCoordsPage?.height) || pdfPageH || 850.39;

      const figureBoxes: Array<{ id: number | string; type: string; x1: number; y1: number; x2: number; y2: number }> = [];
      const blankRects: Array<{ id: number | string; x1: number; y1: number; x2: number; y2: number }> = [];

      for (const it of Array.isArray(matchedCoordsPage?.items) ? matchedCoordsPage.items : []) {
        const b = it?.bbox;
        if (!b || !Number.isFinite(Number(b.x1)) || !Number.isFinite(Number(b.y1))) continue;
        const x1 = Number(b.x1);
        const y1 = Number(b.y1);
        const x2 = Number(b.x2);
        const y2 = Number(b.y2);
        const w = x2 - x1;
        const h = y2 - y1;
        if (w <= 0 || h <= 0) continue;

        if (it.type === "Rectangle" && w >= 13 && w <= 115 && h >= 12 && h <= 36) {
          blankRects.push({ id: it.id ?? "", x1, y1, x2, y2 });
        }
        if (
          (it.type === "Group" || it.type === "Rectangle" || it.type === "Polygon") &&
          w >= 26 &&
          h >= 18 &&
          w <= pageW * 0.94 &&
          h <= pageH * 0.82
        ) {
          figureBoxes.push({ id: it.id ?? "", type: String(it.type), x1, y1, x2, y2 });
        }
      }

      return NextResponse.json({
        success: true,
        batch_id: targetBatch.batch_id,
        page_name: String(matchedCoordsPage?.pageName || reqPageStr),
        page_index: pageIndex,
        total_pages: totalPages,
        page_width: pageW,
        page_height: pageH,
        pdf_base64: pdfBase64,
        figure_boxes: figureBoxes,
        blank_rects: blankRects,
      });
    } catch (e: any) {
      return jsonError(500, e?.message || "원본 PDF 페이지 추출 중 오류가 발생했습니다.");
    }
  }

  if (mode === "list" || (!bookId && !bookNameParam && !batchId)) {
    const [tbRes, batchRes, recentQdbRes] = await Promise.all([
      db
        .from("textbook")
        .select("book_id, title, book_type, edition_code, edition_status, canonical_key, is_archived, created_at")
        .order("created_at", { ascending: false })
        .limit(600),
      db
        .from("ingest_batch")
        .select("batch_id, canonical_key, target_book_id, source_file_name, status, stats, created_at")
        .in("status", ["REVIEW", "APPLIED"])
        .order("created_at", { ascending: false })
        .limit(200),
      db
        .from("question_db")
        .select("book_name, source_book_name, is_hidden")
        .not("book_name", "is", null)
        .order("updated_at", { ascending: false })
        .limit(1500),
    ]);

    const booksRaw = (tbRes.data || []).filter((b: any) => b?.title && !isConfidentialExamText(b.title));
    const seenTitles = new Set(booksRaw.map((b: any) => String(b.title).normalize("NFC").trim()));

    const qdbOnlyBooks: Array<Record<string, any>> = [];
    for (const r of recentQdbRes.data || []) {
      if (!r || isHiddenQuestionRow(r)) continue;
      const bn = resolveCanonicalBookBundle(r);
      if (!bn || seenTitles.has(bn) || isConfidentialExamText(bn)) continue;
      seenTitles.add(bn);
      qdbOnlyBooks.push({
        book_id: "",
        book_name: bn,
        title: bn,
        edition_status: "QDB_DIRECT",
        canonical_key: null,
      });
      if (qdbOnlyBooks.length >= 80) break;
    }

    const existingBookIds = new Set(
      booksRaw.map((b: any) => String(b?.book_id || "").trim()).filter(Boolean)
    );

    const batches = isMissingSchemaError(batchRes.error)
      ? []
      : (batchRes.data || [])
          .filter((b: any) => !isConfidentialExamText(b?.source_file_name))
          .filter(
            (b: any) =>
              !(
                String(b?.status || "").toUpperCase() === "APPLIED" &&
                b?.target_book_id &&
                existingBookIds.has(String(b.target_book_id).trim())
              )
          )
          .map((b: any) => {
            const st = asObject(b.stats);
            return {
              batch_id: b.batch_id,
              canonical_key: b.canonical_key,
              label: describeCanonicalKey(b.canonical_key),
              source_file_name: b.source_file_name,
              status: b.status,
              target_book_id: b.target_book_id,
              problems_total: Number(st.problems_total) || 0,
              non_problems_total: Number(st.non_problems_total ?? (Array.isArray(st.non_problems) ? st.non_problems.length : 0)) || 0,
              created_at: b.created_at,
            };
          });

    return NextResponse.json({
      success: true,
      books: [...booksRaw, ...qdbOnlyBooks],
      batches,
    });
  }

  // 1) 검수 배치(ingest_batch) 미리보기 모드 (초안 반영 전에도 즉시 확인 가능하며, 이미 반영·연결된 문항은 실시간 question_db 수정본을 자동 오버레이)
  if (batchId) {
    const { batch, error, status } = await loadBatch(db, batchId);
    if (!batch) return jsonError(status, error || "배치 없음");

    const { data: stRows, error: stErr } = await db
      .from("question_ingest_staging")
      .select("staging_id, placement_key, matched_question_id, payload, decision, match_status, audit_flags")
      .eq("batch_id", batchId)
      .order("staging_id", { ascending: true });
    if (stErr) return jsonError(500, `대기실 문항 조회 실패: ${stErr.message}`);

    const isAppliedBatch = String(batch.status || "").toUpperCase() === "APPLIED";
    const shouldOverlayLiveQ = (r: any) =>
      isAppliedBatch || String(r?.decision || "").toUpperCase() === "LINK_EXISTING";

    const matchedIds = Array.from(
      new Set(
        (stRows || [])
          .filter(shouldOverlayLiveQ)
          .map((r: any) => String(r?.matched_question_id || "").trim())
          .filter(Boolean)
      )
    );
    const liveQdbById = new Map<string, Record<string, any>>();
    const liveTqByPk = new Map<string, Record<string, any>>();
    const liveTqByQid = new Map<string, Record<string, any>>();

    for (let i = 0; i < matchedIds.length; i += 150) {
      const chunk = matchedIds.slice(i, i + 150);
      const { data: liveQs } = await db.from("question_db").select("*").in("question_id", chunk);
      for (const lq of liveQs || []) {
        if (lq?.question_id && !isConfidentialQuestionObj(lq)) {
          liveQdbById.set(String(lq.question_id).trim(), lq);
        }
      }
    }
    if (batch.target_book_id) {
      const { data: liveTqs } = await db
        .from("textbook_question")
        .select("question_id, placement_key, page_number, question_number, sub_num, sub_sub_num, sort_order, corner_name, raw_metadata")
        .eq("book_id", batch.target_book_id)
        .limit(2000);
      for (const tq of liveTqs || []) {
        if (tq?.placement_key) liveTqByPk.set(String(tq.placement_key).trim(), tq);
        if (tq?.question_id) liveTqByQid.set(String(tq.question_id).trim(), tq);
      }
    }

    const mapStagingRowToPreview = (r: any, idx: number) => {
      const pl = asObject(r.payload);
      const pk = String(r.placement_key || "").trim();
      const matchedId = String(r.matched_question_id || "").trim();
      const allowOverlay = shouldOverlayLiveQ(r);
      const liveQ = allowOverlay && matchedId ? liveQdbById.get(matchedId) : null;
      const liveTq =
        (pk ? liveTqByPk.get(pk) : null) ||
        (allowOverlay && matchedId ? liveTqByQid.get(matchedId) || null : null);

      const plPage = parsePageInt(pl);
      // 다중 교재 공유 문항(예: PRO 워크북 47쪽 13번과 MAX 워크북 48쪽 14번이 동일 문항)이나 개편 전 구판 매칭 문항에서도
      // 현재 원고 배치의 쪽수·문항번호·소문항번호·순서가 다른 책(question_db) 값으로 덮어써지지 않도록 수록 위치를 항상 현 원고 기준으로 고정합니다.
      const effectivePlacement: Record<string, any> = liveTq || {
        page_number: plPage,
        question_number: pl.question_number,
        sub_num: pl.sub_num ?? 0,
        sub_sub_num: pl.sub_sub_num ?? 0,
        sort_order: pl.sort_order ?? (idx + 1) * 10,
        corner_name: pl.corner_name ?? pl.sub_unit ?? "",
        raw_metadata: pl,
      };

      if (liveQ) {
        const merged = {
          ...pl,
          ...liveQ,
          question_id: matchedId,
          staging_id: r.staging_id,
          page_number: effectivePlacement.page_number,
          final_printed_page: String(effectivePlacement.page_number || pl.final_printed_page || plPage),
          question_number: effectivePlacement.question_number ?? pl.question_number,
          sub_num: effectivePlacement.sub_num ?? pl.sub_num ?? 0,
          sub_sub_num: effectivePlacement.sub_sub_num ?? pl.sub_sub_num ?? 0,
          sort_order: effectivePlacement.sort_order ?? pl.sort_order ?? (idx + 1) * 10,
          corner_name: effectivePlacement.corner_name ?? pl.corner_name ?? pl.sub_unit,
          major_unit: pl.major_unit || liveQ.major_unit,
          sub_unit: pl.sub_unit || liveQ.sub_unit,
          learning_goal: pl.learning_goal ?? liveQ.learning_goal,
        };
        return normalizeProblemRecord(merged, effectivePlacement, idx);
      }
      return normalizeProblemRecord(
        {
          ...pl,
          pipeline_question_id: pl.question_id || null,
          question_id: (allowOverlay && matchedId) ? matchedId : `staging-${r.staging_id}`,
          staging_id: r.staging_id,
        },
        null,
        idx
      );
    };

    const problems = sortPreviewProblems(
      (stRows || [])
        .filter((r: any) => String(r.decision || "").toUpperCase() !== "SKIP")
        .map(mapStagingRowToPreview)
        .filter((p) => !isConfidentialQuestionObj(p))
    );

    const cutProblems = sortPreviewProblems(
      (stRows || [])
        .filter((r: any) => String(r.decision || "").toUpperCase() === "SKIP")
        .map(mapStagingRowToPreview)
        .filter((p) => !isConfidentialQuestionObj(p))
    );

    const stObj = asObject(batch.stats);
    const rawNps = Array.isArray(stObj.non_problems) ? stObj.non_problems : [];
    const nonProblems = reconcileChallengeStrategyNonProblems(
      rawNps
        .filter((np: any) => np && String(np.content || "").trim())
        .map((np: any, idx: number) => normalizeNonProblemRecord(np, idx))
        .sort((a: any, b: any) => a.page_number - b.page_number || a.sort_order - b.sort_order),
      problems
    );

    const slidePlans: Record<string, string[][]> = {};
    const rawBatchPlans = asObject(stObj.board_slide_plans);
    for (const [pgKey, rawMat] of Object.entries(rawBatchPlans)) {
      const clean = sanitizeSlideGroupMatrix(rawMat);
      if (clean) slidePlans[String(pgKey)] = clean;
    }
    const imageScales: Record<string, number> = {
      ...sanitizeImageScalesMap(stObj.board_image_scales),
    };
    const itemGaps: Record<string, number> = {
      ...sanitizeItemGapsMap(stObj.board_item_gaps),
    };
    for (const tq of liveTqByPk.values()) {
      const pgNum = Number(tq?.page_number) || 0;
      const tqMeta = asObject(tq?.raw_metadata);
      const clean = sanitizeSlideGroupMatrix(tqMeta.board_slide_plan);
      if (pgNum > 0 && clean) {
        slidePlans[String(pgNum)] = clean;
      }
      Object.assign(imageScales, sanitizeImageScalesMap(tqMeta.board_image_scales));
      Object.assign(itemGaps, sanitizeItemGapsMap(tqMeta.board_item_gaps));
    }

    return NextResponse.json({
      success: true,
      source_meta: {
        kind: "BATCH",
        batch_id: batch.batch_id,
        book_id: batch.target_book_id || null,
        title: `${describeCanonicalKey(batch.canonical_key)} (원고 배치 미리보기)`,
        canonical_key: batch.canonical_key,
        status: batch.status,
        source_file_name: batch.source_file_name,
      },
      problems,
      cut_problems: cutProblems,
      non_problems: nonProblems,
      twins_by_parent: {},
      slide_plans: slidePlans,
      image_scales: imageScales,
      item_gaps: itemGaps,
    });
  }

  // 2) DB 적재 교재(book_id 또는 book_name) 조회 모드
  let targetBook: Record<string, any> | null = null;
  if (bookId) {
    const { data: tb } = await db
      .from("textbook")
      .select("book_id, title, book_type, edition_code, edition_status, canonical_key")
      .eq("book_id", bookId)
      .maybeSingle();
    targetBook = tb || null;
  } else if (bookNameParam) {
    const { data: tbList } = await db
      .from("textbook")
      .select("book_id, title, book_type, edition_code, edition_status, canonical_key")
      .eq("title", bookNameParam)
      .order("created_at", { ascending: false })
      .limit(1);
    targetBook = (tbList && tbList[0]) || null;
  }

  const resolvedTitle = String(targetBook?.title || bookNameParam || "").normalize("NFC").trim();
  const resolvedBookId = String(targetBook?.book_id || bookId || "").trim();
  if (isConfidentialExamText(resolvedTitle)) {
    return jsonError(403, "대외비 진단평가·입학테스트 교재는 미리보기 대상에서 제외됩니다.");
  }

  // textbook_question 수록 정보 로드
  const placementsByQid = new Map<string, Record<string, any>>();
  const tqSlidePlansByPage: Record<string, string[][]> = {};
  const tqImageScales: Record<string, number> = {};
  const tqItemGaps: Record<string, number> = {};
  if (resolvedBookId) {
    const { data: tqRows } = await db
      .from("textbook_question")
      .select("question_id, page_number, question_number, sub_num, sub_sub_num, sort_order, corner_name, raw_metadata")
      .eq("book_id", resolvedBookId)
      .order("page_number", { ascending: true })
      .order("sort_order", { ascending: true })
      .limit(2000);
    for (const row of tqRows || []) {
      if (row?.question_id) {
        placementsByQid.set(String(row.question_id).trim(), row);
      }
      const pgNum = Number(row?.page_number) || 0;
      const rm = asObject(row?.raw_metadata);
      if (pgNum > 0 && !tqSlidePlansByPage[String(pgNum)]) {
        const cleanPlan = sanitizeSlideGroupMatrix(rm.board_slide_plan);
        if (cleanPlan) tqSlidePlansByPage[String(pgNum)] = cleanPlan;
      }
      Object.assign(tqImageScales, sanitizeImageScalesMap(rm.board_image_scales));
      Object.assign(tqItemGaps, sanitizeItemGapsMap(rm.board_item_gaps));
    }
  }

  const byQid = new Map<string, Record<string, any>>();

  // 수록 ID로 question_db 조회
  const linkedQids = Array.from(placementsByQid.keys());
  for (let i = 0; i < linkedQids.length; i += 150) {
    const chunk = linkedQids.slice(i, i + 150);
    const { data: qRows } = await db.from("question_db").select("*").in("question_id", chunk);
    for (const q of qRows || []) {
      if (q?.question_id && !q.is_hidden && !isConfidentialQuestionObj(q)) {
        byQid.set(String(q.question_id).trim(), q);
      }
    }
  }

  // book_name / source_book_name 직접 매칭 문항 병합
  // 단, 원고 검수로 수록(textbook_question)이 관리되는 초안(DRAFT) 교재는 textbook_question 만을 단일 기준으로 삼아 고아 문항 혼입을 방지
  const isManagedDraft = targetBook?.edition_status === "DRAFT" && placementsByQid.size > 0;
  if (resolvedTitle && !isManagedDraft) {
    const [{ data: directA }, { data: directB }] = await Promise.all([
      db.from("question_db").select("*").eq("book_name", resolvedTitle).limit(1500),
      db.from("question_db").select("*").eq("source_book_name", resolvedTitle).limit(1500),
    ]);
    for (const q of [...(directA || []), ...(directB || [])]) {
      if (q?.question_id && !q.is_hidden && !isConfidentialQuestionObj(q)) {
        const qid = String(q.question_id).trim();
        if (!byQid.has(qid)) byQid.set(qid, q);
      }
    }
  }

  const lineageInfo = await fetchSupersededLineageInfo(db);
  const { latestRows: latestBookQuestions } = filterLatestQuestionsForBook(
    Array.from(byQid.values()),
    {
      targetBook: resolvedTitle,
      placedQidSet: Array.from(placementsByQid.keys()),
      isManagedDraft,
      supersededIds: lineageInfo.publishedSupersededIds,
    }
  );

  const problems = sortPreviewProblems(
    latestBookQuestions
      .filter((q) => !q.parent_question_id || placementsByQid.has(String(q.question_id).trim()))
      .map((q, idx) => {
        const qid = String(q.question_id).trim();
        return normalizeProblemRecord(q, placementsByQid.get(qid) || null, idx);
      })
  );

  // 비문항(question_db_n) 조회 — 개별 숨김(is_hidden=true) 항목도 함께 내려주어 화면에서 On/Off 및 복구 가능하게 함
  let nonProblems: Array<Record<string, any>> = [];
  const npSlidePlansByPage: Record<string, string[][]> = {};
  const npImageScales: Record<string, number> = {};
  const npItemGaps: Record<string, number> = {};
  if (resolvedBookId || resolvedTitle) {
    let npQuery = db.from("question_db_n").select("*");
    if (resolvedBookId) npQuery = npQuery.eq("book_id", resolvedBookId);
    else npQuery = npQuery.eq("book_name", resolvedTitle);
    const { data: npRows, error: npErr } = await npQuery
      .order("page_number", { ascending: true })
      .order("sort_order", { ascending: true })
      .limit(500);
    if (!npErr && Array.isArray(npRows)) {
      nonProblems = reconcileChallengeStrategyNonProblems(
        npRows.map((np, idx) => normalizeNonProblemRecord(np, idx)),
        problems
      );
      for (const np of npRows) {
        const pgNum = parsePageInt(np);
        const tags = asObject(np?.raw_source_tags);
        if (pgNum > 0 && !npSlidePlansByPage[String(pgNum)]) {
          const cleanPlan = sanitizeSlideGroupMatrix(tags.board_slide_plan);
          if (cleanPlan) npSlidePlansByPage[String(pgNum)] = cleanPlan;
        }
        Object.assign(npImageScales, sanitizeImageScalesMap(tags.board_image_scales));
        Object.assign(npItemGaps, sanitizeItemGapsMap(tags.board_item_gaps));
      }
    }
  }

  // 연결된 최신 원고 배치(ingest_batch) 및 커트(SKIP)된 문항 목록 조회 (초안 교재에서도 1클릭 복구 및 반영 중 비문항 폴백 지원)
  let linkedBatchId: string | null = null;
  let linkedBatchApplying = false;
  const batchSlidePlansByPage: Record<string, string[][]> = {};
  let batchImageScales: Record<string, number> = {};
  let batchItemGaps: Record<string, number> = {};
  let cutProblems: Array<Record<string, any>> = [];
  if (resolvedBookId) {
    const { data: linkedBatches } = await db
      .from("ingest_batch")
      .select("batch_id, status, stats")
      .eq("target_book_id", resolvedBookId)
      .in("status", ["APPLIED", "PROCESSING", "REVIEW"])
      .order("created_at", { ascending: false })
      .limit(1);
    if (linkedBatches && linkedBatches[0]?.batch_id) {
      linkedBatchId = String(linkedBatches[0].batch_id);
      linkedBatchApplying = String(linkedBatches[0].status || "").toUpperCase() === "PROCESSING";
      const lbStats = asObject(linkedBatches[0].stats);
      // 초안 반영(PROCESSING) 도중에는 문항(150+건)이 먼저 적재되고 question_db_n 이 마지막에 적재되므로,
      // 아직 question_db_n 이 비어 있으면 배치 stats.non_problems 를 즉시 폴백으로 내려주어 개념 노트 누락을 원천 차단
      if (nonProblems.length === 0 && Array.isArray(lbStats.non_problems) && lbStats.non_problems.length > 0) {
        nonProblems = reconcileChallengeStrategyNonProblems(
          lbStats.non_problems
            .filter((np: any) => np && String(np.content || "").trim())
            .map((np: any, idx: number) => normalizeNonProblemRecord(np, idx))
            .sort((a: any, b: any) => a.page_number - b.page_number || a.sort_order - b.sort_order),
          problems
        );
      }
      const rawBp = asObject(lbStats.board_slide_plans);
      for (const [pgKey, rawMat] of Object.entries(rawBp)) {
        const cleanPlan = sanitizeSlideGroupMatrix(rawMat);
        if (cleanPlan) batchSlidePlansByPage[String(pgKey)] = cleanPlan;
      }
      batchImageScales = sanitizeImageScalesMap(lbStats.board_image_scales);
      batchItemGaps = sanitizeItemGapsMap(lbStats.board_item_gaps);
      const { data: skippedRows } = await db
        .from("question_ingest_staging")
        .select("staging_id, matched_question_id, payload")
        .eq("batch_id", linkedBatchId)
        .eq("decision", "SKIP")
        .order("staging_id", { ascending: true });
      if (Array.isArray(skippedRows) && skippedRows.length > 0) {
        cutProblems = sortPreviewProblems(
          skippedRows
            .map((sr: any, idx: number) => {
              const pl = asObject(sr.payload);
              const mId = String(sr.matched_question_id || "").trim();
              return normalizeProblemRecord(
                {
                  ...pl,
                  pipeline_question_id: pl.question_id || null,
                  question_id: mId || `staging-${sr.staging_id}`,
                  staging_id: sr.staging_id,
                },
                null,
                idx
              );
            })
            .filter((p) => !isConfidentialQuestionObj(p))
        );
      }
    }
  }

  // 해당 문항들의 말단 분류(E3+ depth8=쌍둥이 / depth6=유사, E1·2 depth6=쌍둥이 / depth5=유사) 기반 쌍둥이·유사 문항 조회 (본교재·워크북 제외)
  const twinsByParent: Record<string, Array<Record<string, any>>> = {};
  if (problems.length > 0) {
    try {
      const twinIdx = await getTaxonomyTwinIndex(db);
      const scopesByProbId = new Map<string, TaxonomyTwinScope>();
      const queryCodeSet = new Set<string>();

      for (const p of problems) {
        const pid = String(p?.question_id || "").trim();
        if (!pid) continue;
        const sc = resolveTaxonomyTwinScope(p, twinIdx);
        if (!sc) continue;
        scopesByProbId.set(pid, sc);
        sc.twinCodeSet.forEach((c) => queryCodeSet.add(c));
        sc.allD6Codes.slice(0, 40).forEach((c) => queryCodeSet.add(c));
      }

      const allCodes = Array.from(queryCodeSet);
      const rawTwinPool: any[] = [];
      const twinSelectCols =
        "question_id, item_id, taxonomy_id, sub_taxonomy_id, thk_taxonomy_id, derivation_type, problem_type, book_name, source_book_name, pdf_source, final_printed_page, question_number, sub_num, difficulty, question, question_2, options, answer, explanation, image_url, image_2_url, taxonomy_name, thk_taxonomy_name, is_hidden";

      const chunkQueries: Array<PromiseLike<{ data: any[] | null; error?: any }>> = [];
      for (let i = 0; i < allCodes.length; i += 60) {
        const chunk = allCodes.slice(i, i + 60);
        chunkQueries.push(
          db
            .from("question_db")
            .select(twinSelectCols)
            .or(`taxonomy_id.in.(${chunk.join(",")}),item_id.in.(${chunk.join(",")})`)
            .eq("is_hidden", false)
            .limit(500),
        );
      }
      const chunkResults = await Promise.all(chunkQueries);
      const dedupPool = new Map<string, any>();
      const pageProbIdSet = new Set(problems.map((p) => String(p?.question_id || "").trim()));
      for (const r of chunkResults) {
        for (const row of r.data || []) {
          const qid = String(row?.question_id || "").trim();
          if (!qid || pageProbIdSet.has(qid) || isConfidentialQuestionObj(row)) continue;
          if (isMainTextbookRow(row, twinIdx) || isWorkbookRow(row, twinIdx)) continue;
          if (!dedupPool.has(qid)) dedupPool.set(qid, row);
        }
      }
      rawTwinPool.push(...filterLatestQuestionsAcrossPool(Array.from(dedupPool.values()), { lineage: lineageInfo }));

      const poolByCode = new Map<string, any[]>();
      for (const row of rawTwinPool) {
        const code = sanitizeTaxCode(row.taxonomy_id) || sanitizeTaxCode(row.item_id);
        if (!code) continue;
        const arr = poolByCode.get(code) || [];
        arr.push(row);
        poolByCode.set(code, arr);
      }

      for (const [pid, sc] of scopesByProbId.entries()) {
        const twinHits: any[] = [];
        const simHits: any[] = [];
        const seenForPid = new Set<string>();

        for (const tc of sc.twinCodeSet) {
          for (const row of poolByCode.get(tc) || []) {
            if (seenForPid.has(row.question_id)) continue;
            if (classifyCandidateByTaxonomy(row, sc, twinIdx) === "TWIN") {
              seenForPid.add(row.question_id);
              twinHits.push({ ...row, derivation_type: "TWIN" });
            }
          }
        }
        for (const dc of sc.allD6Codes) {
          if (simHits.length >= 4) break;
          for (const row of poolByCode.get(dc) || []) {
            if (simHits.length >= 4) break;
            if (seenForPid.has(row.question_id)) continue;
            if (classifyCandidateByTaxonomy(row, sc, twinIdx) === "SIMILAR") {
              seenForPid.add(row.question_id);
              simHits.push({ ...row, derivation_type: "SIMILAR" });
            }
          }
        }
        const combined = [...twinHits.slice(0, 4), ...simHits.slice(0, 4)];
        if (combined.length > 0) twinsByParent[pid] = combined;
      }
    } catch (e: any) {
      console.warn("[board-preview] taxonomy twin matching warning:", e?.message || e);
    }
  }

  const qdbSlidePlansByPage: Record<string, string[][]> = {};
  const qdbImageScales: Record<string, number> = {};
  const qdbItemGaps: Record<string, number> = {};
  for (const q of latestBookQuestions) {
    const pgNum = parsePageInt(q);
    const vs = asObject(q?.visual_spec);
    if (pgNum > 0 && !qdbSlidePlansByPage[String(pgNum)]) {
      const cleanPlan = sanitizeSlideGroupMatrix(vs.board_slide_plan);
      if (cleanPlan) qdbSlidePlansByPage[String(pgNum)] = cleanPlan;
    }
    Object.assign(qdbImageScales, sanitizeImageScalesMap(vs.board_image_scales));
    Object.assign(qdbItemGaps, sanitizeItemGapsMap(vs.board_item_gaps));
  }

  const slidePlans: Record<string, string[][]> = {
    ...batchSlidePlansByPage,
    ...qdbSlidePlansByPage,
    ...npSlidePlansByPage,
    ...tqSlidePlansByPage,
  };
  const imageScales: Record<string, number> = {
    ...batchImageScales,
    ...qdbImageScales,
    ...npImageScales,
    ...tqImageScales,
  };
  const itemGaps: Record<string, number> = {
    ...batchItemGaps,
    ...qdbItemGaps,
    ...npItemGaps,
    ...tqItemGaps,
  };

  return NextResponse.json({
    success: true,
    source_meta: {
      kind: "BOOK",
      book_id: resolvedBookId || null,
      batch_id: linkedBatchId,
      apply_in_progress: linkedBatchApplying,
      title: resolvedTitle || "교재 미리보기",
      canonical_key: targetBook?.canonical_key || null,
      edition_status: targetBook?.edition_status || "PUBLISHED",
      edition_code: targetBook?.edition_code || null,
    },
    problems,
    cut_problems: cutProblems,
    non_problems: nonProblems,
    twins_by_parent: twinsByParent,
    slide_plans: slidePlans,
    image_scales: imageScales,
    item_gaps: itemGaps,
  });
}

// ============================================================================
// PATCH /api/board-preview — 전자칠판 미리보기 화면 내 문항·이미지·비문항 즉시 수정 API
// ============================================================================
export async function PATCH(req: NextRequest) {
  const auth = await verifyQuestionBankStaff(req, [
    ...INGEST_UPLOAD_MENUS,
    "/taxonomy-editor",
    "/board-preview",
    "action_edit_question",
  ]);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { staff } = auth;
  const { db } = staff;

  let body: any;
  try {
    body = await req.json();
  } catch {
    return jsonError(400, "JSON 본문이 필요합니다.");
  }

  const action = String(body?.action || "").trim();
  if (action && action !== "upload_image" && body && typeof body === "object") {
    for (const mathKey of [
      "question",
      "question_2",
      "shared_stem",
      "common_stem",
      "answer",
      "explanation",
      "solution",
      "step_1_concept",
      "step_2_approach",
      "step_3_process",
      "step_4_conclusion",
      "content",
      "options",
      "sub_questions",
      "sub_items",
    ]) {
      if (mathKey in body && body[mathKey] !== null && body[mathKey] !== undefined) {
        body[mathKey] = upgradeLatexFracDeep(body[mathKey]);
      }
    }
  }

  // 1) 클립보드 붙여넣기 / 크롭 / 원본 PDF 300dpi 재타겟팅 이미지 Storage 업로드
  if (action === "upload_image") {
    const imageBase64 = String(body?.imageBase64 || "").trim();
    const rawName = String(body?.fileName || "").trim();
    const contentType = String(body?.contentType || "image/png").trim() || "image/png";
    const hiDpiIngest = Boolean(body?.hiDpiIngest);
    if (!imageBase64) return jsonError(400, "업로드할 이미지 데이터가 비어 있습니다.");

    const defaultPrefix = hiDpiIngest ? "recrop" : "board_edit";
    const safeFileName = (rawName || `${defaultPrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`)
      .replace(/[^a-zA-Z0-9._-]/g, "_");
    const storagePath = hiDpiIngest ? `ingest/${safeFileName}` : safeFileName;
    const base64Clean = imageBase64.replace(/^data:image\/[a-zA-Z0-9.+-]+;base64,/, "");
    const buffer = Buffer.from(base64Clean, "base64");

    const { error: upErr } = await db.storage
      .from("question_images")
      .upload(storagePath, buffer, { contentType, upsert: true });
    if (upErr) {
      return jsonError(500, `이미지 스토리지 업로드 실패: ${upErr.message}`);
    }

    const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://kfwlmbwornivkrvoeqdh.supabase.co";
    const publicUrl = `${baseUrl}/storage/v1/object/public/question_images/${storagePath}`;
    return NextResponse.json({ success: true, publicUrl, storagePath });
  }

  // 2) 문항(question_db + textbook_question + question_ingest_staging) 인플레이스 즉시 저장
  if (action === "update_problem") {
    const rawQid = String(body?.question_id || "").trim();
    const stagingId = body?.staging_id ? Number(body.staging_id) : null;
    const bookId = String(body?.book_id || "").trim() || null;
    const batchId = String(body?.batch_id || "").trim() || null;
    const hintPageNum = body?.page_number ? Number(body.page_number) : null;
    const hintQNum = body?.question_number ? String(body.question_number).trim() : null;
    const hintSubNum = body?.sub_num !== undefined && body?.sub_num !== null ? Number(body.sub_num) || 0 : null;
    if (!rawQid && !stagingId && !(bookId && hintPageNum && hintQNum)) {
      return jsonError(400, "수정할 문항 ID가 필요합니다.");
    }

    const cleanStrOrNull = (v: unknown): string | null => {
      if (v === null || v === undefined) return null;
      const t = String(v).trim();
      return t ? t : null;
    };

    const hasKey = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
    const nextQuestion = hasKey("question") ? String(body.question ?? "") : undefined;
    const nextQuestion2 = hasKey("question_2") ? cleanStrOrNull(body.question_2) : undefined;
    const nextAnswer = hasKey("answer") ? cleanStrOrNull(body.answer) : undefined;
    const nextExplanation = hasKey("explanation") ? cleanStrOrNull(body.explanation) : undefined;
    const nextDifficulty = hasKey("difficulty") ? mapDifficulty(body.difficulty) : undefined;
    const nextVisualDesc = hasKey("visual_desc") ? cleanStrOrNull(body.visual_desc) : undefined;
    const nextLearningGoal = hasKey("learning_goal") ? cleanStrOrNull(body.learning_goal) : undefined;
    const nextImg1 = hasKey("image_url") ? cleanStrOrNull(body.image_url) : undefined;
    const nextImg2 = hasKey("image_2_url") ? cleanStrOrNull(body.image_2_url) : undefined;
    const nextImgBox1 = hasKey("image_box")
      ? body.image_box && typeof body.image_box === "object"
        ? asObject(body.image_box)
        : null
      : undefined;
    const nextImgBox2 = hasKey("image_2_box")
      ? body.image_2_box && typeof body.image_2_box === "object"
        ? asObject(body.image_2_box)
        : null
      : undefined;

    const hasNextPage = hasKey("next_page_number") && body.next_page_number !== null && body.next_page_number !== "";
    const parsedNextPage = hasNextPage ? Number(body.next_page_number) : undefined;
    if (hasNextPage && (!Number.isFinite(parsedNextPage) || parsedNextPage! < 1 || parsedNextPage! > 9999)) {
      return jsonError(400, "유효한 페이지 번호(1~9999)를 입력해 주세요.");
    }
    const nextPageNum = parsedNextPage !== undefined ? Math.floor(parsedNextPage) : undefined;

    const hasNextQNum = hasKey("next_question_number") && body.next_question_number !== null;
    const nextQuestionNumber = hasNextQNum
      ? String(body.next_question_number ?? "").normalize("NFC").trim().slice(0, 20)
      : undefined;
    if (hasNextQNum && !nextQuestionNumber) {
      return jsonError(400, "메인 문항 번호를 입력해 주세요. (예: 1, 확인1, 도전1)");
    }

    const hasNextSub = hasKey("next_sub_num");
    const parsedNextSub = hasNextSub
      ? body.next_sub_num === "" || body.next_sub_num === null || body.next_sub_num === undefined
        ? 0
        : Number(body.next_sub_num)
      : undefined;
    if (hasNextSub && (!Number.isFinite(parsedNextSub) || parsedNextSub! < 0 || parsedNextSub! > 99)) {
      return jsonError(400, "유효한 서브 번호(0~99, 단일 문항은 0 또는 비움)를 입력해 주세요.");
    }
    const nextSubNum = parsedNextSub !== undefined ? Math.floor(parsedNextSub) : undefined;

    const now = new Date().toISOString();

    const rewriteSourceFpFull = (
      fp: unknown,
      pNum: number,
      qNum: string,
      sNum: number
    ): string | null => {
      const s = typeof fp === "string" ? fp.trim() : "";
      if (!s) return null;
      const parts = s.split("#");
      if (parts.length >= 5) {
        parts[parts.length - 4] = String(pNum);
        parts[parts.length - 3] = qNum;
        parts[parts.length - 2] = String(sNum);
        return parts.join("#");
      }
      return s;
    };

    type PeerPlacementItem = {
      id: string;
      probKey: string;
      question_number: string;
      sub_num: number;
      sort_order: number;
    };

    const computePlacementSortAndShifts = (
      oldPos: { page: number; qnum: string; sub: number; sort: number },
      nextPos: { page: number; qnum: string; sub: number },
      rawPeers: PeerPlacementItem[]
    ): { sortOrder: number; shifts: Array<{ id: string; probKey: string; nextSort: number }> } => {
      const posChanged =
        nextPos.page !== oldPos.page || nextPos.qnum !== oldPos.qnum || nextPos.sub !== oldPos.sub;
      if (!posChanged) return { sortOrder: oldPos.sort, shifts: [] };

      const peers = [...rawPeers].sort(
        (a, b) =>
          a.sort_order - b.sort_order ||
          compareNatural(a.question_number, b.question_number) ||
          a.sub_num - b.sub_num
      );
      if (peers.length === 0) {
        return { sortOrder: nextPos.page === oldPos.page && oldPos.sort > 0 ? oldPos.sort : 10, shifts: [] };
      }

      const siblings = peers
        .filter((p) => p.question_number === nextPos.qnum)
        .sort((a, b) => a.sub_num - b.sub_num || a.sort_order - b.sort_order);

      const shiftFrom = (threshold: number, delta = 2) =>
        peers
          .filter((p) => p.sort_order >= threshold)
          .map((p) => ({ id: p.id, probKey: p.probKey, nextSort: p.sort_order + delta }));

      if (siblings.length > 0) {
        const prevSibs = siblings.filter((s) => s.sub_num <= nextPos.sub);
        if (prevSibs.length > 0) {
          const anchor = prevSibs[prevSibs.length - 1];
          if (nextPos.page === oldPos.page && oldPos.sort > anchor.sort_order) {
            const hasInterveningOther = peers.some(
              (p) =>
                p.question_number !== nextPos.qnum &&
                p.sort_order > anchor.sort_order &&
                p.sort_order < oldPos.sort
            );
            const hasLaterSubBefore = siblings.some(
              (s) => s.sub_num > nextPos.sub && s.sort_order < oldPos.sort
            );
            if (!hasInterveningOther && !hasLaterSubBefore) {
              return { sortOrder: oldPos.sort, shifts: [] };
            }
          }
          const desired = anchor.sort_order + 1;
          const occupied = peers.some((p) => p.sort_order >= desired);
          return {
            sortOrder: desired,
            shifts: occupied ? shiftFrom(desired, 2) : [],
          };
        } else {
          const firstSib = siblings[0];
          if (nextPos.page === oldPos.page && oldPos.sort > 0 && oldPos.sort < firstSib.sort_order) {
            const hasInterveningOther = peers.some(
              (p) =>
                p.question_number !== nextPos.qnum &&
                p.sort_order > oldPos.sort &&
                p.sort_order < firstSib.sort_order
            );
            if (!hasInterveningOther) {
              return { sortOrder: oldPos.sort, shifts: [] };
            }
          }
          const desired = Math.max(1, firstSib.sort_order);
          return {
            sortOrder: desired,
            shifts: shiftFrom(desired, 2),
          };
        }
      }

      // 같은 쪽에서 형제 소문항이 없는 새 문항번호로만 바꾼 경우 기존 화면 상하 위치(sort_order)를 그대로 유지
      if (nextPos.page === oldPos.page) {
        return { sortOrder: oldPos.sort > 0 ? oldPos.sort : 10, shifts: [] };
      }

      // 다른 쪽으로 이동한 경우: 숫자형 문항번호 순서에 맞춰 자연스러운 위치 배정
      if (/^\d+$/.test(nextPos.qnum)) {
        const numericPeers = peers.filter((p) => /^\d+$/.test(p.question_number));
        if (
          numericPeers.length > 0 &&
          compareNatural(nextPos.qnum, numericPeers[0].question_number) < 0 &&
          numericPeers[0].id === peers[0].id
        ) {
          if (peers[0].sort_order > 2) {
            return { sortOrder: peers[0].sort_order - 2, shifts: [] };
          }
          return { sortOrder: 5, shifts: shiftFrom(1, 10) };
        }
        const prevNumeric = numericPeers.filter((p) => compareNatural(p.question_number, nextPos.qnum) <= 0);
        if (prevNumeric.length > 0) {
          const anchor = prevNumeric[prevNumeric.length - 1];
          const desired = anchor.sort_order + 1;
          const hasAfter = peers.some((p) => p.sort_order >= desired);
          return {
            sortOrder: desired,
            shifts: hasAfter ? shiftFrom(desired, 2) : [],
          };
        }
      }

      return {
        sortOrder: (peers[peers.length - 1].sort_order || 10) + 10,
        shifts: [],
      };
    };

    // 대기실(staging) 행에 페이로드 수정사항을 기록하는 공통 헬퍼
    const applyPatchToStagingPayload = (
      basePayload: unknown,
      placementOverride?: { page: number; qnum: string; sub: number; sort: number; pk?: string }
    ): Record<string, any> => {
      const nextPayload: Record<string, any> = { ...asObject(basePayload) };
      if (nextQuestion !== undefined) {
        nextPayload.question = nextQuestion;
        delete nextPayload.question_with_visual_text;
      }
      if (nextQuestion2 !== undefined) nextPayload.question_2 = nextQuestion2;
      if (nextAnswer !== undefined) nextPayload.answer = nextAnswer;
      if (nextExplanation !== undefined) nextPayload.explanation = nextExplanation;
      if (nextDifficulty !== undefined) nextPayload.difficulty = nextDifficulty;
      if (nextVisualDesc !== undefined) nextPayload.visual_desc = nextVisualDesc;
      if (nextLearningGoal !== undefined) nextPayload.learning_goal = nextLearningGoal;
      if (nextImg1 !== undefined) {
        nextPayload.image_url = nextImg1;
        nextPayload._dropped_images = false;
      }
      if (nextImgBox1 !== undefined) {
        nextPayload.image_box = nextImgBox1;
      }
      if (nextImg2 !== undefined) {
        nextPayload.image_2_url = nextImg2;
        if (nextImg2) nextPayload._dropped_images = false;
      }
      if (nextImgBox2 !== undefined) {
        nextPayload.image_2_box = nextImgBox2;
      }
      if (placementOverride) {
        nextPayload.page_number = placementOverride.page;
        nextPayload.final_printed_page = String(placementOverride.page);
        nextPayload.detected_page_num = placementOverride.page;
        nextPayload.question_number = placementOverride.qnum;
        nextPayload.sub_num = placementOverride.sub;
        nextPayload.sort_order = placementOverride.sort;
        if (placementOverride.pk) nextPayload.placement_key = placementOverride.pk;
        if (nextPayload.source_fingerprint) {
          nextPayload.source_fingerprint = rewriteSourceFpFull(
            nextPayload.source_fingerprint,
            placementOverride.page,
            placementOverride.qnum,
            placementOverride.sub
          );
        }
      }
      return nextPayload;
    };

    const persistStagingOnlyUpdate = async (stRow: Record<string, any>, fallbackQid: string) => {
      const basePl = asObject(stRow.payload);
      const oldPage = parsePageInt(basePl);
      const oldQNum = String(basePl.question_number ?? hintQNum ?? "1").trim();
      const oldSub = Number(basePl.sub_num ?? hintSubNum ?? 0) || 0;
      const oldSubSub = Number(basePl.sub_sub_num ?? 0) || 0;
      const oldSort = Number(basePl.sort_order ?? 10) || 10;
      const corner = String(basePl.corner_name ?? basePl.sub_unit ?? "").trim();

      const effPage = nextPageNum ?? oldPage;
      const effQNum = nextQuestionNumber ?? oldQNum;
      const effSub = nextSubNum ?? oldSub;
      const posChanged = effPage !== oldPage || effQNum !== oldQNum || effSub !== oldSub;

      let effSort = oldSort;
      const shiftedSortOrders: Record<string, number> = {};
      let nextStgPk: string | undefined = undefined;

      if (posChanged && stRow.batch_id) {
        const { data: batchRows } = await db
          .from("question_ingest_staging")
          .select("staging_id, placement_key, matched_question_id, decision, payload")
          .eq("batch_id", stRow.batch_id)
          .order("staging_id", { ascending: true });

        const targetPagePeers: PeerPlacementItem[] = [];
        for (const br of batchRows || []) {
          if (Number(br.staging_id) === Number(stRow.staging_id)) continue;
          if (String(br.decision || "").toUpperCase() === "SKIP") continue;
          const bpl = asObject(br.payload);
          if (parsePageInt(bpl) !== effPage) continue;
          const mId = String(br.matched_question_id || "").trim();
          targetPagePeers.push({
            id: String(br.staging_id),
            probKey: mId || `staging-${br.staging_id}`,
            question_number: String(bpl.question_number ?? "1").trim(),
            sub_num: Number(bpl.sub_num ?? 0) || 0,
            sort_order: Number(bpl.sort_order ?? 10) || 10,
          });
        }

        const { sortOrder, shifts } = computePlacementSortAndShifts(
          { page: oldPage, qnum: oldQNum, sub: oldSub, sort: oldSort },
          { page: effPage, qnum: effQNum, sub: effSub },
          targetPagePeers
        );
        effSort = sortOrder;

        for (const sh of shifts) {
          const hit = (batchRows || []).find((x: any) => String(x.staging_id) === sh.id);
          if (!hit) continue;
          const hPl = { ...asObject(hit.payload), sort_order: sh.nextSort };
          await db.from("question_ingest_staging").update({ payload: hPl }).eq("staging_id", hit.staging_id);
          shiftedSortOrders[sh.probKey] = sh.nextSort;
        }

        const candidatePk = `${effPage}|${corner}|${String(effSort).padStart(4, "0")}|${effQNum}|${effSub}|${oldSubSub}`;
        const occupied = new Set(
          (batchRows || [])
            .filter((x: any) => Number(x.staging_id) !== Number(stRow.staging_id))
            .map((x: any) => String(x.placement_key || ""))
        );
        nextStgPk = occupied.has(candidatePk) ? `${candidatePk}|s${stRow.staging_id}` : candidatePk;
      }

      const nextPayload = applyPatchToStagingPayload(
        stRow.payload,
        posChanged ? { page: effPage, qnum: effQNum, sub: effSub, sort: effSort, pk: nextStgPk } : undefined
      );
      const stUpdateObj: Record<string, any> = { payload: nextPayload };
      if (nextStgPk) stUpdateObj.placement_key = nextStgPk;
      if (posChanged && nextPayload.source_fingerprint) {
        stUpdateObj.source_fingerprint = nextPayload.source_fingerprint;
      }

      const { error: stUpdErr } = await db
        .from("question_ingest_staging")
        .update(stUpdateObj)
        .eq("staging_id", stRow.staging_id);
      if (stUpdErr) return jsonError(500, `대기실 저장 실패: ${stUpdErr.message}`);

      if (posChanged && effPage !== oldPage && stRow.batch_id) {
        const { batch } = await loadBatch(db, String(stRow.batch_id));
        if (batch) {
          const stObj = { ...asObject(batch.stats) };
          const plans = { ...asObject(stObj.board_slide_plans) };
          const oldPageKey = String(oldPage);
          if (Array.isArray(plans[oldPageKey])) {
            const dropKeys = new Set([`prob:staging-${stRow.staging_id}`, `prob:${fallbackQid}`]);
            const cleaned = plans[oldPageKey]
              .map((g: any) => (Array.isArray(g) ? g.filter((k: string) => !dropKeys.has(k)) : []))
              .filter((g: string[]) => g.length > 0);
            if (cleaned.length > 0) plans[oldPageKey] = cleaned;
            else delete plans[oldPageKey];
            stObj.board_slide_plans = plans;
            await db.from("ingest_batch").update({ stats: stObj }).eq("batch_id", stRow.batch_id);
          }
        }
      }

      return NextResponse.json({
        success: true,
        question_id: fallbackQid,
        page_number: effPage,
        final_printed_page: String(effPage),
        question_number: effQNum,
        sub_num: effSub,
        sort_order: effSort,
        shifted_sort_orders: shiftedSortOrders,
      });
    };

    let resolvedQid = rawQid;
    let resolvedStagingRow: Record<string, any> | null = null;

    if (stagingId) {
      const { data: stLookup } = await db
        .from("question_ingest_staging")
        .select("staging_id, batch_id, placement_key, matched_question_id, decision, payload")
        .eq("staging_id", stagingId)
        .maybeSingle();
      if (stLookup) {
        resolvedStagingRow = stLookup;
        const mQid = String(stLookup.matched_question_id || "").trim();
        let batchIsApplied = false;
        if (stLookup.batch_id) {
          const { data: bRow } = await db
            .from("ingest_batch")
            .select("status")
            .eq("batch_id", stLookup.batch_id)
            .maybeSingle();
          batchIsApplied = String(bRow?.status || "").toUpperCase() === "APPLIED";
        }
        const stDecision = String(stLookup.decision || "").toUpperCase();
        if (mQid && (batchIsApplied || stDecision === "LINK_EXISTING")) {
          resolvedQid = mQid;
        } else if (!batchIsApplied) {
          resolvedQid = `staging-${stLookup.staging_id}`;
        }
      }
    }

    const isStagingPrefix = !resolvedQid || resolvedQid.startsWith("staging-") || resolvedQid.startsWith("tmp-");

    // 2-A) 아직 초안 반영 전인 대기실(staging) 전용 문항 수정
    if (isStagingPrefix && resolvedStagingRow) {
      return await persistStagingOnlyUpdate(
        resolvedStagingRow,
        resolvedQid || `staging-${resolvedStagingRow.staging_id}`
      );
    }

    // 2-B) 실제 question_db 문항 조회 + 파이프라인 임시 UUID / 초안 반영 후 갱신 ID 자동 역추적
    let { data: exRow, error: exErr } = resolvedQid
      ? await db.from("question_db").select("*").eq("question_id", resolvedQid).maybeSingle()
      : { data: null, error: null };

    // (폴백 1) 화면이 초안 반영 전의 pipeline_question_id 를 들고 있었던 경우 textbook_question.raw_metadata 에서 실제 적재된 question_id 역추적
    if (!exRow && rawQid && !rawQid.startsWith("staging-") && !rawQid.startsWith("tmp-")) {
      let tqFallbackQuery = db
        .from("textbook_question")
        .select("question_id, book_id, raw_metadata")
        .or(`raw_metadata->>pipeline_question_id.eq.${rawQid},raw_metadata->>question_id.eq.${rawQid}`)
        .limit(5);
      if (bookId) {
        tqFallbackQuery = tqFallbackQuery.eq("book_id", bookId);
      }
      const { data: fbTqs } = await tqFallbackQuery;
      const mappedQid = String(fbTqs?.[0]?.question_id || "").trim();
      if (mappedQid) {
        const retry = await db.from("question_db").select("*").eq("question_id", mappedQid).maybeSingle();
        if (retry.data) {
          resolvedQid = mappedQid;
          exRow = retry.data;
          exErr = null;
        }
      }
    }

    // (폴백 2) question_ingest_staging 의 payload.question_id 로 역추적 (초안 반영 완료 시 matched_question_id 로 연결, 미반영 시 staging 직접 저장)
    if (!exRow && rawQid && !rawQid.startsWith("staging-") && !rawQid.startsWith("tmp-")) {
      let stFbQuery = db
        .from("question_ingest_staging")
        .select("staging_id, batch_id, matched_question_id, payload")
        .eq("payload->>question_id", rawQid)
        .order("staging_id", { ascending: false })
        .limit(5);
      if (batchId) {
        stFbQuery = stFbQuery.eq("batch_id", batchId);
      }
      const { data: fbSts } = await stFbQuery;
      const hitSt = fbSts?.[0] || resolvedStagingRow;
      if (hitSt) {
        resolvedStagingRow = hitSt;
        const mQid = String(hitSt.matched_question_id || "").trim();
        if (mQid) {
          const retry = await db.from("question_db").select("*").eq("question_id", mQid).maybeSingle();
          if (retry.data) {
            resolvedQid = mQid;
            exRow = retry.data;
            exErr = null;
          }
        }
        // 아직 question_db 에 적재되기 전인 REVIEW 상태 배치 문항이면 대기실(staging)에 안전하게 바로 저장!
        if (!exRow) {
          return await persistStagingOnlyUpdate(hitSt, `staging-${hitSt.staging_id}`);
        }
      }
    }

    // (폴백 3) 현재 교재(book_id) 내 동일 쪽·문항번호·소문항 수록 정보로 최신 적재 question_id 역추적 (초안 재생성·개편 분기 후 열린 탭 보호)
    if (!exRow && bookId && hintPageNum && hintQNum) {
      let tqPosQuery = db
        .from("textbook_question")
        .select("question_id")
        .eq("book_id", bookId)
        .eq("page_number", hintPageNum)
        .eq("question_number", hintQNum)
        .limit(5);
      if (hintSubNum !== null) {
        tqPosQuery = tqPosQuery.eq("sub_num", hintSubNum);
      }
      const { data: posTqs } = await tqPosQuery;
      const posQid = String(posTqs?.[0]?.question_id || "").trim();
      if (posQid) {
        const retry = await db.from("question_db").select("*").eq("question_id", posQid).maybeSingle();
        if (retry.data) {
          resolvedQid = posQid;
          exRow = retry.data;
          exErr = null;
        }
      }
    }

    // (폴백 4) stagingId 가 주어졌는데 matched_question_id 가 아직 DB에 없는 경우에도 대기실에 저장
    if (!exRow && resolvedStagingRow) {
      return await persistStagingOnlyUpdate(
        resolvedStagingRow,
        `staging-${resolvedStagingRow.staging_id}`
      );
    }

    if (exErr || !exRow) {
      return jsonError(404, "수정할 문항을 question_db 에서 찾을 수 없습니다.");
    }
    if (isConfidentialQuestionObj(exRow)) {
      return jsonError(403, "대외비 진단평가·입학테스트 문항은 수정할 수 없습니다.");
    }

    // 현재 교재 수록 행(textbook_question) 및 타 교재 공유 여부 확인
    const { data: allLinkedTqs } = await db
      .from("textbook_question")
      .select("tq_id, book_id, page_number, question_number, sub_num, sub_sub_num, sort_order, corner_name, placement_key, ingest_batch_id, raw_metadata")
      .eq("question_id", resolvedQid);

    const currentBookTq =
      (bookId ? (allLinkedTqs || []).find((r: any) => String(r.book_id) === bookId) : (allLinkedTqs || [])[0]) ||
      null;
    const otherBookUses = Boolean(
      bookId && (allLinkedTqs || []).some((r: any) => String(r.book_id) !== bookId)
    );

    const oldPageNum = Number(currentBookTq?.page_number ?? hintPageNum ?? parsePageInt(exRow)) || 1;
    const oldQNum = String(currentBookTq?.question_number ?? hintQNum ?? exRow.question_number ?? "1").trim();
    const oldSubNum = Number(currentBookTq?.sub_num ?? hintSubNum ?? exRow.sub_num ?? 0) || 0;
    const oldSubSubNum = Number(currentBookTq?.sub_sub_num ?? exRow.sub_sub_num ?? 0) || 0;
    const oldSortOrder =
      Number(currentBookTq?.sort_order ?? asObject(currentBookTq?.raw_metadata).sort_order ?? exRow.sort_order ?? 10) ||
      10;
    const oldCornerName = String(
      currentBookTq?.corner_name ??
        asObject(currentBookTq?.raw_metadata).corner_name ??
        exRow.corner_name ??
        exRow.sub_unit ??
        ""
    ).trim();

    const effPageNum = nextPageNum ?? oldPageNum;
    const effQNum = nextQuestionNumber ?? oldQNum;
    const effSubNum = nextSubNum ?? oldSubNum;
    const posChanged =
      (nextPageNum !== undefined && nextPageNum !== oldPageNum) ||
      (nextQuestionNumber !== undefined && nextQuestionNumber !== oldQNum) ||
      (nextSubNum !== undefined && nextSubNum !== oldSubNum);

    let effSortOrder = oldSortOrder;
    const shiftedSortOrders: Record<string, number> = {};
    const activeBookIdForPos = String(currentBookTq?.book_id || bookId || "").trim() || null;

    if (posChanged && activeBookIdForPos) {
      const { data: targetPageTqs } = await db
        .from("textbook_question")
        .select("tq_id, question_id, question_number, sub_num, sort_order, raw_metadata")
        .eq("book_id", activeBookIdForPos)
        .eq("page_number", effPageNum)
        .order("sort_order", { ascending: true });

      const peerItems: PeerPlacementItem[] = (targetPageTqs || [])
        .filter((r: any) => !currentBookTq || Number(r.tq_id) !== Number(currentBookTq.tq_id))
        .map((r: any) => ({
          id: String(r.tq_id),
          probKey: String(r.question_id || ""),
          question_number: String(r.question_number ?? "1").trim(),
          sub_num: Number(r.sub_num ?? 0) || 0,
          sort_order: Number(r.sort_order ?? 10) || 10,
        }));

      const { sortOrder, shifts } = computePlacementSortAndShifts(
        { page: oldPageNum, qnum: oldQNum, sub: oldSubNum, sort: oldSortOrder },
        { page: effPageNum, qnum: effQNum, sub: effSubNum },
        peerItems
      );
      effSortOrder = sortOrder;

      for (const sh of shifts) {
        const hitTq = (targetPageTqs || []).find((r: any) => String(r.tq_id) === sh.id);
        if (!hitTq) continue;
        const hitMeta = { ...asObject(hitTq.raw_metadata), sort_order: sh.nextSort };
        await db
          .from("textbook_question")
          .update({ sort_order: sh.nextSort, raw_metadata: hitMeta })
          .eq("tq_id", hitTq.tq_id);
        if (sh.probKey) shiftedSortOrders[sh.probKey] = sh.nextSort;
      }
    }

    const qPatch: Record<string, any> = { updated_at: now };
    if (nextQuestion !== undefined) qPatch.question = nextQuestion;
    if (nextQuestion2 !== undefined) qPatch.question_2 = nextQuestion2;
    if (nextAnswer !== undefined) qPatch.answer = nextAnswer;
    if (nextExplanation !== undefined) qPatch.explanation = nextExplanation;
    if (nextDifficulty !== undefined) qPatch.difficulty = nextDifficulty;
    if (nextVisualDesc !== undefined) qPatch.visual_desc = nextVisualDesc;
    if (nextImg1 !== undefined) qPatch.image_url = nextImg1;
    if (nextImg2 !== undefined) qPatch.image_2_url = nextImg2;
    if (nextImgBox1 !== undefined && "image_box" in exRow) qPatch.image_box = nextImgBox1;
    if (nextImgBox2 !== undefined && "image_2_box" in exRow) qPatch.image_2_box = nextImgBox2;

    if (posChanged && !otherBookUses) {
      qPatch.final_printed_page = String(effPageNum);
      if ("detected_page_num" in exRow) qPatch.detected_page_num = effPageNum;
      if ("page_number" in exRow) qPatch.page_number = effPageNum;
      qPatch.question_number = effQNum;
      qPatch.sub_num = effSubNum;
      if ("sort_order" in exRow) qPatch.sort_order = effSortOrder;
      if ("source_fingerprint" in exRow && exRow.source_fingerprint) {
        qPatch.source_fingerprint = rewriteSourceFpFull(
          exRow.source_fingerprint,
          effPageNum,
          effQNum,
          effSubNum
        );
      }
    }

    const effImg1 = nextImg1 !== undefined ? nextImg1 : exRow.image_url;
    const effImg2 = nextImg2 !== undefined ? nextImg2 : exRow.image_2_url;
    if ("learning_goal" in exRow && nextLearningGoal !== undefined) {
      qPatch.learning_goal = nextLearningGoal;
    }
    if (nextImg1 !== undefined || nextImg2 !== undefined) {
      qPatch.has_visual = Boolean(effImg1 || effImg2);
    }

    const textChanged =
      (nextQuestion !== undefined && nextQuestion !== String(exRow.question || "")) ||
      (nextQuestion2 !== undefined && (nextQuestion2 || null) !== (exRow.question_2 || null)) ||
      (nextAnswer !== undefined && (nextAnswer || null) !== (exRow.answer || null)) ||
      (nextExplanation !== undefined && (nextExplanation || null) !== (exRow.explanation || null));

    let effectiveQid = resolvedQid;
    let createdRevision = false;
    const prevLogId = await getLatestLogIdForQuestion(db, resolvedQid);
    const authActorRes = await authenticateQuestionActor(req);

    let { error: directUpdErr } = await db
      .from("question_db")
      .update(qPatch)
      .eq("question_id", resolvedQid);

    if (directUpdErr && isMissingV3ColumnError(directUpdErr)) {
      const retryV3 = await db
        .from("question_db")
        .update(stripV3QuestionColumns(qPatch))
        .eq("question_id", resolvedQid);
      directUpdErr = retryV3.error;
    }

    if (directUpdErr) {
      if (!isLockedQuestionError(directUpdErr)) {
        return jsonError(500, `question_db 수정 실패: ${directUpdErr.message}`);
      }

      // 잠긴 문항(학생 학습 이력 연결)인 경우:
      // 1) 본문 변경이 없고 수록 테이블(currentBookTq)이 존재하면 이미지 감사 RPC 실행 후 수록 테이블에서 쪽수·문항번호를 갱신
      const mustBranchForDirectBookPos = !activeBookIdForPos && !currentBookTq && posChanged;
      if (!textChanged && !mustBranchForDirectBookPos) {
        if (nextImg1 !== undefined || nextImg2 !== undefined || nextVisualDesc !== undefined) {
          const imgRpcPatch: Record<string, any> = {
            ...(nextImg1 !== undefined ? { image_url: nextImg1 } : {}),
            ...(nextImg2 !== undefined ? { image_2_url: nextImg2 } : {}),
            ...(nextVisualDesc !== undefined ? { visual_desc: nextVisualDesc } : {}),
            has_visual: Boolean(effImg1 || effImg2),
            updated_at: now,
          };
          const { error: rpcErr } = await db.rpc("overwrite_question_images_from_ingest", {
            p_question_id: resolvedQid,
            p_patch: imgRpcPatch,
            p_changed_by: staff.name || "board_preview_edit",
          });
          if (rpcErr) {
            console.warn("[board-preview/PATCH] locked image RPC fallback:", rpcErr.message);
          }
        }
      } else {
        // 2) 본문/정답까지 수정했거나(또는 수록 테이블 없는 레거시 잠금 문항의 위치 변경 시): 기존 잠긴 문항은 보존하고 자동으로 개편 문항(REVISION_OF) 분기
        const newId = randomUUID();
        const mergedRecord = {
          ...exRow,
          ...qPatch,
          ...(posChanged
            ? {
                final_printed_page: String(effPageNum),
                detected_page_num: effPageNum,
                question_number: effQNum,
                sub_num: effSubNum,
              }
            : {}),
          question_id: newId,
          origin_question_id: resolvedQid,
        };
        const insertRow = buildQuestionDbInsertRow(
          mergedRecord,
          String(exRow.book_name || exRow.source_book_name || "")
        );
        delete insertRow.content_hash;

        let { error: insErr } = await db.from("question_db").insert(insertRow);
        if (insErr && isMissingV3ColumnError(insErr)) {
          const retry = await db.from("question_db").insert(stripV3QuestionColumns(insertRow));
          insErr = retry.error;
        }
        if (insErr) {
          return jsonError(500, `잠긴 문항 개편본 자동 생성 실패: ${insErr.message}`);
        }
        await db.from("question_relation").upsert(
          {
            from_question_id: newId,
            to_question_id: resolvedQid,
            relation_type: "REVISION_OF",
            source: "HUMAN",
            note: "전자칠판 미리보기 인플레이스 수정으로 자동 개편 분기",
            created_by: staff.name,
          },
          { onConflict: "from_question_id,to_question_id,relation_type", ignoreDuplicates: true }
        );
        effectiveQid = newId;
        createdRevision = true;
        invalidateSupersededLineageCache();
      }
    }

    await deleteTriggerLogsAfter(db, resolvedQid, prevLogId);
    if (authActorRes.ok && !authActorRes.actor.isStrictSuperAdmin) {
      const diff = computeQuestionFieldDiffs(exRow, qPatch);
      if (diff.changedFields.length > 0) {
        await insertDetailedAuditLog({
          actor: authActorRes.actor,
          questionId: effectiveQid,
          changeKind: "QUESTION_EDIT",
          actionLabel: "전자칠판 미리보기 즉시 수정",
          sourceScreen: "/board-preview",
          sourceLabel: "전자칠판 가로 재배치",
          changedFields: diff.changedFields,
          oldValues: diff.oldValues,
          newValues: diff.newValues,
          questionSnapshot: buildQuestionSnapshotMeta({ ...exRow, ...qPatch }),
        });
      }
    }

    // textbook_question 수록 정보(raw_metadata 및 쪽수·메인번호·서브번호·순서 포함) 동기화
    const tqRowsToSync =
      createdRevision && bookId
        ? (allLinkedTqs || []).filter((r: any) => String(r.book_id) === bookId)
        : allLinkedTqs || [];

    for (const tq of tqRowsToSync) {
      const isCurrentBookRow = !bookId || String(tq.book_id) === bookId;
      const meta: Record<string, any> = { ...asObject(tq.raw_metadata) };
      if (nextQuestion !== undefined) {
        meta.question = nextQuestion;
        delete meta.question_with_visual_text;
      }
      if (nextQuestion2 !== undefined) meta.question_2 = nextQuestion2;
      if (nextVisualDesc !== undefined) meta.visual_desc = nextVisualDesc;
      if (nextImg1 !== undefined) {
        meta.image_url = nextImg1;
        meta.imageUrl = nextImg1;
        meta.image_deleted = !nextImg1;
        if (nextImg1) meta._dropped_images = false;
      }
      if (nextImgBox1 !== undefined) {
        meta.image_box = nextImgBox1;
      }
      if (nextImg2 !== undefined) {
        meta.image_2_url = nextImg2;
        meta.image2Url = nextImg2;
        meta.image_2_deleted = !nextImg2;
        if (nextImg2) meta._dropped_images = false;
      }
      if (nextImgBox2 !== undefined) {
        meta.image_2_box = nextImgBox2;
      }

      const tqUpdate: Record<string, any> = {
        question_id: effectiveQid,
      };
      if (nextQuestion !== undefined) tqUpdate.question = nextQuestion;
      if (nextAnswer !== undefined) tqUpdate.answer = nextAnswer;
      if (nextDifficulty !== undefined) tqUpdate.difficulty = nextDifficulty;

      if (posChanged && isCurrentBookRow) {
        meta.page_number = effPageNum;
        meta.final_printed_page = String(effPageNum);
        meta.detected_page_num = effPageNum;
        meta.question_number = effQNum;
        meta.sub_num = effSubNum;
        meta.sort_order = effSortOrder;
        if (meta.source_fingerprint) {
          meta.source_fingerprint = rewriteSourceFpFull(
            meta.source_fingerprint,
            effPageNum,
            effQNum,
            effSubNum
          );
        }

        // 다른 쪽으로 이동할 때 기존 쪽의 board_slide_plan 이 이동하는 행에 실려 있었다면 원래 쪽의 남은 첫 문항으로 이관
        if (effPageNum !== Number(tq.page_number) && meta.board_slide_plan !== undefined) {
          const oldPlan = sanitizeSlideGroupMatrix(meta.board_slide_plan);
          delete meta.board_slide_plan;
          if (oldPlan && tq.book_id) {
            const dropSet = new Set([`prob:${resolvedQid}`, `prob:${effectiveQid}`]);
            const remainingPlan = oldPlan
              .map((g) => g.filter((k) => !dropSet.has(k)))
              .filter((g) => g.length > 0);
            if (remainingPlan.length > 0) {
              const { data: remOldTqs } = await db
                .from("textbook_question")
                .select("tq_id, raw_metadata")
                .eq("book_id", tq.book_id)
                .eq("page_number", Number(tq.page_number))
                .neq("tq_id", tq.tq_id)
                .order("sort_order", { ascending: true })
                .limit(1);
              if (remOldTqs && remOldTqs[0]) {
                const remMeta = { ...asObject(remOldTqs[0].raw_metadata), board_slide_plan: remainingPlan };
                await db.from("textbook_question").update({ raw_metadata: remMeta }).eq("tq_id", remOldTqs[0].tq_id);
              }
            }
          }
        }

        const tqCorner = String(tq.corner_name ?? oldCornerName ?? "").trim();
        const tqSubSub = Number(tq.sub_sub_num ?? oldSubSubNum) || 0;
        let nextTqPk = `${effPageNum}|${tqCorner}|${String(effSortOrder).padStart(4, "0")}|${effQNum}|${effSubNum}|${tqSubSub}`;
        if (tq.book_id) {
          const { data: pkCollision } = await db
            .from("textbook_question")
            .select("tq_id")
            .eq("book_id", tq.book_id)
            .eq("placement_key", nextTqPk)
            .neq("tq_id", tq.tq_id)
            .limit(1);
          if (pkCollision && pkCollision.length > 0) {
            nextTqPk = `${nextTqPk}|${effectiveQid.slice(0, 8)}`;
          }
        }
        meta.placement_key = nextTqPk;

        tqUpdate.page_number = effPageNum;
        tqUpdate.question_number = effQNum;
        tqUpdate.sub_num = effSubNum;
        tqUpdate.sort_order = effSortOrder;
        tqUpdate.placement_key = nextTqPk;
      }

      tqUpdate.raw_metadata = meta;
      await db.from("textbook_question").update(tqUpdate).eq("tq_id", tq.tq_id);
    }

    // 페이지 이동 시 원래 페이지의 다른 수록 행이나 배치 stats 에 있던 수동 구간 플랜에서도 이동한 문항 키를 정리
    const resolvedBatchForSync =
      batchId ||
      (currentBookTq?.ingest_batch_id ? String(currentBookTq.ingest_batch_id).trim() : null);

    if (posChanged && effPageNum !== oldPageNum) {
      const dropKeys = new Set([`prob:${resolvedQid}`, `prob:${effectiveQid}`]);
      if (activeBookIdForPos) {
        const { data: oldPageTqs } = await db
          .from("textbook_question")
          .select("tq_id, raw_metadata")
          .eq("book_id", activeBookIdForPos)
          .eq("page_number", oldPageNum);
        for (const otq of oldPageTqs || []) {
          const om = asObject(otq.raw_metadata);
          if (!Array.isArray(om.board_slide_plan)) continue;
          const cleaned = om.board_slide_plan
            .map((g: any) => (Array.isArray(g) ? g.filter((k: string) => !dropKeys.has(k)) : []))
            .filter((g: string[]) => g.length > 0);
          const nextOm = { ...om };
          if (cleaned.length > 0) nextOm.board_slide_plan = cleaned;
          else delete nextOm.board_slide_plan;
          await db.from("textbook_question").update({ raw_metadata: nextOm }).eq("tq_id", otq.tq_id);
        }
      }
      if (resolvedBatchForSync) {
        const { batch } = await loadBatch(db, resolvedBatchForSync);
        if (batch) {
          const stObj = { ...asObject(batch.stats) };
          const plans = { ...asObject(stObj.board_slide_plans) };
          const oldPk = String(oldPageNum);
          if (Array.isArray(plans[oldPk])) {
            const cleaned = plans[oldPk]
              .map((g: any) => (Array.isArray(g) ? g.filter((k: string) => !dropKeys.has(k)) : []))
              .filter((g: string[]) => g.length > 0);
            if (cleaned.length > 0) plans[oldPk] = cleaned;
            else delete plans[oldPk];
            stObj.board_slide_plans = plans;
            await db.from("ingest_batch").update({ stats: stObj }).eq("batch_id", resolvedBatchForSync);
          }
        }
      }
    }

    // 연결된 question_ingest_staging 대기실 행도 함께 동기화 (배치 미리보기/재검수 일관성 유지)
    let stQuery = db
      .from("question_ingest_staging")
      .select("staging_id, batch_id, placement_key, payload")
      .eq("matched_question_id", resolvedQid)
      .limit(20);
    if (resolvedBatchForSync) stQuery = stQuery.eq("batch_id", resolvedBatchForSync);
    const { data: linkedStRows } = await stQuery;
    for (const sr of linkedStRows || []) {
      const isTargetBatchRow = !resolvedBatchForSync || String(sr.batch_id) === resolvedBatchForSync;
      const shouldSyncPos = posChanged && (isTargetBatchRow || !otherBookUses);
      let nextStPk: string | undefined = undefined;
      if (shouldSyncPos && sr.batch_id) {
        const srPl = asObject(sr.payload);
        const srCorner = String(srPl.corner_name ?? oldCornerName ?? "").trim();
        const srSubSub = Number(srPl.sub_sub_num ?? oldSubSubNum) || 0;
        const candStPk = `${effPageNum}|${srCorner}|${String(effSortOrder).padStart(4, "0")}|${effQNum}|${effSubNum}|${srSubSub}`;
        const { data: stPkCol } = await db
          .from("question_ingest_staging")
          .select("staging_id")
          .eq("batch_id", sr.batch_id)
          .eq("placement_key", candStPk)
          .neq("staging_id", sr.staging_id)
          .limit(1);
        nextStPk = stPkCol && stPkCol.length > 0 ? `${candStPk}|s${sr.staging_id}` : candStPk;
      }

      const nextPl = applyPatchToStagingPayload(
        sr.payload,
        shouldSyncPos
          ? { page: effPageNum, qnum: effQNum, sub: effSubNum, sort: effSortOrder, pk: nextStPk }
          : undefined
      );
      const stUpd: Record<string, any> = {
        matched_question_id: effectiveQid,
        payload: nextPl,
      };
      if (nextStPk) stUpd.placement_key = nextStPk;
      if (shouldSyncPos && nextPl.source_fingerprint) {
        stUpd.source_fingerprint = nextPl.source_fingerprint;
      }
      await db.from("question_ingest_staging").update(stUpd).eq("staging_id", sr.staging_id);
    }

    return NextResponse.json({
      success: true,
      question_id: effectiveQid,
      previous_question_id: rawQid,
      created_revision: createdRevision,
      page_number: effPageNum,
      final_printed_page: String(effPageNum),
      question_number: effQNum,
      sub_num: effSubNum,
      sort_order: effSortOrder,
      shifted_sort_orders: shiftedSortOrders,
    });
  }

  // 3) 비문항(question_db_n 또는 초안 반영 전 ingest_batch.stats.non_problems) 인플레이스 즉시 수정 및 개별·일괄 On/Off(숨김)
  if (action === "update_non_problem") {
    const npId = String(body?.non_problem_id || "").trim();
    const npIds: string[] = Array.isArray(body?.non_problem_ids)
      ? body.non_problem_ids.map((x: any) => String(x || "").trim()).filter(Boolean)
      : npId
        ? [npId]
        : [];
    const batchId = String(body?.batch_id || "").trim() || null;
    if (npIds.length === 0) return jsonError(400, "비문항 ID가 필요합니다.");

    const npPatch: Record<string, any> = { updated_at: new Date().toISOString() };
    if (Object.prototype.hasOwnProperty.call(body, "block_type")) {
      const nextBt = String(body.block_type || "").trim().toUpperCase();
      if (ALLOWED_NP_BLOCK_TYPES.has(nextBt)) {
        npPatch.block_type = nextBt;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "corner_name")) {
      npPatch.corner_name = body.corner_name ? String(body.corner_name).trim() : null;
    }
    if (Object.prototype.hasOwnProperty.call(body, "title")) {
      npPatch.title = body.title ? String(body.title).trim() : null;
    }
    if (Object.prototype.hasOwnProperty.call(body, "content")) {
      npPatch.content = String(body.content ?? "").trim();
    }
    if (Object.prototype.hasOwnProperty.call(body, "card_image_url")) {
      const u = body.card_image_url ? String(body.card_image_url).trim() : null;
      npPatch.card_image_url = u;
      npPatch.image_url = u;
    }
    if (Object.prototype.hasOwnProperty.call(body, "image_box")) {
      const b = body.image_box && typeof body.image_box === "object" ? asObject(body.image_box) : null;
      npPatch.image_box = b;
      if (b) npPatch.block_bbox = b;
    }
    const hasHiddenFlag = Object.prototype.hasOwnProperty.call(body, "is_hidden");
    if (hasHiddenFlag) {
      npPatch.is_hidden = Boolean(body.is_hidden);
    }
    if (Object.prototype.hasOwnProperty.call(body, "page_number")) {
      const nextPg = Number(body.page_number);
      if (Number.isFinite(nextPg) && nextPg >= 1 && nextPg <= 9999) {
        npPatch.page_number = Math.floor(nextPg);
        npPatch.final_printed_page = String(Math.floor(nextPg));
        npPatch.related_question_number = null;
      }
    }
    if (Object.prototype.hasOwnProperty.call(body, "sort_order")) {
      const nextSort = Number(body.sort_order);
      if (Number.isFinite(nextSort)) {
        npPatch.sort_order = Math.round(nextSort);
        npPatch.related_question_number = null;
      }
    }

    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const uuidIds = npIds.filter((id) => uuidRe.test(id));
    const syncBatchMap = new Map<string, Set<string>>();

    if (uuidIds.length > 0) {
      const { data: npRows } = await db
        .from("question_db_n")
        .select("non_problem_id, placement_key, ingest_batch_id")
        .in("non_problem_id", uuidIds);
      const { error: npErr } = await db.from("question_db_n").update(npPatch).in("non_problem_id", uuidIds);
      if (npErr) return jsonError(500, `비문항 수정 실패: ${npErr.message}`);
      for (const r of npRows || []) {
        const bId = String(r.ingest_batch_id || batchId || "").trim();
        if (!bId) continue;
        if (!syncBatchMap.has(bId)) syncBatchMap.set(bId, new Set());
        if (r.non_problem_id) syncBatchMap.get(bId)!.add(String(r.non_problem_id));
        if (r.placement_key) syncBatchMap.get(bId)!.add(String(r.placement_key));
      }
    }

    if (batchId) {
      if (!syncBatchMap.has(batchId)) syncBatchMap.set(batchId, new Set());
      for (const id of npIds) syncBatchMap.get(batchId)!.add(id);
    }

    for (const [bId, targetKeys] of syncBatchMap.entries()) {
      const { batch } = await loadBatch(db, bId);
      if (!batch) continue;
      const stObj = { ...asObject(batch.stats) };
      const rawNps = Array.isArray(stObj.non_problems) ? [...stObj.non_problems] : [];
      let touched = false;
      const nextNps = rawNps.map((item: any, idx: number) => {
        const k1 = String(item?.non_problem_id || "");
        const k2 = String(item?.placement_key || "");
        const k3 = `np-${idx}`;
        if (!targetKeys.has(k1) && !targetKeys.has(k2) && !targetKeys.has(k3)) return item;
        touched = true;
        return {
          ...item,
          ...(npPatch.block_type !== undefined ? { block_type: npPatch.block_type } : {}),
          ...(npPatch.corner_name !== undefined ? { corner_name: npPatch.corner_name } : {}),
          ...(npPatch.title !== undefined ? { title: npPatch.title } : {}),
          ...(npPatch.content !== undefined ? { content: npPatch.content } : {}),
          ...(npPatch.card_image_url !== undefined
            ? { card_image_url: npPatch.card_image_url, image_url: npPatch.image_url }
            : {}),
          ...(npPatch.image_box !== undefined
            ? { image_box: npPatch.image_box, block_bbox: npPatch.block_bbox ?? item?.block_bbox }
            : {}),
          ...(npPatch.page_number !== undefined
            ? {
                page_number: npPatch.page_number,
                final_printed_page: npPatch.final_printed_page,
                related_question_number: null,
              }
            : {}),
          ...(npPatch.sort_order !== undefined
            ? { sort_order: npPatch.sort_order, related_question_number: null }
            : {}),
          ...(hasHiddenFlag
            ? { is_hidden: Boolean(npPatch.is_hidden), decision: npPatch.is_hidden ? "SKIP" : "INCLUDE" }
            : {}),
        };
      });
      if (touched) {
        stObj.non_problems = nextNps;
        await db.from("ingest_batch").update({ stats: stObj }).eq("batch_id", bId);
      }
    }

    if (uuidIds.length === 0 && !batchId) {
      return jsonError(404, "수정할 비문항을 찾을 수 없습니다.");
    }
    return NextResponse.json({ success: true, non_problem_ids: npIds });
  }

  // 4) 애매한 Q 문항 또는 불필요 문항 커트(교재 수록 제외 + 미사용 문항 숨김) 및 1클릭 복구
  if (action === "set_problem_excluded") {
    const excluded = body?.excluded !== false;
    const bookId = String(body?.book_id || "").trim() || null;
    let batchId = String(body?.batch_id || "").trim() || null;
    const rawItems: Array<Record<string, any>> = Array.isArray(body?.items)
      ? body.items
      : [
          {
            question_id: body?.question_id,
            staging_id: body?.staging_id,
            page_number: body?.page_number,
            question_number: body?.question_number,
            sub_num: body?.sub_num,
          },
        ];

    if (bookId) {
      const { data: tb } = await db
        .from("textbook")
        .select("book_id, title, edition_status")
        .eq("book_id", bookId)
        .maybeSingle();
      if (tb && tb.edition_status === "PUBLISHED") {
        return jsonError(409, `정식 출간된 교재('${tb.title}')의 문항은 직접 커트할 수 없습니다. 새 초안 판본에서 제외해 주세요.`);
      }
      if (!batchId) {
        const { data: lb } = await db
          .from("ingest_batch")
          .select("batch_id")
          .eq("target_book_id", bookId)
          .in("status", ["APPLIED", "REVIEW"])
          .order("created_at", { ascending: false })
          .limit(1);
        if (lb && lb[0]?.batch_id) batchId = String(lb[0].batch_id);
      }
    }

    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const now = new Date().toISOString();
    let affected = 0;

    for (const item of rawItems.slice(0, 200)) {
      const rawQid = String(item?.question_id || "").trim();
      const stagingIdNum = Number(item?.staging_id) || (rawQid.startsWith("staging-") ? Number(rawQid.slice(8)) : 0) || 0;
      const pageNum = Number(item?.page_number) || 0;
      const qNum = item?.question_number != null ? String(item.question_number).trim() : "";
      const subNum = Number(item?.sub_num ?? 0) || 0;

      let resolvedQid = uuidRe.test(rawQid) ? rawQid : "";
      let stgRow: any = null;

      if (stagingIdNum > 0) {
        const { data: sr } = await db
          .from("question_ingest_staging")
          .select("*")
          .eq("staging_id", stagingIdNum)
          .maybeSingle();
        if (sr) {
          stgRow = sr;
          if (!resolvedQid && sr.matched_question_id && uuidRe.test(String(sr.matched_question_id))) {
            resolvedQid = String(sr.matched_question_id).trim();
          }
          if (!batchId && sr.batch_id) batchId = String(sr.batch_id);
        }
      }

      if (excluded) {
        // (A) 초안 교재 수록(textbook_question)에서 제거 + 백업 확보
        let prevTq: any = null;
        if (bookId) {
          let tqFound: any = null;
          if (resolvedQid) {
            const { data: tqs } = await db
              .from("textbook_question")
              .select("*")
              .eq("book_id", bookId)
              .eq("question_id", resolvedQid)
              .limit(1);
            tqFound = tqs?.[0] || null;
          }
          if (!tqFound && pageNum > 0 && qNum) {
            const { data: tqs } = await db
              .from("textbook_question")
              .select("*")
              .eq("book_id", bookId)
              .eq("page_number", pageNum)
              .eq("question_number", qNum)
              .eq("sub_num", subNum)
              .limit(1);
            tqFound = tqs?.[0] || null;
            if (tqFound?.question_id && !resolvedQid) resolvedQid = String(tqFound.question_id).trim();
          }
          if (tqFound) {
            prevTq = { ...tqFound };
            delete prevTq.tq_id;
            await db.from("textbook_question").delete().eq("tq_id", tqFound.tq_id);
            affected++;
          }
        }

        // (B) 연결된 대기실(question_ingest_staging) 행을 SKIP 으로 전환하고 복구용 수록 백업 기록
        if (!stgRow && batchId && resolvedQid) {
          const { data: srs } = await db
            .from("question_ingest_staging")
            .select("*")
            .eq("batch_id", batchId)
            .eq("matched_question_id", resolvedQid)
            .limit(1);
          stgRow = srs?.[0] || null;
        }
        if (stgRow) {
          const af: Record<string, any> = {
            ...asObject(stgRow.audit_flags),
            cut_in_board: true,
            cut_by: staff.name,
            cut_at: now,
          };
          if (prevTq) af.cut_backup_tq = prevTq;
          await db
            .from("question_ingest_staging")
            .update({ decision: "SKIP", decided_by: staff.name, decided_at: now, audit_flags: af })
            .eq("staging_id", stgRow.staging_id);
          if (!prevTq) affected++;
        }

        // (C) 다른 교재에서 쓰이지 않는 잠금 전(content_locked=false) 문항이면 question_db.is_hidden = true 처리하여 문제은행/에디터 노이즈도 차단
        if (resolvedQid) {
          const [{ data: qRow }, { data: otherTqs }] = await Promise.all([
            db.from("question_db").select("question_id, content_locked").eq("question_id", resolvedQid).maybeSingle(),
            db.from("textbook_question").select("tq_id").eq("question_id", resolvedQid).limit(1),
          ]);
          if (qRow && !qRow.content_locked && (!otherTqs || otherTqs.length === 0)) {
            await db.from("question_db").update({ is_hidden: true }).eq("question_id", resolvedQid);
          }
        }
      } else {
        // 복구(excluded === false)
        if (!stgRow && batchId && resolvedQid) {
          const { data: srs } = await db
            .from("question_ingest_staging")
            .select("*")
            .eq("batch_id", batchId)
            .eq("matched_question_id", resolvedQid)
            .limit(1);
          stgRow = srs?.[0] || null;
        }
        if (resolvedQid) {
          await db.from("question_db").update({ is_hidden: false }).eq("question_id", resolvedQid);
        }
        if (stgRow) {
          const af = { ...asObject(stgRow.audit_flags) };
          const backupTq = af.cut_backup_tq && typeof af.cut_backup_tq === "object" ? { ...af.cut_backup_tq } : null;
          delete af.cut_in_board;
          const nextDec = resolvedQid || stgRow.matched_question_id ? "LINK_EXISTING" : "CREATE_NEW";
          await db
            .from("question_ingest_staging")
            .update({ decision: nextDec, decided_by: staff.name, decided_at: now, audit_flags: af })
            .eq("staging_id", stgRow.staging_id);

          const targetBk = bookId || backupTq?.book_id || null;
          const finalRestoreQid = resolvedQid || (stgRow.matched_question_id ? String(stgRow.matched_question_id).trim() : "");
          if (targetBk && finalRestoreQid) {
            const pl = asObject(stgRow.payload);
            const pk = String(backupTq?.placement_key || stgRow.placement_key || `${pageNum || parsePageInt(pl)}|복구|${finalRestoreQid.slice(0, 8)}`);
            const { data: existTq } = await db
              .from("textbook_question")
              .select("tq_id")
              .eq("book_id", targetBk)
              .eq("placement_key", pk)
              .limit(1);
            if (!existTq || existTq.length === 0) {
              const restoreTq = backupTq || {
                book_id: targetBk,
                page_number: pageNum || parsePageInt(pl),
                question_number: String(pl.question_number ?? (qNum || "Q")),
                sub_num: Number(pl.sub_num ?? subNum) || 0,
                sub_sub_num: Number(pl.sub_sub_num ?? 0) || 0,
                sort_order: Number(pl.sort_order ?? 0) || 900,
                question_category: "일반",
                problem_type: pl.problem_type || "SUBJECTIVE",
                question_id: finalRestoreQid,
                difficulty: pl.difficulty || "중",
                taxonomy_id: pl.taxonomy_id || null,
                taxonomy_name: pl.taxonomy_name || null,
                thk_taxonomy_id: pl.thk_taxonomy_id || null,
                thk_taxonomy_name: pl.thk_taxonomy_name || null,
                question: pl.question || null,
                raw_metadata: pl,
                corner_name: pl.corner_name || pl.sub_unit || null,
                placement_key: pk,
                ingest_batch_id: batchId,
              };
              await db.from("textbook_question").insert(restoreTq);
            }
          }
          affected++;
        }
      }
    }

    return NextResponse.json({ success: true, excluded, affected });
  }

  // 4-b) 단일 행(sub_num=0)에 병합된 2개 소문항(이미지 2장 또는 (1)/(2) 본문)을 sub_num=1, sub_num=2 두 개의 독립 소문항으로 즉시 분리
  if (action === "split_into_subproblems") {
    const rawQid = String(body?.question_id || "").trim();
    const stagingIdNum =
      Number(body?.staging_id) || (rawQid.startsWith("staging-") ? Number(rawQid.slice(8)) : 0) || 0;
    let bookId = String(body?.book_id || "").trim() || null;
    let batchId = String(body?.batch_id || "").trim() || null;
    const hintPageNum = Number(body?.page_number) || 0;
    const hintQNum = body?.question_number != null ? String(body.question_number).trim() : "";

    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let resolvedQid = uuidRe.test(rawQid) ? rawQid : "";
    let stgRow: any = null;
    let tqRow: any = null;

    if (bookId) {
      const { data: tb } = await db
        .from("textbook")
        .select("book_id, title, edition_status")
        .eq("book_id", bookId)
        .maybeSingle();
      if (tb && tb.edition_status === "PUBLISHED") {
        return jsonError(
          409,
          `정식 출간된 교재('${tb.title}')의 문항은 직접 소문항 분리할 수 없습니다. 새 초안 판본에서 분리해 주세요.`
        );
      }
      if (!batchId) {
        const { data: lb } = await db
          .from("ingest_batch")
          .select("batch_id")
          .eq("target_book_id", bookId)
          .in("status", ["APPLIED", "REVIEW"])
          .order("created_at", { ascending: false })
          .limit(1);
        if (lb && lb[0]?.batch_id) batchId = String(lb[0].batch_id);
      }
    }

    if (stagingIdNum > 0) {
      const { data: sr } = await db
        .from("question_ingest_staging")
        .select("*")
        .eq("staging_id", stagingIdNum)
        .maybeSingle();
      if (sr) {
        stgRow = sr;
        if (!resolvedQid && sr.matched_question_id && uuidRe.test(String(sr.matched_question_id))) {
          resolvedQid = String(sr.matched_question_id).trim();
        }
        if (!batchId && sr.batch_id) batchId = String(sr.batch_id);
      }
    }

    if (bookId) {
      if (resolvedQid) {
        const { data: tqs } = await db
          .from("textbook_question")
          .select("*")
          .eq("book_id", bookId)
          .eq("question_id", resolvedQid)
          .limit(1);
        tqRow = tqs?.[0] || null;
      }
      if (!tqRow && hintPageNum > 0 && hintQNum) {
        const { data: tqs } = await db
          .from("textbook_question")
          .select("*")
          .eq("book_id", bookId)
          .eq("page_number", hintPageNum)
          .eq("question_number", hintQNum)
          .eq("sub_num", 0)
          .limit(1);
        tqRow = tqs?.[0] || null;
        if (tqRow?.question_id && !resolvedQid && uuidRe.test(String(tqRow.question_id))) {
          resolvedQid = String(tqRow.question_id).trim();
        }
      }
      if (tqRow?.ingest_batch_id && !batchId) {
        batchId = String(tqRow.ingest_batch_id).trim();
      }
    }

    if (!stgRow && batchId && resolvedQid) {
      const { data: srs } = await db
        .from("question_ingest_staging")
        .select("*")
        .eq("batch_id", batchId)
        .eq("matched_question_id", resolvedQid)
        .limit(1);
      stgRow = srs?.[0] || null;
    }

    let qRow: any = null;
    if (resolvedQid) {
      const { data: qr } = await db.from("question_db").select("*").eq("question_id", resolvedQid).maybeSingle();
      qRow = qr || null;
    }

    if (!qRow && !stgRow) {
      return jsonError(404, "소문항으로 분리할 대상 문항을 찾을 수 없습니다.");
    }
    if (qRow && isConfidentialQuestionObj(qRow)) {
      return jsonError(403, "대외비 진단평가·입학테스트 문항은 수정할 수 없습니다.");
    }

    const rawMeta = asObject(tqRow?.raw_metadata || stgRow?.payload);
    const curSubNum = Number(tqRow?.sub_num ?? rawMeta.sub_num ?? qRow?.sub_num ?? 0) || 0;
    if (curSubNum !== 0) {
      return jsonError(400, "이미 소문항 번호(sub_num > 0)가 부여된 문항입니다.");
    }

    const parseBoxObj = (val: unknown): Record<string, any> | null => {
      if (!val) return null;
      if (typeof val === "string") {
        try {
          const p = JSON.parse(val);
          return p && typeof p === "object" ? p : null;
        } catch {
          return null;
        }
      }
      return typeof val === "object" ? (val as Record<string, any>) : null;
    };

    const img1 = String(rawMeta.image_url || qRow?.image_url || "").trim() || null;
    const img2 = String(rawMeta.image_2_url || qRow?.image_2_url || "").trim() || null;
    const box1 = parseBoxObj(rawMeta.image_box || qRow?.image_box);
    const box2 = parseBoxObj(rawMeta.image_2_box || qRow?.image_2_box);
    const img1Type = String(rawMeta.image_type || qRow?.image_type || "FIGURE").trim() || "FIGURE";
    const img2Type = String(rawMeta.image_2_type || qRow?.image_2_type || img1Type).trim() || "FIGURE";

    const baseQuestion = String(qRow?.question || rawMeta.question || "").trim();

    // 본문에 (1) ... (2) ... 가 함께 적혀 있는 경우 공통 발문 + (1)발문 / (2)발문으로 분리
    let qText1 = baseQuestion;
    let qText2 = baseQuestion;
    let hasInlineOneTwo = false;
    const mSub1 = /(?:^|\n|\s)(\(\s*1\s*\))/.exec(baseQuestion);
    if (mSub1 && !/\(\s*3\s*\)/.test(baseQuestion)) {
      const idx1 = mSub1.index + (mSub1[0].length - mSub1[1].length);
      const after1 = baseQuestion.slice(idx1 + mSub1[1].length);
      const mSub2 = /(?:^|\n|\s)(\(\s*2\s*\))/.exec(after1);
      if (mSub2) {
        const idx2 = idx1 + mSub1[1].length + mSub2.index + (mSub2[0].length - mSub2[1].length);
        const stemPart = baseQuestion.slice(0, idx1).trim();
        const sub1Part = baseQuestion.slice(idx1, idx2).trim();
        const sub2Part = baseQuestion.slice(idx2).trim();
        qText1 = stemPart ? `${stemPart}\n${sub1Part}` : sub1Part;
        qText2 = stemPart ? `${stemPart}\n${sub2Part}` : sub2Part;
        hasInlineOneTwo = true;
      }
    }

    const hasTwoImages = Boolean(img1 && img2);
    if (!hasTwoImages && !hasInlineOneTwo) {
      return jsonError(
        400,
        "분리할 2개의 이미지(image_url + image_2_url) 또는 본문 내 (1)/(2) 소문항 구분을 찾을 수 없습니다."
      );
    }

    const sub1Img = img1;
    const sub1Box = box1;
    const sub2Img = hasTwoImages ? img2 : img1;
    const sub2Box = hasTwoImages
      ? box2
      : box1
        ? { ...box1, is_shared_stem: true }
        : null;
    const sub1FinalBox = !hasTwoImages && box1 ? { ...box1, is_shared_stem: true } : sub1Box;

    const rewriteSourceFp = (fp: unknown, nextSub: number): string | null => {
      const s = typeof fp === "string" ? fp.trim() : "";
      if (!s) return null;
      const parts = s.split("#");
      if (parts.length >= 5) {
        parts[parts.length - 2] = String(nextSub);
        parts[parts.length - 1] = "0";
        return parts.join("#");
      }
      return `${s}#sub${nextSub}`;
    };

    const pageNum = Number(tqRow?.page_number || hintPageNum || parsePageInt(rawMeta) || parsePageInt(qRow || {})) || 1;
    const qNum = String(tqRow?.question_number || rawMeta.question_number || qRow?.question_number || hintQNum || "1").trim();
    const cornerName = String(tqRow?.corner_name || rawMeta.corner_name || rawMeta.sub_unit || "").trim();
    const baseSortOrder = Number(tqRow?.sort_order || rawMeta.sort_order || 10) || 10;
    const sub2SortOrder = bookId ? baseSortOrder + 10 : baseSortOrder + 5;
    const pk1 = `${pageNum}|${cornerName}|${String(baseSortOrder).padStart(4, "0")}|${qNum}|1|0`;
    const pk2 = `${pageNum}|${cornerName}|${String(sub2SortOrder).padStart(4, "0")}|${qNum}|2|0`;
    const now = new Date().toISOString();

    // 동일 페이지의 뒤쪽 문항(textbook_question) 및 비문항(question_db_n) sort_order 를 +10 밀어 (1),(2) 사이에 비문항이 끼지 않도록 보장
    if (bookId) {
      const [{ data: afterTqs }, { data: afterNps }] = await Promise.all([
        db
          .from("textbook_question")
          .select("tq_id, sort_order")
          .eq("book_id", bookId)
          .eq("page_number", pageNum)
          .gt("sort_order", baseSortOrder)
          .order("sort_order", { ascending: false }),
        db
          .from("question_db_n")
          .select("non_problem_id, sort_order")
          .eq("book_id", bookId)
          .eq("page_number", pageNum)
          .gt("sort_order", baseSortOrder)
          .order("sort_order", { ascending: false }),
      ]);
      for (const r of afterTqs || []) {
        await db
          .from("textbook_question")
          .update({ sort_order: (Number(r.sort_order) || baseSortOrder) + 10 })
          .eq("tq_id", r.tq_id);
      }
      for (const r of afterNps || []) {
        await db
          .from("question_db_n")
          .update({ sort_order: (Number(r.sort_order) || baseSortOrder) + 10 })
          .eq("non_problem_id", r.non_problem_id);
      }
    }

    let qid1 = "";
    let qid2 = "";

    // (A) question_db 반영 (이미 적재된 문항인 경우)
    if (qRow) {
      const bookTitleStr = String(qRow.book_name || qRow.source_book_name || rawMeta.book_name || "").trim();
      let otherBookUses = false;
      if (bookId) {
        const { data: otherTqs } = await db
          .from("textbook_question")
          .select("tq_id")
          .eq("question_id", qRow.question_id)
          .neq("book_id", bookId)
          .limit(1);
        otherBookUses = Boolean(otherTqs && otherTqs.length > 0);
      }

      const canMutateInPlace = !qRow.content_locked && !otherBookUses;
      if (canMutateInPlace) {
        qid1 = String(qRow.question_id);
        const upd1: Record<string, any> = {
          sub_num: 1,
          question: qText1,
          image_url: sub1Img,
          image_box: sub1FinalBox,
          image_type: sub1Img ? img1Type : null,
          image_2_url: null,
          image_2_box: null,
          image_2_type: null,
          has_visual: Boolean(sub1Img),
          source_fingerprint: rewriteSourceFp(qRow.source_fingerprint, 1),
          updated_at: now,
        };
        let { error: u1Err } = await db.from("question_db").update(upd1).eq("question_id", qid1);
        if (u1Err && isMissingV3ColumnError(u1Err)) {
          const retry = await db.from("question_db").update(stripV3QuestionColumns(upd1)).eq("question_id", qid1);
          u1Err = retry.error;
        }
        if (u1Err) return jsonError(500, `1번 소문항 분리 저장 실패: ${u1Err.message}`);
      } else {
        qid1 = randomUUID();
        const rec1 = buildQuestionDbInsertRow(
          {
            ...qRow,
            question_id: qid1,
            item_id: null,
            origin_question_id: qRow.question_id,
            sub_num: 1,
            question: qText1,
            image_url: sub1Img,
            image_box: sub1FinalBox,
            image_type: sub1Img ? img1Type : null,
            image_2_url: null,
            image_2_box: null,
            image_2_type: null,
            has_visual: Boolean(sub1Img),
            source_fingerprint: rewriteSourceFp(qRow.source_fingerprint, 1),
            visual_fingerprint: null,
          },
          bookTitleStr
        );
        delete rec1.content_hash;
        let { error: i1Err } = await db.from("question_db").insert(rec1);
        if (i1Err && isMissingV3ColumnError(i1Err)) {
          const retry = await db.from("question_db").insert(stripV3QuestionColumns(rec1));
          i1Err = retry.error;
        }
        if (i1Err) return jsonError(500, `1번 소문항 신규 생성 실패: ${i1Err.message}`);
      }

      qid2 = randomUUID();
      const rec2 = buildQuestionDbInsertRow(
        {
          ...qRow,
          question_id: qid2,
          item_id: null,
          // 2번 소문항은 1번 소문항의 개편 대체본(superseding revision)이 아니라 형제 소문항이므로 origin_question_id 를 비워 두어 1번이 구버전으로 숨겨지지 않게 함
          origin_question_id: null,
          sub_num: 2,
          question: qText2,
          image_url: sub2Img,
          image_box: sub2Box,
          image_type: sub2Img ? img2Type : null,
          image_2_url: null,
          image_2_box: null,
          image_2_type: null,
          has_visual: Boolean(sub2Img),
          source_fingerprint: rewriteSourceFp(qRow.source_fingerprint, 2),
          visual_fingerprint: null,
        },
        bookTitleStr
      );
      delete rec2.content_hash;
      let { error: i2Err } = await db.from("question_db").insert(rec2);
      if (i2Err && isMissingV3ColumnError(i2Err)) {
        const retry = await db.from("question_db").insert(stripV3QuestionColumns(rec2));
        i2Err = retry.error;
      }
      if (i2Err) return jsonError(500, `2번 소문항 생성 실패: ${i2Err.message}`);
      invalidateSupersededLineageCache();
    }

    const buildSplitPayload = (
      baseObj: Record<string, any>,
      nextSub: 1 | 2,
      nextQid: string,
      nextQText: string,
      nextImg: string | null,
      nextBox: Record<string, any> | null,
      nextImgType: string,
      nextSort: number,
      nextPk: string
    ) => {
      const copy: Record<string, any> = {
        ...baseObj,
        ...(nextQid ? { question_id: nextQid } : {}),
        sub_num: nextSub,
        sub_sub_num: 0,
        sort_order: nextSort,
        placement_key: nextPk,
        question: nextQText,
        image_url: nextImg,
        imageUrl: nextImg,
        image_box: nextBox,
        image_type: nextImg ? nextImgType : null,
        image_2_url: null,
        image2Url: null,
        image_2_box: null,
        image_2_type: null,
        image_2_deleted: true,
        has_visual: Boolean(nextImg),
        figure_crops: nextBox ? [{ ...nextBox, image_url: nextImg, file: nextImg }] : [],
        source_fingerprint: rewriteSourceFp(baseObj.source_fingerprint, nextSub),
      };
      if (nextSub === 2) {
        delete copy.board_slide_plan;
        delete copy.board_image_scales;
        delete copy.board_item_gaps;
      }
      return copy;
    };

    // (B) textbook_question 수록 테이블 반영
    if (tqRow && bookId && qid1 && qid2) {
      const meta1 = buildSplitPayload(
        asObject(tqRow.raw_metadata),
        1,
        qid1,
        qText1,
        sub1Img,
        sub1FinalBox,
        img1Type,
        baseSortOrder,
        pk1
      );
      const meta2 = buildSplitPayload(
        asObject(tqRow.raw_metadata),
        2,
        qid2,
        qText2,
        sub2Img,
        sub2Box,
        img2Type,
        sub2SortOrder,
        pk2
      );

      // 페이지 수동 구간 플랜 또는 최하단 여백 키가 저장되어 있었다면 기존 단일 키를 새 소문항 키로 자동 치환
      if (Array.isArray(meta1.board_slide_plan)) {
        const oldProbKey = `prob:${tqRow.question_id}`;
        meta1.board_slide_plan = meta1.board_slide_plan.map((grp: any) =>
          Array.isArray(grp)
            ? grp.flatMap((k: string) => (k === oldProbKey ? [`prob:${qid1}`, `prob:${qid2}`] : [k]))
            : grp
        );
      }
      if (meta1.board_item_gaps && typeof meta1.board_item_gaps === "object") {
        const gapsCopy = { ...asObject(meta1.board_item_gaps) };
        const oldTailKey = `tail:prob:${tqRow.question_id}`;
        if (gapsCopy[oldTailKey] !== undefined) {
          gapsCopy[`tail:prob:${qid2}`] = gapsCopy[oldTailKey];
          delete gapsCopy[oldTailKey];
          meta1.board_item_gaps = gapsCopy;
        }
      }

      const { error: tqUpdErr } = await db
        .from("textbook_question")
        .update({
          question_id: qid1,
          sub_num: 1,
          sort_order: baseSortOrder,
          placement_key: pk1,
          question: qText1,
          raw_metadata: meta1,
        })
        .eq("tq_id", tqRow.tq_id);
      if (tqUpdErr) return jsonError(500, `교재 수록 1번 소문항 갱신 실패: ${tqUpdErr.message}`);

      const newTqRow: Record<string, any> = { ...tqRow };
      delete newTqRow.tq_id;
      newTqRow.question_id = qid2;
      newTqRow.sub_num = 2;
      newTqRow.sub_sub_num = 0;
      newTqRow.sort_order = sub2SortOrder;
      newTqRow.placement_key = pk2;
      newTqRow.question = qText2;
      newTqRow.raw_metadata = meta2;

      const { error: tqInsErr } = await db.from("textbook_question").insert(newTqRow);
      if (tqInsErr) return jsonError(500, `교재 수록 2번 소문항 추가 실패: ${tqInsErr.message}`);
    }

    // (C) question_ingest_staging 대기실 행도 동일하게 2개 행으로 분리 동기화 (REVIEW 배치 단독 상태도 지원)
    let newStagingId2: number | null = null;
    if (stgRow) {
      const bId = String(stgRow.batch_id);
      // 같은 배치·같은 쪽의 뒤쪽 staging sort_order / placement_key 중 충돌 방지
      const pl1 = buildSplitPayload(
        asObject(stgRow.payload),
        1,
        qid1 || String(asObject(stgRow.payload).question_id || randomUUID()),
        qText1,
        sub1Img,
        sub1FinalBox,
        img1Type,
        baseSortOrder,
        pk1
      );
      const pl2 = buildSplitPayload(
        asObject(stgRow.payload),
        2,
        qid2 || randomUUID(),
        qText2,
        sub2Img,
        sub2Box,
        img2Type,
        sub2SortOrder,
        pk2
      );

      let stgPk1 = pk1;
      let stgPk2 = pk2;
      const { data: collideCheck } = await db
        .from("question_ingest_staging")
        .select("staging_id, placement_key")
        .eq("batch_id", bId)
        .in("placement_key", [stgPk1, stgPk2]);
      const occupiedPks = new Set(
        (collideCheck || [])
          .filter((r: any) => Number(r.staging_id) !== Number(stgRow.staging_id))
          .map((r: any) => String(r.placement_key))
      );
      if (occupiedPks.has(stgPk1)) stgPk1 = `${pk1}|s${stgRow.staging_id}`;
      if (occupiedPks.has(stgPk2)) stgPk2 = `${pk2}|s${stgRow.staging_id}`;
      pl1.placement_key = stgPk1;
      pl2.placement_key = stgPk2;

      const nextDec1 = qid1 ? "LINK_EXISTING" : stgRow.decision === "SKIP" ? "CREATE_NEW" : stgRow.decision;
      const nextDec2 = qid2 ? "LINK_EXISTING" : "CREATE_NEW";

      const { error: st1Err } = await db
        .from("question_ingest_staging")
        .update({
          placement_key: stgPk1,
          payload: pl1,
          source_fingerprint: pl1.source_fingerprint || null,
          matched_question_id: qid1 || null,
          match_status: qid1 ? "SAME_AS_EXISTING" : "NEW",
          decision: nextDec1,
          decided_by: staff.name,
          decided_at: now,
        })
        .eq("staging_id", stgRow.staging_id);
      if (st1Err) return jsonError(500, `대기실 1번 소문항 갱신 실패: ${st1Err.message}`);

      const { data: st2Inserted, error: st2Err } = await db
        .from("question_ingest_staging")
        .insert({
          batch_id: bId,
          placement_key: stgPk2,
          payload: pl2,
          text_fingerprint: stgRow.text_fingerprint || null,
          visual_fingerprint: null,
          source_fingerprint: pl2.source_fingerprint || null,
          match_status: qid2 ? "SAME_AS_EXISTING" : "NEW",
          matched_question_id: qid2 || null,
          audit_flags: { split_from_staging_id: stgRow.staging_id, split_by: staff.name, split_at: now },
          decision: nextDec2,
          decided_by: staff.name,
          decided_at: now,
        })
        .select("staging_id")
        .maybeSingle();
      if (st2Err) return jsonError(500, `대기실 2번 소문항 추가 실패: ${st2Err.message}`);
      newStagingId2 = st2Inserted?.staging_id ? Number(st2Inserted.staging_id) : null;

      // 배치 stats.board_slide_plans 에 저장된 수동 구간 플랜도 동기화
      const { batch } = await loadBatch(db, bId);
      if (batch) {
        const stObj = { ...asObject(batch.stats) };
        const plans = { ...asObject(stObj.board_slide_plans) };
        const pageKey = String(pageNum);
        if (Array.isArray(plans[pageKey])) {
          const oldKeys = new Set(
            [
              resolvedQid ? `prob:${resolvedQid}` : "",
              `prob:staging-${stgRow.staging_id}`,
            ].filter(Boolean)
          );
          const repKeys = qid1 && qid2
            ? [`prob:${qid1}`, `prob:${qid2}`]
            : [`prob:staging-${stgRow.staging_id}`, ...(newStagingId2 ? [`prob:staging-${newStagingId2}`] : [])];
          plans[pageKey] = plans[pageKey].map((grp: any) =>
            Array.isArray(grp) ? grp.flatMap((k: string) => (oldKeys.has(k) ? repKeys : [k])) : grp
          );
          stObj.board_slide_plans = plans;
          await db.from("ingest_batch").update({ stats: stObj }).eq("batch_id", bId);
        }
      }
    }

    return NextResponse.json({
      success: true,
      sub_1_question_id: qid1 || `staging-${stgRow?.staging_id}`,
      sub_2_question_id: qid2 || (newStagingId2 ? `staging-${newStagingId2}` : null),
    });
  }

  // 5) 페이지별 전자칠판 구간(슬라이드) 수동 분할·병합·초기화 구성 저장
  //    (question_db 본문/이미지를 건드리지 않고 수록·배치 JSONB 메타데이터에 저장하므로 출간 잠금 교재에서도 안전하게 동작)
  if (action === "save_page_slide_plan") {
    let bookId = body?.book_id ? String(body.book_id).trim() : "";
    const bookName = body?.book_name ? String(body.book_name).normalize("NFC").trim() : "";
    let batchId = body?.batch_id ? String(body.batch_id).trim() : "";
    const pageNumber = Number(body?.page_number) || 0;
    if (pageNumber <= 0) {
      return jsonError(400, "유효한 쪽 번호(page_number)가 필요합니다.");
    }

    const cleanGroups = sanitizeSlideGroupMatrix(body?.slide_groups);
    const pageKey = String(pageNumber);

    if (!bookId && bookName) {
      const { data: tbList } = await db
        .from("textbook")
        .select("book_id")
        .eq("title", bookName)
        .order("created_at", { ascending: false })
        .limit(1);
      if (tbList && tbList[0]?.book_id) {
        bookId = String(tbList[0].book_id).trim();
      }
    }

    if (batchId && !bookId) {
      const { batch } = await loadBatch(db, batchId);
      if (batch?.target_book_id) {
        bookId = String(batch.target_book_id).trim();
      }
    } else if (bookId && !batchId) {
      const { data: lb } = await db
        .from("ingest_batch")
        .select("batch_id")
        .eq("target_book_id", bookId)
        .in("status", ["APPLIED", "REVIEW"])
        .order("created_at", { ascending: false })
        .limit(1);
      if (lb && lb[0]?.batch_id) {
        batchId = String(lb[0].batch_id).trim();
      }
    }

    let persisted = false;

    // (A) 연결된 원고 배치(ingest_batch.stats.board_slide_plans) 동기화
    if (batchId) {
      const { batch } = await loadBatch(db, batchId);
      if (batch) {
        const st = { ...asObject(batch.stats) };
        const plans = { ...asObject(st.board_slide_plans) };
        if (cleanGroups) plans[pageKey] = cleanGroups;
        else delete plans[pageKey];
        st.board_slide_plans = plans;
        const { error: bErr } = await db
          .from("ingest_batch")
          .update({ stats: st })
          .eq("batch_id", batchId);
        if (!bErr) persisted = true;
      }
    }

    // (B) 교재 수록 테이블(textbook_question.raw_metadata / 비문항만 있는 쪽은 question_db_n.raw_source_tags) 저장
    if (bookId) {
      const { data: tqRows } = await db
        .from("textbook_question")
        .select("tq_id, raw_metadata")
        .eq("book_id", bookId)
        .eq("page_number", pageNumber)
        .order("sort_order", { ascending: true })
        .order("tq_id", { ascending: true });

      if (tqRows && tqRows.length > 0) {
        const first = tqRows[0];
        const firstMeta = { ...asObject(first.raw_metadata) };
        if (cleanGroups) firstMeta.board_slide_plan = cleanGroups;
        else delete firstMeta.board_slide_plan;
        const { error: tqErr } = await db
          .from("textbook_question")
          .update({ raw_metadata: firstMeta })
          .eq("tq_id", first.tq_id);
        if (!tqErr) persisted = true;

        for (const extra of tqRows.slice(1)) {
          const em = asObject(extra.raw_metadata);
          if (em.board_slide_plan !== undefined) {
            const nextEm = { ...em };
            delete nextEm.board_slide_plan;
            await db.from("textbook_question").update({ raw_metadata: nextEm }).eq("tq_id", extra.tq_id);
          }
        }
      }

      const { data: npRows } = await db
        .from("question_db_n")
        .select("non_problem_id, raw_source_tags")
        .eq("book_id", bookId)
        .eq("page_number", pageNumber)
        .order("sort_order", { ascending: true });

      if (npRows && npRows.length > 0) {
        if (!tqRows || tqRows.length === 0) {
          const firstNp = npRows[0];
          const tags = { ...asObject(firstNp.raw_source_tags) };
          if (cleanGroups) tags.board_slide_plan = cleanGroups;
          else delete tags.board_slide_plan;
          const { error: npErr } = await db
            .from("question_db_n")
            .update({ raw_source_tags: tags })
            .eq("non_problem_id", firstNp.non_problem_id);
          if (!npErr) persisted = true;
          for (const extraNp of npRows.slice(1)) {
            const et = asObject(extraNp.raw_source_tags);
            if (et.board_slide_plan !== undefined) {
              const nextEt = { ...et };
              delete nextEt.board_slide_plan;
              await db.from("question_db_n").update({ raw_source_tags: nextEt }).eq("non_problem_id", extraNp.non_problem_id);
            }
          }
        } else {
          for (const extraNp of npRows) {
            const et = asObject(extraNp.raw_source_tags);
            if (et.board_slide_plan !== undefined) {
              const nextEt = { ...et };
              delete nextEt.board_slide_plan;
              await db.from("question_db_n").update({ raw_source_tags: nextEt }).eq("non_problem_id", extraNp.non_problem_id);
            }
          }
        }
      }
    }

    // (C) textbook 행 없이 question_db.book_name 으로만 열리는 QDB_DIRECT 레거시 교재 폴백 (잠금 제외 컬럼 visual_spec 사용)
    if (!persisted && bookName) {
      const [{ data: directA }, { data: directB }] = await Promise.all([
        db.from("question_db").select("question_id, page_number, final_printed_page, detected_page_num, doc_page_seq, sort_order, visual_spec").eq("book_name", bookName).limit(1500),
        db.from("question_db").select("question_id, page_number, final_printed_page, detected_page_num, doc_page_seq, sort_order, visual_spec").eq("source_book_name", bookName).limit(1500),
      ]);
      const seen = new Set<string>();
      const pageQs: Array<Record<string, any>> = [];
      for (const q of [...(directA || []), ...(directB || [])]) {
        const qid = String(q?.question_id || "").trim();
        if (!qid || seen.has(qid)) continue;
        seen.add(qid);
        if (parsePageInt(q) === pageNumber) pageQs.push(q);
      }
      pageQs.sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
      if (pageQs.length > 0) {
        const firstQ = pageQs[0];
        const vs = { ...asObject(firstQ.visual_spec) };
        if (cleanGroups) vs.board_slide_plan = cleanGroups;
        else delete vs.board_slide_plan;
        const { error: vsErr } = await db
          .from("question_db")
          .update({ visual_spec: vs })
          .eq("question_id", firstQ.question_id);
        if (!vsErr) persisted = true;
        for (const extraQ of pageQs.slice(1)) {
          const evs = asObject(extraQ.visual_spec);
          if (evs.board_slide_plan !== undefined) {
            const nextEvs = { ...evs };
            delete nextEvs.board_slide_plan;
            await db.from("question_db").update({ visual_spec: nextEvs }).eq("question_id", extraQ.question_id);
          }
        }
      }
    }

    return NextResponse.json({
      success: true,
      persisted,
      page_number: pageNumber,
      slide_groups: cleanGroups,
    });
  }

  // 6) 개별 이미지 강제 배율(확대·축소·가로 100% 채움) 영구 저장
  //    (scale_value === -1 이면 칠판 카드 가로 100% 채움, 0.25~5.0 이면 강제 배율, null/0 이면 자동 크기 복원)
  if (action === "save_image_scale") {
    let bookId = body?.book_id ? String(body.book_id).trim() : "";
    const bookName = body?.book_name ? String(body.book_name).normalize("NFC").trim() : "";
    let batchId = body?.batch_id ? String(body.batch_id).trim() : "";
    const pageNumber = Number(body?.page_number) || 0;
    const imageKey = String(body?.image_key || "").trim();
    if (!imageKey) {
      return jsonError(400, "이미지 식별 키(image_key)가 필요합니다.");
    }

    const rawVal = body?.scale_value;
    let cleanScale: number | null = null;
    if (rawVal !== null && rawVal !== undefined && rawVal !== "") {
      const num = Number(rawVal);
      if (num === -1) cleanScale = -1;
      else if (Number.isFinite(num) && num >= 0.25 && num <= 5.0) {
        cleanScale = Math.round(num * 100) / 100;
      }
    }

    if (!bookId && bookName) {
      const { data: tbList } = await db
        .from("textbook")
        .select("book_id")
        .eq("title", bookName)
        .order("created_at", { ascending: false })
        .limit(1);
      if (tbList && tbList[0]?.book_id) bookId = String(tbList[0].book_id).trim();
    }
    if (batchId && !bookId) {
      const { batch } = await loadBatch(db, batchId);
      if (batch?.target_book_id) bookId = String(batch.target_book_id).trim();
    } else if (bookId && !batchId) {
      const { data: lb } = await db
        .from("ingest_batch")
        .select("batch_id")
        .eq("target_book_id", bookId)
        .in("status", ["APPLIED", "REVIEW"])
        .order("created_at", { ascending: false })
        .limit(1);
      if (lb && lb[0]?.batch_id) batchId = String(lb[0].batch_id).trim();
    }

    let persisted = false;

    if (batchId) {
      const { batch } = await loadBatch(db, batchId);
      if (batch) {
        const st = { ...asObject(batch.stats) };
        const scales = { ...sanitizeImageScalesMap(st.board_image_scales) };
        if (cleanScale !== null) scales[imageKey] = cleanScale;
        else delete scales[imageKey];
        st.board_image_scales = scales;
        const { error: bErr } = await db.from("ingest_batch").update({ stats: st }).eq("batch_id", batchId);
        if (!bErr) persisted = true;
      }
    }

    if (bookId && pageNumber > 0) {
      const { data: tqRows } = await db
        .from("textbook_question")
        .select("tq_id, raw_metadata")
        .eq("book_id", bookId)
        .eq("page_number", pageNumber)
        .order("sort_order", { ascending: true })
        .order("tq_id", { ascending: true });

      if (tqRows && tqRows.length > 0) {
        const first = tqRows[0];
        const fm = { ...asObject(first.raw_metadata) };
        const scales = { ...sanitizeImageScalesMap(fm.board_image_scales) };
        if (cleanScale !== null) scales[imageKey] = cleanScale;
        else delete scales[imageKey];
        if (Object.keys(scales).length > 0) fm.board_image_scales = scales;
        else delete fm.board_image_scales;
        const { error: tqErr } = await db.from("textbook_question").update({ raw_metadata: fm }).eq("tq_id", first.tq_id);
        if (!tqErr) persisted = true;
      } else {
        const { data: npRows } = await db
          .from("question_db_n")
          .select("non_problem_id, raw_source_tags")
          .eq("book_id", bookId)
          .eq("page_number", pageNumber)
          .order("sort_order", { ascending: true })
          .limit(1);
        if (npRows && npRows.length > 0) {
          const tags = { ...asObject(npRows[0].raw_source_tags) };
          const scales = { ...sanitizeImageScalesMap(tags.board_image_scales) };
          if (cleanScale !== null) scales[imageKey] = cleanScale;
          else delete scales[imageKey];
          if (Object.keys(scales).length > 0) tags.board_image_scales = scales;
          else delete tags.board_image_scales;
          const { error: npErr } = await db
            .from("question_db_n")
            .update({ raw_source_tags: tags })
            .eq("non_problem_id", npRows[0].non_problem_id);
          if (!npErr) persisted = true;
        }
      }
    }

    if (!persisted && bookName && pageNumber > 0) {
      const [{ data: directA }, { data: directB }] = await Promise.all([
        db.from("question_db").select("question_id, page_number, final_printed_page, detected_page_num, doc_page_seq, sort_order, visual_spec").eq("book_name", bookName).limit(1500),
        db.from("question_db").select("question_id, page_number, final_printed_page, detected_page_num, doc_page_seq, sort_order, visual_spec").eq("source_book_name", bookName).limit(1500),
      ]);
      const pageQs = [...(directA || []), ...(directB || [])]
        .filter((q) => q?.question_id && parsePageInt(q) === pageNumber)
        .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
      if (pageQs.length > 0) {
        const vs = { ...asObject(pageQs[0].visual_spec) };
        const scales = { ...sanitizeImageScalesMap(vs.board_image_scales) };
        if (cleanScale !== null) scales[imageKey] = cleanScale;
        else delete scales[imageKey];
        if (Object.keys(scales).length > 0) vs.board_image_scales = scales;
        else delete vs.board_image_scales;
        const { error: vsErr } = await db.from("question_db").update({ visual_spec: vs }).eq("question_id", pageQs[0].question_id);
        if (!vsErr) persisted = true;
      }
    }

    return NextResponse.json({
      success: true,
      persisted,
      image_key: imageKey,
      scale_value: cleanScale,
    });
  }

  // 7) 상하로 배치된 문제·소문항 간 판서 여백(간격 px 또는 -1 화면 균등 배분) 영구 저장
  if (action === "save_item_gaps") {
    let bookId = body?.book_id ? String(body.book_id).trim() : "";
    const bookName = body?.book_name ? String(body.book_name).normalize("NFC").trim() : "";
    let batchId = body?.batch_id ? String(body.batch_id).trim() : "";
    const pageNumber = Number(body?.page_number) || 0;

    const rawUpdates: Record<string, unknown> = {};
    if (body?.gap_updates && typeof body.gap_updates === "object") {
      Object.assign(rawUpdates, asObject(body.gap_updates));
    } else if (body?.gap_key) {
      rawUpdates[String(body.gap_key).trim()] = body.gap_value;
    }

    const parsedUpdates: Record<string, number | null> = {};
    for (const [k, rawVal] of Object.entries(rawUpdates)) {
      const key = String(k || "").trim();
      if (!key) continue;
      if (rawVal === null || rawVal === undefined || rawVal === "") {
        parsedUpdates[key] = null;
      } else {
        const num = Number(rawVal);
        if (num === -1) parsedUpdates[key] = -1;
        else if (Number.isFinite(num)) {
          const snapped = Math.max(-360, Math.min(640, Math.round(num / 20) * 20));
          parsedUpdates[key] = snapped === 0 ? null : snapped;
        }
      }
    }
    if (Object.keys(parsedUpdates).length === 0) {
      return jsonError(400, "저장할 간격 식별 키(gap_updates)가 필요합니다.");
    }

    const applyGapUpdates = (prevRaw: unknown): Record<string, number> => {
      const nextMap = { ...sanitizeItemGapsMap(prevRaw) };
      for (const [k, val] of Object.entries(parsedUpdates)) {
        if (val !== null) nextMap[k] = val;
        else delete nextMap[k];
      }
      return nextMap;
    };

    if (!bookId && bookName) {
      const { data: tbList } = await db
        .from("textbook")
        .select("book_id")
        .eq("title", bookName)
        .order("created_at", { ascending: false })
        .limit(1);
      if (tbList && tbList[0]?.book_id) bookId = String(tbList[0].book_id).trim();
    }
    if (batchId && !bookId) {
      const { batch } = await loadBatch(db, batchId);
      if (batch?.target_book_id) bookId = String(batch.target_book_id).trim();
    } else if (bookId && !batchId) {
      const { data: lb } = await db
        .from("ingest_batch")
        .select("batch_id")
        .eq("target_book_id", bookId)
        .in("status", ["APPLIED", "REVIEW"])
        .order("created_at", { ascending: false })
        .limit(1);
      if (lb && lb[0]?.batch_id) batchId = String(lb[0].batch_id).trim();
    }

    let persisted = false;

    if (batchId) {
      const { batch } = await loadBatch(db, batchId);
      if (batch) {
        const st = { ...asObject(batch.stats) };
        st.board_item_gaps = applyGapUpdates(st.board_item_gaps);
        const { error: bErr } = await db.from("ingest_batch").update({ stats: st }).eq("batch_id", batchId);
        if (!bErr) persisted = true;
      }
    }

    if (bookId && pageNumber > 0) {
      const { data: tqRows } = await db
        .from("textbook_question")
        .select("tq_id, raw_metadata")
        .eq("book_id", bookId)
        .eq("page_number", pageNumber)
        .order("sort_order", { ascending: true })
        .order("tq_id", { ascending: true });

      if (tqRows && tqRows.length > 0) {
        const first = tqRows[0];
        const fm = { ...asObject(first.raw_metadata) };
        const nextGaps = applyGapUpdates(fm.board_item_gaps);
        if (Object.keys(nextGaps).length > 0) fm.board_item_gaps = nextGaps;
        else delete fm.board_item_gaps;
        const { error: tqErr } = await db.from("textbook_question").update({ raw_metadata: fm }).eq("tq_id", first.tq_id);
        if (!tqErr) persisted = true;
      } else {
        const { data: npRows } = await db
          .from("question_db_n")
          .select("non_problem_id, raw_source_tags")
          .eq("book_id", bookId)
          .eq("page_number", pageNumber)
          .order("sort_order", { ascending: true })
          .limit(1);
        if (npRows && npRows.length > 0) {
          const tags = { ...asObject(npRows[0].raw_source_tags) };
          const nextGaps = applyGapUpdates(tags.board_item_gaps);
          if (Object.keys(nextGaps).length > 0) tags.board_item_gaps = nextGaps;
          else delete tags.board_item_gaps;
          const { error: npErr } = await db
            .from("question_db_n")
            .update({ raw_source_tags: tags })
            .eq("non_problem_id", npRows[0].non_problem_id);
          if (!npErr) persisted = true;
        }
      }
    }

    if (!persisted && bookName && pageNumber > 0) {
      const [{ data: directA }, { data: directB }] = await Promise.all([
        db.from("question_db").select("question_id, page_number, final_printed_page, detected_page_num, doc_page_seq, sort_order, visual_spec").eq("book_name", bookName).limit(1500),
        db.from("question_db").select("question_id, page_number, final_printed_page, detected_page_num, doc_page_seq, sort_order, visual_spec").eq("source_book_name", bookName).limit(1500),
      ]);
      const pageQs = [...(directA || []), ...(directB || [])]
        .filter((q) => q?.question_id && parsePageInt(q) === pageNumber)
        .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
      if (pageQs.length > 0) {
        const vs = { ...asObject(pageQs[0].visual_spec) };
        const nextGaps = applyGapUpdates(vs.board_item_gaps);
        if (Object.keys(nextGaps).length > 0) vs.board_item_gaps = nextGaps;
        else delete vs.board_item_gaps;
        const { error: vsErr } = await db.from("question_db").update({ visual_spec: vs }).eq("question_id", pageQs[0].question_id);
        if (!vsErr) persisted = true;
      }
    }

    return NextResponse.json({
      success: true,
      persisted,
      updates: parsedUpdates,
    });
  }

  // 문항에 잘못 붙어 들어간 개념 박스 이미지(image_url 또는 image_2_url)를 떼어내 독립 비문항(question_db_n: CONCEPT_NOTE)으로 분리
  if (action === "extract_image_to_concept_note") {
    const bookId = String(body?.book_id || "").trim() || null;
    const batchId = String(body?.batch_id || "").trim() || null;
    const qid = String(body?.question_id || "").trim();
    const slot = body?.slot === "img2" ? "img2" : "img1";
    const imageUrl = String(body?.image_url || "").trim();
    const imageBox = body?.image_box && typeof body.image_box === "object" ? asObject(body.image_box) : null;
    const pageNumber = Math.max(1, Number(body?.page_number) || 1);
    const baseSort = Number(body?.base_sort_order) || 20;
    const npSortOrder = Math.max(1, Number(body?.target_sort_order) || baseSort + 5);
    const title = String(body?.title || "핵심 개념 정리").trim() || "핵심 개념 정리";
    const content = String(body?.content || "").trim();

    if (!qid || !imageUrl) {
      return jsonError(400, "분리할 문항 ID와 이미지 URL이 필요합니다.");
    }
    if (!bookId && !batchId) {
      return jsonError(400, "교재 ID(book_id) 또는 배치 ID(batch_id)가 필요합니다.");
    }

    const fieldKey = slot === "img2" ? "image_2_url" : "image_url";
    const boxKey = slot === "img2" ? "image_2_box" : "image_box";
    const delFlagKey = slot === "img2" ? "image_2_deleted" : "image_deleted";

    if (!qid.startsWith("tmp-")) {
      await db
        .from("question_db")
        .update({ [fieldKey]: null, [boxKey]: null })
        .eq("question_id", qid);
    }

    let cornerName = String(body?.corner_name || "스스로 개념 탐구").trim();
    let majorUnit = String(body?.major_unit || "").trim() || null;
    let subUnit = String(body?.sub_unit || "").trim() || null;
    let canonicalKey: string | null = null;
    let bookTitle: string | null = null;
    let sourceName: string | null = null;
    let resolvedBatchId: string | null = batchId;

    if (bookId && !qid.startsWith("tmp-")) {
      const { data: tqRow } = await db
        .from("textbook_question")
        .select("tq_id, corner_name, ingest_batch_id, raw_metadata")
        .eq("book_id", bookId)
        .eq("question_id", qid)
        .maybeSingle();
      if (tqRow) {
        const rm = { ...asObject(tqRow.raw_metadata) };
        rm[fieldKey] = null;
        rm[boxKey] = null;
        rm[delFlagKey] = true;
        delete rm.board_slide_plan;
        if (tqRow.corner_name) cornerName = String(tqRow.corner_name);
        if (!majorUnit && rm.major_unit) majorUnit = String(rm.major_unit);
        if (!subUnit && rm.sub_unit) subUnit = String(rm.sub_unit);
        if (!resolvedBatchId && tqRow.ingest_batch_id) resolvedBatchId = String(tqRow.ingest_batch_id);
        await db.from("textbook_question").update({ raw_metadata: rm }).eq("tq_id", tqRow.tq_id);
      }

      const { data: bkRow } = await db
        .from("textbook")
        .select("title, canonical_key")
        .eq("book_id", bookId)
        .maybeSingle();
      if (bkRow) {
        bookTitle = bkRow.title ? String(bkRow.title) : null;
        canonicalKey = bkRow.canonical_key ? String(bkRow.canonical_key) : null;
      }
    }

    if (!qid.startsWith("tmp-")) {
      const { data: stRows } = await db
        .from("question_ingest_staging")
        .select("staging_id, batch_id, payload")
        .eq("matched_question_id", qid)
        .limit(5);
      for (const st of stRows || []) {
        if (!resolvedBatchId && st.batch_id) resolvedBatchId = String(st.batch_id);
        const pl = { ...asObject(st.payload) };
        pl[fieldKey] = null;
        pl[boxKey] = null;
        await db.from("question_ingest_staging").update({ payload: pl }).eq("staging_id", st.staging_id);
      }
    }

    const newNpId = randomUUID();
    const pkNp = `${pageNumber}|${cornerName || "본문"}|NP_EXT_${Date.now().toString(36)}|CONCEPT_NOTE`;
    const npRecord: Record<string, any> = {
      non_problem_id: newNpId,
      book_id: bookId,
      canonical_key: canonicalKey,
      placement_key: pkNp,
      page_number: pageNumber,
      final_printed_page: String(pageNumber),
      sort_order: npSortOrder,
      book_title: bookTitle,
      book_name: bookTitle,
      major_unit: majorUnit,
      sub_unit: subUnit,
      corner_name: cornerName || null,
      block_type: "CONCEPT_NOTE",
      title,
      content,
      content_idml_raw: content || null,
      related_question_number: null,
      card_image_url: imageUrl,
      image_url: imageUrl,
      image_box: imageBox,
      block_bbox: imageBox,
      figure_crops: [],
      source: sourceName,
      ingest_batch_id: resolvedBatchId,
      is_hidden: false,
    };

    if (bookId) {
      const { error: insErr } = await db.from("question_db_n").insert(npRecord);
      if (insErr) {
        return jsonError(500, `개념 노트 생성 실패: ${insErr.message}`);
      }
    }

    if (resolvedBatchId) {
      const { batch } = await loadBatch(db, resolvedBatchId);
      if (batch) {
        const stObj = { ...asObject(batch.stats) };
        if (stObj.board_slide_plans && typeof stObj.board_slide_plans === "object") {
          const plansCopy = { ...asObject(stObj.board_slide_plans) };
          delete plansCopy[String(pageNumber)];
          stObj.board_slide_plans = plansCopy;
        }
        const rawNps = Array.isArray(stObj.non_problems) ? [...stObj.non_problems] : [];
        rawNps.push({ ...npRecord, decision: "INCLUDE" });
        stObj.non_problems = rawNps;
        await db.from("ingest_batch").update({ stats: stObj }).eq("batch_id", resolvedBatchId);
      }
    }

    return NextResponse.json({
      success: true,
      slot,
      non_problem: normalizeNonProblemRecord(npRecord),
    });
  }

  return jsonError(400, `지원하지 않는 action 입니다: ${action}`);
}
