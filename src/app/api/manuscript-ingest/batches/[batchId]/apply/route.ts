// src/app/api/manuscript-ingest/batches/[batchId]/apply/route.ts
// 검수 완료된 배치를 초안(DRAFT) 교재에 반영합니다.
//  - LINK_EXISTING   : 이 초안이 이미 가진 문항을 갱신 (분류 데이터는 항상 최신 덮어쓰기, 내용/그림은 잠금 규칙 준수)
//  - CREATE_NEW      : 새 question_id(uuid) 로 문항 생성. 다른 교재에 같은 문제가 있으면 합치지 않고 SAME_AS 로 연결만 함
//  - CREATE_REVISION : 새 문항 생성 + REVISION_OF(개편본) 관계 연결 (기존 문항은 손대지 않음)
//  - SKIP            : 반영 안 함
// 수록 정보(textbook_question)는 (교재, placement_key) 기준으로 갱신/추가합니다.
// 여러 번 눌러도 문항이 중복 생성되지 않도록, 새로 만든 문항은 대기실 행에 즉시 기록합니다.

import { randomUUID } from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { verifyQuestionBankStaff } from "@/lib/questionBankStaffGuard";
import {
  buildQuestionDbInsertRow,
  clampVarchar,
  isLockedQuestionError,
  isMissingV3ColumnError,
  mapDifficulty,
  safeInteger,
  sanitizeCurriculumId,
  sanitizeTaxonomyLeafName,
  sanitizeThinkingId,
  stripV3QuestionColumns,
  upgradeLatexFracDeep,
  upgradeLatexFracNullable,
  upgradeLatexFracToDfrac,
} from "@/lib/questionDbRow";
import { INGEST_REVIEW_MENUS, asObject, jsonError, loadBatch } from "@/lib/manuscriptIngestServer";
import { inheritFromSameQuestion, linkSameQuestion, separateForeignMatches } from "@/lib/manuscriptSeparateServer";
import { invalidateSupersededLineageCache } from "@/lib/questionLatestVersionFilter";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

type Ctx = { params: Promise<{ batchId: string }> };

const CONTENT_FIELDS = [
  "question", "question_2", "options", "answer",
  "step_1_concept", "step_2_approach", "step_3_process", "step_4_conclusion",
  "explanation", "solution",
  "has_visual", "visual_type", "visual_desc", "visual_spec",
  "image_url", "image_box", "image_type", "image_2_url", "image_2_box", "image_2_type",
  "text_fingerprint", "visual_fingerprint", "source_fingerprint",
] as const;
const IMAGE_FIELDS = [
  "image_url", "image_box", "image_type", "image_2_url", "image_2_box", "image_2_type",
  "visual_fingerprint", "source_fingerprint",
] as const;
const CLASSIFICATION_FIELDS = [
  "taxonomy_id",
  "taxonomy_name",
  "sub_taxonomy_id",
  "sub_taxonomy_name",
  "thk_taxonomy_id",
  "thk_taxonomy_name",
  "cognitive_level",
  "target_grade_code",
  "difficulty",
] as const;

/** 원고에 말단 taxonomy_id(…-001 형태)가 들어왔는데 item_id 가 비어 있으면 item_id 도 함께 맞춘다 */
function resolveSyncedItemId(normalized: Record<string, any>, rawPayload: Record<string, any>): string | null {
  const explicitItem = sanitizeCurriculumId(rawPayload.item_id ?? normalized.item_id);
  if (explicitItem) return explicitItem;
  const tax = typeof normalized.taxonomy_id === "string" ? normalized.taxonomy_id.trim() : "";
  return tax && /-\d{3}$/.test(tax) ? tax : null;
}

function isItemIdFkOrColumnError(err: { code?: string; message?: string; details?: string } | null | undefined): boolean {
  if (!err) return false;
  const text = `${err.message || ""} ${err.details || ""}`;
  return text.includes("item_id") && (err.code === "23503" || err.code === "42703" || err.code === "PGRST204");
}

/** 값이 있는 칸만 고른다 — 원고에 아직 없는 정답·풀이·그림(null)으로 기존 값을 지우지 않기 위해 */
function pick(row: Record<string, any>, keys: readonly string[]) {
  const out: Record<string, any> = {};
  for (const k of keys) {
    const v = row[k];
    if (v === null || v === undefined) continue;
    if (typeof v === "string" && (!v.trim() || v.trim().toLowerCase() === "null")) continue;
    out[k] = v;
  }
  return out;
}

function pageFromPayload(p: Record<string, any>, placementKey: string): number {
  const fromPrinted = parseInt(String(p.final_printed_page ?? ""), 10);
  if (Number.isFinite(fromPrinted)) return fromPrinted;
  const fromDetected = safeInteger(p.detected_page_num);
  if (fromDetected !== null) return fromDetected;
  const fromKey = parseInt(String(placementKey.split("|")[0] || ""), 10);
  return Number.isFinite(fromKey) ? fromKey : 0;
}

