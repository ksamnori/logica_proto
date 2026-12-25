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

export async function handleUploadImage(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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

export async function handleUpdateProblem(ctx: BoardPreviewPatchContext) {
  const { req, staff, db, body } = ctx;
  void req; void staff;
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
          await resolveRevisionBookTitle(
            db,
            bookId || currentBookTq?.book_id,
            String(exRow.book_name || exRow.source_book_name || "")
          )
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
