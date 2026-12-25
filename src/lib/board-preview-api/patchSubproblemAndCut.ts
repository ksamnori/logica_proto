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
  resolveRevisionBookTitle,
  sanitizeSlideGroupMatrix,
  sanitizeImageScalesMap,
  sanitizeItemGapsMap,
  normalizeNonProblemRecord,
  ALLOWED_NP_BLOCK_TYPES,
  reconcileChallengeStrategyNonProblems,
  loadBatchPdfAndCoordsCached,
} from "./shared";

export async function handleSetProblemExcluded(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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

export async function handleSplitIntoSubproblems(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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
      const bookTitleStr = await resolveRevisionBookTitle(
        db,
        bookId,
        String(qRow.book_name || qRow.source_book_name || rawMeta.book_name || "").trim()
      );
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
