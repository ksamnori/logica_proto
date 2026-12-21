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

import {
  type BoardPreviewPatchContext,
  ALLOWED_MENUS,
  asJsonObject,
  parsePageInt,
  sortPreviewProblems,
  normalizeProblemRecord,
  sanitizeSlideGroupMatrix,
  sanitizeImageScalesMap,
  sanitizeItemGapsMap,
  normalizeNonProblemRecord,
  ALLOWED_NP_BLOCK_TYPES,
  reconcileChallengeStrategyNonProblems,
  loadBatchPdfAndCoordsCached,
} from "./shared";

export async function handleUpdateNonProblem(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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

export async function handleSavePageSlidePlan(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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

export async function handleSaveImageScale(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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

export async function handleSaveItemGaps(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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

export async function handleExtractImageToConceptNote(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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