async function updateQuestion(db: any, questionId: string, patch: Record<string, any>) {
  let working: Record<string, any> = { ...patch };
  let { error } = await db.from("question_db").update(working).eq("question_id", questionId);
  if (error && isMissingV3ColumnError(error)) {
    working = stripV3QuestionColumns(working);
    ({ error } = await db.from("question_db").update(working).eq("question_id", questionId));
  }
  if (error && "item_id" in working && isItemIdFkOrColumnError(error)) {
    if (error.code === "23503" && working.item_id !== null) {
      working = { ...working, item_id: null };
    } else {
      const { item_id: _drop, ...rest } = working;
      working = rest;
    }
    ({ error } = await db.from("question_db").update(working).eq("question_id", questionId));
  }
  return error;
}

async function insertQuestion(db: any, row: Record<string, any>) {
  let working: Record<string, any> = { ...row };
  let { error } = await db.from("question_db").insert(working);
  if (error && isMissingV3ColumnError(error)) {
    working = stripV3QuestionColumns(working);
    ({ error } = await db.from("question_db").insert(working));
  }
  if (error && working.item_id && isItemIdFkOrColumnError(error)) {
    if (error.code === "23503") {
      working = { ...working, item_id: null };
    } else {
      const { item_id: _drop, ...rest } = working;
      working = rest;
    }
    ({ error } = await db.from("question_db").insert(working));
  }
  return error;
}

