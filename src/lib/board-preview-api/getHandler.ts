import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { PDFDocument } from "pdf-lib";
import { isConfidentialExamText, isConfidentialQuestionObj } from "@/lib/confidentialExamGuard";
import { verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import { describeCanonicalKey } from "@/lib/manuscriptIngestShared";
import { separateForeignMatches } from "@/lib/manuscriptSeparateServer";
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

export async function handleBoardPreviewGet(req: NextRequest) {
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

    // 미리보기에서 고친 내용이 다른 교재 문항에 저장되지 않도록, 다른 교재와의 연결을 먼저 분리
    try {
      await separateForeignMatches(db, batch);
    } catch (e: any) {
      return jsonError(500, e?.message || "대기실 연결 정리 실패");
    }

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

  // 연결된 최신 원고 배치(ingest_batch)를 textbook_question 조회보다 반드시 먼저 확인:
  // 반영(PROCESSING) 막바지(예: 54/55번째 문항 적재 중)에 textbook_question 을 읽은 뒤 1~2초 후 ingest_batch 가 APPLIED 로 바뀌면
  // 마지막 문항(예: p.87 도전2)이 빠진 채 apply_in_progress=false 로 내려가 자동 갱신이 멈추는 레이스 컨디션을 원천 차단합니다.
  let linkedBatchId: string | null = null;
  let linkedBatchApplying = false;
  let preLinkedBatchStats: Record<string, any> = {};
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
      preLinkedBatchStats = asObject(linkedBatches[0].stats);
    }
  }

  // textbook_question 수록 정보 로드
  const placementsByQid = new Map<string, Record<string, any>>();
  const placedPlacementKeys = new Set<string>();
  const tqSlidePlansByPage: Record<string, string[][]> = {};
  const tqImageScales: Record<string, number> = {};
  const tqItemGaps: Record<string, number> = {};
  if (resolvedBookId) {
    const { data: tqRows } = await db
      .from("textbook_question")
      .select("question_id, placement_key, page_number, question_number, sub_num, sub_sub_num, sort_order, corner_name, raw_metadata")
      .eq("book_id", resolvedBookId)
      .order("page_number", { ascending: true })
      .order("sort_order", { ascending: true })
      .limit(2000);
    for (const row of tqRows || []) {
      if (row?.question_id) {
        placementsByQid.set(String(row.question_id).trim(), row);
      }
      if (row?.placement_key) {
        placedPlacementKeys.add(String(row.placement_key).trim());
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
  const isManagedDraft = targetBook?.edition_status === "DRAFT" && (placementsByQid.size > 0 || linkedBatchApplying);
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

  const normalizedProblemsList = latestBookQuestions
    .filter((q) => !q.parent_question_id || placementsByQid.has(String(q.question_id).trim()))
    .map((q, idx) => {
      const qid = String(q.question_id).trim();
      return normalizeProblemRecord(q, placementsByQid.get(qid) || null, idx);
    });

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
      nonProblems = npRows.map((np, idx) => normalizeNonProblemRecord(np, idx));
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

  // 연결된 원고 배치의 커트(SKIP) 문항 조회 + 반영 중(PROCESSING) 아직 적재되지 않은 뒷쪽 문항·비문항 즉시 폴백 보강
  const batchSlidePlansByPage: Record<string, string[][]> = {};
  let batchImageScales: Record<string, number> = {};
  let batchItemGaps: Record<string, number> = {};
  let cutProblems: Array<Record<string, any>> = [];
  if (linkedBatchId) {
    const lbStats = preLinkedBatchStats;
    const rawBp = asObject(lbStats.board_slide_plans);
    for (const [pgKey, rawMat] of Object.entries(rawBp)) {
      const cleanPlan = sanitizeSlideGroupMatrix(rawMat);
      if (cleanPlan) batchSlidePlansByPage[String(pgKey)] = cleanPlan;
    }
    batchImageScales = sanitizeImageScalesMap(lbStats.board_image_scales);
    batchItemGaps = sanitizeItemGapsMap(lbStats.board_item_gaps);

    if (linkedBatchApplying) {
      // 반영 진행 중에는 대기실(question_ingest_staging) 전체를 읽어 아직 textbook_question 에 들어오지 않은 뒷쪽 문항(예: 도전2)도 누락 없이 즉시 표시
      const { data: allStRows } = await db
        .from("question_ingest_staging")
        .select("staging_id, placement_key, matched_question_id, decision, payload")
        .eq("batch_id", linkedBatchId)
        .order("staging_id", { ascending: true });
      const skippedRows: any[] = [];
      const existingQidsInList = new Set(normalizedProblemsList.map((p) => String(p.question_id || "").trim()));
      for (let sIdx = 0; sIdx < (allStRows || []).length; sIdx++) {
        const sr: any = allStRows![sIdx];
        if (String(sr.decision || "").toUpperCase() === "SKIP") {
          skippedRows.push(sr);
          continue;
        }
        const pk = String(sr.placement_key || "").trim();
        const mId = String(sr.matched_question_id || "").trim();
        if ((pk && placedPlacementKeys.has(pk)) || (mId && existingQidsInList.has(mId))) {
          continue;
        }
        const pl = asObject(sr.payload);
        const fallbackProb = normalizeProblemRecord(
          {
            ...pl,
            pipeline_question_id: pl.question_id || null,
            question_id: mId || `staging-${sr.staging_id}`,
            staging_id: sr.staging_id,
          },
          null,
          normalizedProblemsList.length + sIdx
        );
        if (!isConfidentialQuestionObj(fallbackProb)) {
          normalizedProblemsList.push(fallbackProb);
          existingQidsInList.add(String(fallbackProb.question_id));
        }
      }
      if (skippedRows.length > 0) {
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
    } else {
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

    // 초안 반영(PROCESSING) 도중 아직 question_db_n 적재가 완료되지 않았으면 배치 stats.non_problems 를 폴백 병합
    if (Array.isArray(lbStats.non_problems) && lbStats.non_problems.length > 0) {
      const includedBatchNps = lbStats.non_problems.filter(
        (np: any) => np && String(np.content || "").trim() && String(np.decision || "INCLUDE").toUpperCase() !== "SKIP"
      );
      if (nonProblems.length === 0 || (linkedBatchApplying && nonProblems.length < includedBatchNps.length)) {
        const seenNpPks = new Set(nonProblems.map((n) => String(n.placement_key || "").trim()).filter(Boolean));
        const extraNps = lbStats.non_problems
          .filter((np: any) => {
            if (!np || !String(np.content || "").trim()) return false;
            const pk = String(np.placement_key || "").trim();
            return !pk || !seenNpPks.has(pk);
          })
          .map((np: any, idx: number) => normalizeNonProblemRecord(np, nonProblems.length + idx));
        nonProblems = [...nonProblems, ...extraNps].sort(
          (a: any, b: any) => a.page_number - b.page_number || a.sort_order - b.sort_order
        );
      }
    }
  }

  const problems = sortPreviewProblems(normalizedProblemsList);
  nonProblems = reconcileChallengeStrategyNonProblems(nonProblems, problems);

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