export async function POST(req: NextRequest, ctx: Ctx) {
  const auth = await verifyQuestionBankStaff(req, INGEST_REVIEW_MENUS);
  if (!auth.ok) return jsonError(auth.status, auth.error);
  const { staff } = auth;
  const { db } = staff;
  const { batchId } = await ctx.params;

  let body: any = {};
  try {
    body = await req.json();
  } catch {
    /* 본문 없이 호출해도 됨 */
  }

  const { batch, error, status } = await loadBatch(db, batchId);
  if (!batch) return jsonError(status, error || "배치 없음");
  if (batch.status !== "REVIEW") return jsonError(409, `검수 단계(REVIEW) 배치만 반영할 수 있습니다. (현재: ${batch.status})`);

  const targetBookId = String(body?.target_book_id || batch.target_book_id || "").trim();
  if (!targetBookId) return jsonError(400, "반영할 초안 교재를 먼저 선택하세요.");

  const { data: book, error: bookErr } = await db
    .from("textbook")
    .select("book_id, title, edition_status, canonical_key")
    .eq("book_id", targetBookId)
    .maybeSingle();
  if (bookErr) return jsonError(500, `교재 조회 실패: ${bookErr.message}`);
  if (!book) return jsonError(404, "대상 교재를 찾을 수 없습니다.");
  if (book.edition_status !== "DRAFT") {
    return jsonError(409, "출간(PUBLISHED)·보관(ARCHIVED) 교재에는 직접 반영할 수 없습니다. 새 판본 초안을 만들어 반영하세요.");
  }
  if (book.canonical_key && book.canonical_key !== batch.canonical_key) {
    return jsonError(409, `교재 키가 다릅니다 (교재: ${book.canonical_key}, 원고: ${batch.canonical_key}).`);
  }

  // 다른 교재 문항에 연결된 행이 남아 있어도 여기서 반드시 분리한 뒤 반영
  try {
    await separateForeignMatches(db, batch, targetBookId);
  } catch (e: any) {
    return jsonError(500, e?.message || "대기실 연결 정리 실패");
  }

  const { data: items, error: itemErr } = await db
    .from("question_ingest_staging")
    .select("*")
    .eq("batch_id", batchId)
    .order("staging_id", { ascending: true });
  if (itemErr) return jsonError(500, `대기실 문항 조회 실패: ${itemErr.message}`);
  const rows = items || [];
  if (!rows.length) return jsonError(409, "반영할 문항이 없습니다.");
  const pending = rows.filter((r: any) => r.decision === "PENDING");
  if (pending.length) return jsonError(409, `아직 결정하지 않은 문항이 ${pending.length}건 있습니다.`, { pending_ids: pending.map((r: any) => r.staging_id) });

  // 동시 반영 방지: REVIEW → PROCESSING(반영 중) 으로 원자적 전환
  const stats0 = asObject(batch.stats);
  const stagedNps: Array<Record<string, any>> = Array.isArray(stats0.non_problems)
    ? stats0.non_problems.filter((x: any) => x && typeof x === "object" && String(x.content || "").trim())
    : [];
  const includedNps = stagedNps.filter((np) => String(np.decision || "INCLUDE").toUpperCase() !== "SKIP");

  if (includedNps.length > 0) {
    const { error: npProbeErr } = await db.from("question_db_n").select("non_problem_id").limit(1);
    if (npProbeErr) {
      const msg = String(npProbeErr.message || "");
      if (npProbeErr.code === "42P01" || /does not exist|schema cache|question_db_n/i.test(msg)) {
        return jsonError(
          409,
          "비문항 테이블(public.question_db_n)이 아직 DB에 생성되지 않았습니다. supabase/migrations/20261211190000_create_question_db_n.sql 을 Supabase SQL Editor에서 먼저 1회 실행해 주세요."
        );
      }
      return jsonError(500, `비문항 테이블(question_db_n) 확인 실패: ${msg}`);
    }
  }
  const { data: lockRows, error: lockErr } = await db
    .from("ingest_batch")
    .update({ status: "PROCESSING", target_book_id: targetBookId, stats: { ...stats0, phase: "APPLYING" } })
    .eq("batch_id", batchId)
    .eq("status", "REVIEW")
    .select("batch_id");
  if (lockErr) return jsonError(500, `반영 시작 실패: ${lockErr.message}`);
  if (!lockRows || lockRows.length === 0) return jsonError(409, "다른 사용자가 이미 반영 중입니다.");

  if (!book.canonical_key) {
    await db.from("textbook").update({ canonical_key: batch.canonical_key }).eq("book_id", targetBookId);
  }

  // 연결 대상 기존 문항 정보
  const referenceId = (r: any) => String(r.matched_question_id || asObject(r.audit_flags).compare_question_id || "");
  const linkIds = Array.from(new Set(rows.map(referenceId).filter(Boolean)));
  const existingMap = new Map<string, any>();
  if (linkIds.length) {
    for (let i = 0; i < linkIds.length; i += 200) {
      const chunk = linkIds.slice(i, i + 200);
      let res: any = await db
        .from("question_db")
        .select(
          "question_id, question, answer, content_locked, image_url, image_2_url, visual_fingerprint, item_id, taxonomy_id, taxonomy_name, sub_taxonomy_id, sub_taxonomy_name, thk_taxonomy_id, thk_taxonomy_name, cognitive_level, target_grade_code, difficulty"
        )
        .in("question_id", chunk);
      if (res.error) {
        res = await db
          .from("question_db")
          .select(
            "question_id, question, answer, image_url, image_2_url, taxonomy_id, taxonomy_name, sub_taxonomy_id, sub_taxonomy_name, thk_taxonomy_id, thk_taxonomy_name, difficulty"
          )
          .in("question_id", chunk);
      }
      for (const q of res.data || []) existingMap.set(String(q.question_id), q);
    }
  }

  // '같은 문제로 연결'할 비교 문항은 빈 정답·풀이·분류를 물려주기 위해 전체 칸을 읽는다
  const sameQuestionMap = new Map<string, any>();
  const sameIds = Array.from(
    new Set(
      rows
        .filter((r: any) => r.decision === "CREATE_NEW" && asObject(r.audit_flags).link_same_question === true)
        .map(referenceId)
        .filter(Boolean)
    )
  );
  for (let i = 0; i < sameIds.length; i += 80) {
    const { data } = await db.from("question_db").select("*").in("question_id", sameIds.slice(i, i + 80));
    for (const q of data || []) sameQuestionMap.set(String(q.question_id), q);
  }

  const bookTitle = String(book.title || "");
  const batchSlidePlans = asObject(stats0.board_slide_plans);
  const batchImageScales = asObject(stats0.board_image_scales);
  const batchItemGaps = asObject(stats0.board_item_gaps);
  const slidePlanInjectedPages = new Set<number>();
  let imageScalesInjected = false;
  let itemGapsInjected = false;
  const appliedKeys = new Set<string>();
  const appliedQids = new Set<string>();
  const replacedPrevQids = new Set<string>();
  const result = {
    linked: 0,
    created: 0,
    same_linked: 0,
    revisions: 0,
    skipped: 0,
    content_updated: 0,
    image_updated: 0,
    taxonomy_updated: 0,
    placements: 0,
    non_problems_upserted: 0,
    non_problems_skipped: stagedNps.length - includedNps.length,
  };
  const failed: Array<{ staging_id: number; placement_key: string; error: string }> = [];
  const warnings: string[] = [];
  const now = new Date().toISOString();

  for (const r of rows) {
    const placementKey = String(r.placement_key);
    const payload = upgradeLatexFracDeep(asObject(r.payload));
    const flags = asObject(r.audit_flags);
    const fail = (msg: string) => failed.push({ staging_id: r.staging_id, placement_key: placementKey, error: msg });

    if (r.decision === "SKIP") {
      result.skipped++;
      continue;
    }

    let finalQid = "";
    let finalAnswer: string | null = null;
    let finalQuestion: string | null = null;
    let sameQuestion: any = null;

    if (r.decision === "LINK_EXISTING") {
      const qid = String(r.matched_question_id || "");
      const ex = existingMap.get(qid);
      if (!ex) {
        fail("연결할 기존 문항이 DB에 없습니다.");
        continue;
      }
      finalQid = qid;
      finalAnswer = ex.answer ?? null;
      finalQuestion = ex.question ?? null;

      const normalized = buildQuestionDbInsertRow({ ...payload, question_id: qid }, bookTitle);
      const syncedItemId = resolveSyncedItemId(normalized, payload);
      const taxonomyPatch: Record<string, any> = pick(normalized, CLASSIFICATION_FIELDS);
      if (taxonomyPatch.taxonomy_id || sanitizeCurriculumId(payload.item_id)) {
        taxonomyPatch.item_id = syncedItemId;
      }
      const hasTaxonomyDiff = Object.keys(taxonomyPatch).some(
        (k) => String(ex?.[k] ?? "").trim() !== String(taxonomyPatch[k] ?? "").trim()
      );
      let taxonomyAppliedWithMainUpdate = false;

      const createdHere = flags.applied_new_question === true;
      const droppedInReview = Boolean(payload._dropped_images);
      const hasFreshCroppedImage =
        !droppedInReview && Boolean(normalized.image_url && String(normalized.image_url).trim());
      const changedList = Array.isArray(flags.changes) ? flags.changes.map((c: any) => String(c)) : [];
      const onlyImageChanged =
        flags.content_changed === true &&
        changedList.length > 0 &&
        changedList.every((c: string) => c === "그림");

      // 자동 비교가 다른 교재 문항 기준이었으면, 이 초안의 문항과 원고가 다른지 직접 확인
      const compact = (v: unknown) => upgradeLatexFracToDfrac(String(v ?? "")).replace(/\s+/g, "");
      const differsFromOwn =
        Boolean(flags.relinked_from) &&
        ((Boolean(compact(normalized.question)) && compact(normalized.question) !== compact(ex.question)) ||
          (Boolean(compact(normalized.answer)) && compact(normalized.answer) !== compact(ex.answer)));

      if (!createdHere && (differsFromOwn || (flags.content_changed === true && !onlyImageChanged))) {
        if (ex.content_locked === true) {
          fail("학생 기록·출간본에 연결된 잠긴 문항이라 내용을 바꿀 수 없습니다. '개편 문항으로 등록'을 선택하세요.");
          continue;
        }
        const contentPatch: Record<string, any> = {
          ...pick(normalized, CONTENT_FIELDS),
          ...taxonomyPatch,
          ...(hasFreshCroppedImage
            ? {
                has_visual: true,
                image_2_url: normalized.image_2_url || null,
                image_2_box: normalized.image_2_box || null,
                image_2_type: normalized.image_2_type || null,
              }
            : {}),
          updated_at: now,
        };
        const e = await updateQuestion(db, qid, contentPatch);
        if (e) {
          fail(isLockedQuestionError(e) ? "잠긴 문항이라 내용을 바꿀 수 없습니다. '개편 문항으로 등록'을 선택하세요." : `내용 갱신 실패: ${e.message}`);
          continue;
        }
        result.content_updated++;
        if (hasFreshCroppedImage) result.image_updated++;
        if (hasTaxonomyDiff) result.taxonomy_updated++;
        taxonomyAppliedWithMainUpdate = true;
        Object.assign(ex, taxonomyPatch);
        finalAnswer = normalized.answer || finalAnswer;
        finalQuestion = normalized.question || finalQuestion;
      } else if (!createdHere && hasFreshCroppedImage) {
        // 새로 크롭된 300dpi 이미지가 있으면 기존 레거시 저해상도 이미지를 무조건 새 크롭 이미지로 우선 덮어씀!
        const imgChangedOnDb =
          String(ex.image_url || "").trim() !== String(normalized.image_url || "").trim() ||
          String(ex.image_2_url || "").trim() !== String(normalized.image_2_url || "").trim();

        const imgPatch: Record<string, any> = {
          ...pick(normalized, IMAGE_FIELDS),
          ...taxonomyPatch,
          has_visual: true,
          image_2_url: normalized.image_2_url || null,
          image_2_box: normalized.image_2_box || null,
          image_2_type: normalized.image_2_type || null,
          ...(normalized.visual_desc ? { visual_desc: normalized.visual_desc } : {}),
          ...(!ex.content_locked && normalized.question && payload.question_with_visual_text
            ? {
                question: normalized.question,
                ...(normalized.text_fingerprint ? { text_fingerprint: normalized.text_fingerprint } : {}),
              }
            : {}),
          updated_at: now,
        };

        if (imgChangedOnDb || r.match_status === "IMAGE_UPGRADE") {
          let usedLockedImageRpc = false;
          let e = await updateQuestion(db, qid, imgPatch);
          if (e && isLockedQuestionError(e)) {
            usedLockedImageRpc = true;
            // 이미 이전 인제스트 visual_fingerprint 가 박혀 있는 잠긴 문항의 크롭 보정 재적재 시 정식 감사 RPC 호출
            const { error: rpcErr } = await db.rpc("overwrite_question_images_from_ingest", {
              p_question_id: qid,
              p_patch: imgPatch,
              p_changed_by: staff.name || "ingest_apply",
            });
            if (!rpcErr) {
              e = null;
            } else {
              console.warn(
                `[manuscript-ingest/apply] locked image RPC fallback (${qid}): ${rpcErr.message} (수록 메타데이터에는 새 크롭 이미지 저장됨)`
              );
              e = null;
            }
          }
          if (e) {
            fail(`그림 갱신 실패: ${e.message}`);
            continue;
          }
          result.image_updated++;
          if (!usedLockedImageRpc) {
            taxonomyAppliedWithMainUpdate = true;
            if (hasTaxonomyDiff) result.taxonomy_updated++;
            Object.assign(ex, taxonomyPatch);
          }
          if (!ex.content_locked && normalized.question && payload.question_with_visual_text) {
            finalQuestion = normalized.question;
          }
        }
      }

      // 본문/그림 변경이 없는 동일 문항이거나 잠긴 이미지 RPC 를 탄 경우에도 새 분류 데이터는 question_db 에 덮어씀
      if (!createdHere && !taxonomyAppliedWithMainUpdate && hasTaxonomyDiff) {
        const taxErr = await updateQuestion(db, qid, {
          ...taxonomyPatch,
          updated_at: now,
        });
        if (taxErr) {
          fail(`분류 갱신 실패: ${taxErr.message}`);
          continue;
        }
        result.taxonomy_updated++;
        Object.assign(ex, taxonomyPatch);
      }

      if (!createdHere) result.linked++;
    } else if (r.decision === "CREATE_NEW" || r.decision === "CREATE_REVISION") {
      const isRevision = r.decision === "CREATE_REVISION";
      const legacyId = referenceId(r);
      if (isRevision && !existingMap.has(legacyId)) {
        fail("개편 기준이 되는 기존 문항이 DB에 없습니다.");
        continue;
      }
      const newId = randomUUID();
      const row = buildQuestionDbInsertRow(
        { ...payload, question_id: newId, ...(isRevision ? { origin_question_id: legacyId } : {}) },
        bookTitle
      );
      if (!row.item_id) {
        row.item_id = resolveSyncedItemId(row, payload);
      }
      sameQuestion = !isRevision && flags.link_same_question === true ? sameQuestionMap.get(legacyId) || null : null;
      if (sameQuestion) inheritFromSameQuestion(row, sameQuestion);
      delete row.content_hash;
      const e = await insertQuestion(db, row);
      if (e) {
        fail(`문항 생성 실패: ${e.message}`);
        continue;
      }
      if (isRevision) {
        const { error: relErr } = await db.from("question_relation").upsert(
          {
            from_question_id: newId,
            to_question_id: legacyId,
            relation_type: "REVISION_OF",
            source: "HUMAN",
            note: `원고 검수 반영 (batch ${batchId.slice(0, 8)})`,
            created_by: staff.name,
          },
          { onConflict: "from_question_id,to_question_id,relation_type", ignoreDuplicates: true }
        );
        if (relErr) console.warn("[manuscript-ingest/apply] relation skipped:", relErr.message);
        result.revisions++;
      } else {
        result.created++;
        if (sameQuestion) {
          const linkErr = await linkSameQuestion(db, newId, legacyId, staff.name, `원고 검수 반영 (batch ${batchId.slice(0, 8)})`);
          if (linkErr) warnings.push(`${placementKey} 같은 문제 연결 실패: ${linkErr}`);
          else result.same_linked++;
        }
      }
      // 재실행 시 중복 생성 방지: 이 행은 이제 '방금 만든 문항에 연결'로 기록
      await db
        .from("question_ingest_staging")
        .update({
          matched_question_id: newId,
          decision: "LINK_EXISTING",
          audit_flags: { ...flags, applied_new_question: true, original_decision: r.decision, original_matched_question_id: legacyId || null },
        })
        .eq("staging_id", r.staging_id);
      finalQid = newId;
      finalAnswer = row.answer ?? null;
      finalQuestion = row.question ?? null;
    } else {
      fail(`처리할 수 없는 결정: ${r.decision}`);
      continue;
    }

    // 수록 정보 (교재 + placement_key 기준 갱신/추가)
    const placedPageNum = pageFromPayload(payload, placementKey);
    const pagePlanCandidate = batchSlidePlans[String(placedPageNum)];
    const rawMetaForPlacement: Record<string, any> = { ...payload };
    if (
      placedPageNum > 0 &&
      !slidePlanInjectedPages.has(placedPageNum) &&
      Array.isArray(pagePlanCandidate) &&
      pagePlanCandidate.length > 0
    ) {
      rawMetaForPlacement.board_slide_plan = pagePlanCandidate;
      slidePlanInjectedPages.add(placedPageNum);
    }
    if (!imageScalesInjected && Object.keys(batchImageScales).length > 0) {
      rawMetaForPlacement.board_image_scales = batchImageScales;
      imageScalesInjected = true;
    }
    if (!itemGapsInjected && Object.keys(batchItemGaps).length > 0) {
      rawMetaForPlacement.board_item_gaps = batchItemGaps;
      itemGapsInjected = true;
    }

    const linkedEx = r.decision === "LINK_EXISTING" ? existingMap.get(finalQid) : sameQuestion;
    const tqPayload: Record<string, any> = {
      book_id: targetBookId,
      page_number: placedPageNum,
      question_number: String(payload.question_number ?? "0"),
      sub_num: safeInteger(payload.sub_num, 0) ?? 0,
      sub_sub_num: safeInteger(payload.sub_sub_num, 0) ?? 0,
      sort_order: safeInteger(payload.sort_order, null) ?? 0,
      answer: upgradeLatexFracNullable(finalAnswer),
      question_category: "일반",
      problem_type: payload.problem_type || null,
      question_id: finalQid,
      difficulty: mapDifficulty(payload.difficulty) || linkedEx?.difficulty || null,
      taxonomy_id: sanitizeCurriculumId(payload.taxonomy_id) || linkedEx?.taxonomy_id || null,
      taxonomy_name: sanitizeTaxonomyLeafName(payload.taxonomy_name, 100) || linkedEx?.taxonomy_name || null,
      sub_taxonomy_id: sanitizeCurriculumId(payload.sub_taxonomy_id) || linkedEx?.sub_taxonomy_id || null,
      sub_taxonomy_name: sanitizeTaxonomyLeafName(payload.sub_taxonomy_name, 100) || linkedEx?.sub_taxonomy_name || null,
      thk_taxonomy_id: sanitizeThinkingId(payload.thk_taxonomy_id) || linkedEx?.thk_taxonomy_id || null,
      thk_taxonomy_name: clampVarchar(payload.thk_taxonomy_name, 100, null) || linkedEx?.thk_taxonomy_name || null,
      question: upgradeLatexFracNullable(finalQuestion),
      raw_metadata: rawMetaForPlacement,
      corner_name: payload.corner_name || payload.sub_unit || null,
      placement_key: placementKey,
      source_fingerprint: r.source_fingerprint || payload.source_fingerprint || null,
      ingest_batch_id: batchId,
    };
    const { data: tqExisting, error: tqSelErr } = await db
      .from("textbook_question")
      .select("tq_id, question_id")
      .eq("book_id", targetBookId)
      .eq("placement_key", placementKey)
      .limit(1);
    if (tqSelErr) {
      fail(`수록 정보 조회 실패: ${tqSelErr.message}`);
      continue;
    }
    const prevPlacedQid =
      tqExisting && tqExisting.length && tqExisting[0]?.question_id
        ? String(tqExisting[0].question_id).trim()
        : "";
    const tqErr = tqExisting && tqExisting.length
      ? (await db.from("textbook_question").update(tqPayload).eq("tq_id", tqExisting[0].tq_id)).error
      : (await db.from("textbook_question").insert(tqPayload)).error;
    if (tqErr) {
      fail(`수록 정보 저장 실패: ${tqErr.message}`);
      continue;
    }
    if (prevPlacedQid && prevPlacedQid !== finalQid) {
      replacedPrevQids.add(prevPlacedQid);
    }
    appliedKeys.add(placementKey);
    if (finalQid) appliedQids.add(finalQid);
    result.placements++;
  }

  // 비문항(개념 노트 / 핵심 개념 / 풀이 팁 / 학습 목표) → public.question_db_n 반영
  // - 도전 문제 해결전략 페이지(문항이 없고 '도전2 길잡이'가 있는 쪽)에서 상단 '도전1'이 '핵심 개념 정리(CONCEPT_NOTE)'로 오분류된 경우 자동 보정
  const appliedProblemPages = new Set<number>();
  for (const r of rows) {
    if (r.decision === "SKIP") continue;
    const pg = pageFromPayload(asObject(r.payload), String(r.placement_key || ""));
    if (pg && pg > 0) appliedProblemPages.add(pg);
  }
  const npPageBuckets = new Map<number, Array<Record<string, any>>>();
  for (let i = 0; i < includedNps.length; i++) {
    const np = includedNps[i];
    const pg = pageFromPayload(np, String(np.placement_key || "")) || 0;
    if (pg > 0) {
      if (!npPageBuckets.has(pg)) npPageBuckets.set(pg, []);
      npPageBuckets.get(pg)!.push(np);
    }
  }
  for (const [pg, list] of npPageBuckets.entries()) {
    if (appliedProblemPages.has(pg) || list.length < 2) continue;
    const tip2 = list.find(
      (x) =>
        String(x.block_type || "").toUpperCase() === "SOLVING_TIP" &&
        (/도전\s*2\s*(?:길잡이|힌트)/.test(String(x.title || "")) ||
          String(x.related_question_number || "").trim() === "도전2")
    );
    if (!tip2) continue;
    if (!tip2.corner_name || String(tip2.corner_name).trim() === "본문") {
      tip2.corner_name = "도전 문제 해결전략";
    }
    for (const item of list) {
      if (item === tip2) continue;
      const bt = String(item.block_type || "").toUpperCase();
      const ttl = String(item.title || "").trim();
      if (
        bt === "CONCEPT_NOTE" &&
        (!ttl || ttl === "핵심 개념 정리" || ttl === "개념 노트") &&
        !item.related_question_number
      ) {
        item.block_type = "SOLVING_TIP";
        item.title = "도전1 길잡이";
        item.related_question_number = "도전1";
        if (!item.corner_name || String(item.corner_name).trim() === "본문") {
          item.corner_name = "도전 문제 해결전략";
        }
      }
    }
  }

  const appliedNpKeys = new Set<string>();
  for (let npIdx = 0; npIdx < includedNps.length; npIdx++) {
    const np = includedNps[npIdx];
    const btype = String(np.block_type || "REFERENCE").toUpperCase();
    const corner = String(np.corner_name || np.sub_unit || "").trim();
    const prtStr = np.final_printed_page != null ? String(np.final_printed_page).trim() : "";
    const npPk =
      String(np.placement_key || "").trim() ||
      `${prtStr || safeInteger(np.detected_page_num, 0) || 0}|${corner}|NP${String((npIdx + 1) * 10).padStart(4, "0")}|${btype}`;
    const pageNum = pageFromPayload(np, npPk);

    const npPayload: Record<string, any> = {
      book_id: targetBookId,
      canonical_key: batch.canonical_key,
      placement_key: npPk,
      page_number: pageNum,
      detected_page_num: safeInteger(np.detected_page_num ?? np.doc_page_seq, null),
      final_printed_page: prtStr || (pageNum ? String(pageNum) : null),
      sort_order: safeInteger(np.sort_order, 0) ?? 0,
      book_title: bookTitle || np.book_title || null,
      book_name: bookTitle || np.book_name || np.book_title || null,
      major_unit: np.major_unit || null,
      sub_unit: np.sub_unit || null,
      corner_name: corner || null,
      block_type: btype,
      title: np.title || null,
      content: upgradeLatexFracToDfrac(String(np.content || "").trim()),
      content_idml_raw: upgradeLatexFracNullable(np.content_idml_raw),
      related_question_number: np.related_question_number != null ? String(np.related_question_number) : null,
      card_image_url: np.card_image_url || null,
      image_url: np.image_url || np.card_image_url || null,
      image_box: np.image_box || null,
      block_bbox: np.block_bbox || null,
      figure_crops: Array.isArray(np.figure_crops) ? np.figure_crops : [],
      source: batch.source_file_name || np.source || null,
      raw_source_tags: np.raw_source_tags || null,
      ingest_batch_id: batchId,
      updated_at: now,
    };

    const { data: npEx, error: npSelErr } = await db
      .from("question_db_n")
      .select("non_problem_id")
      .eq("book_id", targetBookId)
      .eq("placement_key", npPk)
      .limit(1);
    if (npSelErr) {
      failed.push({ staging_id: 0, placement_key: npPk, error: `비문항 조회 실패: ${npSelErr.message}` });
      continue;
    }
    const npWriteErr =
      npEx && npEx.length
        ? (await db.from("question_db_n").update(npPayload).eq("non_problem_id", npEx[0].non_problem_id)).error
        : (await db.from("question_db_n").insert({ non_problem_id: randomUUID(), ...npPayload })).error;
    if (npWriteErr) {
      failed.push({ staging_id: 0, placement_key: npPk, error: `비문항(question_db_n) 저장 실패: ${npWriteErr.message}` });
      continue;
    }
    appliedNpKeys.add(npPk);
    result.non_problems_upserted++;
  }

  // 이번 원고에서 사라진 옛 수록(이전 업로드 배치가 만든 것만) 정리 — 실패가 없을 때만
  let staleRemoved = 0;
  if (failed.length === 0) {
    const { data: tqAll } = await db
      .from("textbook_question")
      .select("tq_id, placement_key, question_id, ingest_batch_id")
      .eq("book_id", targetBookId)
      .not("ingest_batch_id", "is", null);
    const stale = (tqAll || []).filter((t: any) => t.placement_key && !appliedKeys.has(String(t.placement_key)));
    const candidateOrphanQids = new Set<string>();
    for (const prevId of replacedPrevQids) {
      if (prevId && !appliedQids.has(prevId)) candidateOrphanQids.add(prevId);
    }
    for (const t of stale) {
      const { error: delErr } = await db.from("textbook_question").delete().eq("tq_id", t.tq_id);
      if (delErr) warnings.push(`옛 수록 ${t.placement_key} 삭제 실패: ${delErr.message}`);
      else {
        staleRemoved++;
        const sqid = String(t.question_id || "").trim();
        if (sqid && !appliedQids.has(sqid)) candidateOrphanQids.add(sqid);
      }
    }

    // 초안(DRAFT) 교재인 경우 이전에 생성되었으나 현재 수록(appliedQids)에서 제외된 잠기지 않은 초안 전용 문항도 고아 후보에 추가
    if (String(book?.edition_status || "").toUpperCase() === "DRAFT" && bookTitle.trim()) {
      const { data: draftBookQs } = await db
        .from("question_db")
        .select("question_id, content_locked")
        .eq("book_name", bookTitle.trim())
        .eq("is_hidden", false)
        .limit(2000);
      for (const dq of draftBookQs || []) {
        const dqid = String(dq?.question_id || "").trim();
        if (dqid && dq?.content_locked !== true && !appliedQids.has(dqid)) {
          candidateOrphanQids.add(dqid);
        }
      }
    }

    // 초안(DRAFT) 재반영으로 쪽번호·분리가 바뀌어 수록에서 빠진 임시 초안 전용 문항(잠기지 않았고 다른 어떤 교재에도 수록되지 않은 문항)은 고아 중복이 남지 않도록 정리
    for (const orphanQid of candidateOrphanQids) {
      const { count: remainCnt, error: cntErr } = await db
        .from("textbook_question")
        .select("tq_id", { count: "exact", head: true })
        .eq("question_id", orphanQid);
      if (cntErr || (remainCnt ?? 1) > 0) continue;

      const { data: qRow } = await db
        .from("question_db")
        .select("question_id, book_name, content_locked")
        .eq("question_id", orphanQid)
        .maybeSingle();
      if (!qRow || qRow.content_locked === true || String(qRow.book_name || "").trim() !== bookTitle.trim()) {
        continue;
      }
      const { error: qDelErr } = await db.from("question_db").delete().eq("question_id", orphanQid);
      if (qDelErr) {
        await db.from("question_db").update({ is_hidden: true }).eq("question_id", orphanQid);
      }
    }

    if (stagedNps.length > 0) {
      const { data: npAll } = await db
        .from("question_db_n")
        .select("non_problem_id, placement_key")
        .eq("book_id", targetBookId)
        .eq("canonical_key", batch.canonical_key)
        .not("ingest_batch_id", "is", null);
      const staleNps = (npAll || []).filter((n: any) => n.placement_key && !appliedNpKeys.has(String(n.placement_key)));
      for (const sn of staleNps) {
        const { error: delNpErr } = await db.from("question_db_n").delete().eq("non_problem_id", sn.non_problem_id);
        if (delNpErr) warnings.push(`옛 비문항 ${sn.placement_key} 삭제 실패: ${delNpErr.message}`);
      }
    }
  }

  const finalStatus = failed.length === 0 ? "APPLIED" : "REVIEW";
  const lastApply = { at: now, by: staff.name, target_book_id: targetBookId, ...result, stale_removed: staleRemoved, failed: failed.length };
  const { phase: _phase, ...statsRest } = stats0;
  await db
    .from("ingest_batch")
    .update({
      status: finalStatus,
      applied_at: finalStatus === "APPLIED" ? now : null,
      stats: { ...statsRest, last_apply: lastApply },
    })
    .eq("batch_id", batchId);

  if (finalStatus === "APPLIED") {
    await db
      .from("ingest_batch")
      .update({ status: "SUPERSEDED" })
      .eq("canonical_key", batch.canonical_key)
      .eq("status", "REVIEW")
      .neq("batch_id", batchId)
      .lt("created_at", batch.created_at);
  }

  invalidateSupersededLineageCache();

  return NextResponse.json({
    success: failed.length === 0,
    status: finalStatus,
    target_book_title: bookTitle,
    result: { ...result, stale_removed: staleRemoved },
    failed,
    warnings,
  });
}
