// src/app/api/exam-step1-index/route.ts
// 시험지 출제 Step 1 전용 서버 공유 캐시 API
// - 브라우저 탭마다 question_db 전체(6만 건)를 3중 동시 풀스캔하던 병목을 제거하여
//   Postgres max_connections 고갈(53300: too many clients already)을 방지합니다.
// - 인증된 교직원(instructor)에게만 응답하며, 서버 인프로세스 캐시(5분 TTL + Single-Flight 잠금)를 통해
//   동시 접속자 수와 무관하게 최대 1개 DB 커넥션만 순차 사용하여 인덱스를 구축합니다.

import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import { authenticateQuestionActor } from "@/lib/questionMutationAuditServer";
import {
  fetchSupersededLineageInfo,
  isDraftEditionQuestionRow,
} from "@/lib/questionLatestVersionFilter";
import { buildDiagAndQuarterlyStep1Payload } from "@/lib/examStep1SharedLogic";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface ExamStep1ServerIndexSnapshot {
  builtAt: number;
  betaCountsByCode: Record<string, number>;
  betaTotalCount: number;
  diagTree: Record<string, any>;
  qIdsByItemId: Record<string, string[]>;
}

const STEP1_CACHE_TTL_MS = 5 * 60 * 1000;

function getStep1CacheHolder(): {
  cache: ExamStep1ServerIndexSnapshot | null;
  inflight: Promise<ExamStep1ServerIndexSnapshot> | null;
} {
  const g = globalThis as unknown as {
    __logicaExamStep1ServerIndex?: {
      cache: ExamStep1ServerIndexSnapshot | null;
      inflight: Promise<ExamStep1ServerIndexSnapshot> | null;
    };
  };
  if (!g.__logicaExamStep1ServerIndex) {
    g.__logicaExamStep1ServerIndex = { cache: null, inflight: null };
  }
  return g.__logicaExamStep1ServerIndex;
}

function isHiddenFlag(val: unknown): boolean {
  return val === true || val === "Y" || val === "true";
}

function extractValidVariantSlot(row: Record<string, any>): number | null {
  const direct = row.variant_slot;
  if (direct !== undefined && direct !== null && direct !== "") {
    const num = Number(direct);
    return Number.isFinite(num) && num >= 1 && num <= 6 ? num : null;
  }
  let tags = row.raw_source_tags;
  if (typeof tags === "string") {
    try {
      tags = JSON.parse(tags);
    } catch {
      tags = null;
    }
  }
  if (!tags || typeof tags !== "object" || Array.isArray(tags)) return null;
  const slot = Number((tags as any).variant_slot);
  return Number.isFinite(slot) && slot >= 1 && slot <= 6 ? slot : null;
}

async function fetchKeysetOrFilterSequential(
  db: SupabaseClient,
  orFilter: string
): Promise<Record<string, any>[]> {
  const out: Record<string, any>[] = [];
  let cursor: string | null = null;
  const step = 1000;

  while (true) {
    let q = db
      .from("question_db")
      .select(
        "question_id, pdf_source, source_book_name, book_name, created_at, is_hidden, derivation_type"
      )
      .or(orFilter)
      .order("question_id", { ascending: true })
      .limit(step);
    if (cursor !== null) q = q.gt("question_id", cursor);

    const { data, error } = await q;
    if (error || !data || data.length === 0) break;
    for (const r of data) {
      if (!isHiddenFlag(r.is_hidden)) out.push(r);
    }
    if (data.length < step) break;
    cursor = String(data[data.length - 1]?.question_id || "");
    if (!cursor) break;
  }

  return out;
}

async function fetchBetaTwinCountsSequential(db: SupabaseClient): Promise<{
  countsByCode: Record<string, number>;
  totalCount: number;
}> {
  const countsByCode: Record<string, number> = {};
  const seenQIds = new Set<string>();
  let cursor: string | null = null;
  const step = 1000;
  let useFallbackRawTags = false;

  while (true) {
    const selectCols = useFallbackRawTags
      ? "question_id, item_id, taxonomy_id, is_hidden, raw_source_tags"
      : "question_id, item_id, taxonomy_id, is_hidden, variant_slot:raw_source_tags->>variant_slot";

    let q = db
      .from("question_db")
      .select(selectCols)
      .eq("derivation_type", "DERIVED")
      .not("raw_source_tags->>variant_slot", "is", null)
      .order("question_id", { ascending: true })
      .limit(step);
    if (cursor !== null) q = q.gt("question_id", cursor);

    const { data, error } = await q;
    if (error) {
      if (!useFallbackRawTags) {
        useFallbackRawTags = true;
        continue;
      }
      break;
    }
    const rows = (data || []) as unknown as Record<string, any>[];
    if (rows.length === 0) break;

    for (const row of rows) {
      if (!row?.question_id || isHiddenFlag(row.is_hidden)) continue;
      if (extractValidVariantSlot(row) === null) continue;
      const qid = String(row.question_id).trim();
      if (!qid || seenQIds.has(qid)) continue;
      seenQIds.add(qid);

      const primaryCode = String(row.item_id || row.taxonomy_id || "")
        .trim()
        .toUpperCase();
      if (primaryCode && primaryCode !== "NULL" && primaryCode !== "UNDEFINED") {
        countsByCode[primaryCode] = (countsByCode[primaryCode] || 0) + 1;
      }
    }

    if (rows.length < step) break;
    cursor = String(rows[rows.length - 1]?.question_id || "");
    if (!cursor) break;
  }

  return { countsByCode, totalCount: seenQIds.size };
}

async function getOrBuildExamStep1ServerIndex(
  db: SupabaseClient,
  forceRefresh = false
): Promise<ExamStep1ServerIndexSnapshot> {
  const holder = getStep1CacheHolder();
  if (
    !forceRefresh &&
    holder.cache &&
    Date.now() - holder.cache.builtAt < STEP1_CACHE_TTL_MS
  ) {
    return holder.cache;
  }
  if (!forceRefresh && holder.inflight) {
    return holder.inflight;
  }

  holder.inflight = (async () => {
    try {
      // 동시 커넥션 폭주 방지를 위해 1개 커넥션만 순차 사용하여 인덱스 구성
      const lineageInfo = await fetchSupersededLineageInfo(db);
      const betaRes = await fetchBetaTwinCountsSequential(db);
      const diagRowsRaw = await fetchKeysetOrFilterSequential(
        db,
        "pdf_source.ilike.%입학테스트%,pdf_source.ilike.%진단평가%,source_book_name.ilike.%입학테스트%,source_book_name.ilike.%진단평가%,book_name.ilike.%입학테스트%,book_name.ilike.%진단평가%"
      );
      const quarterlyRowsRaw = await fetchKeysetOrFilterSequential(
        db,
        "book_name.ilike.%분기%평가%,source_book_name.ilike.%분기%평가%,pdf_source.ilike.%분기%평가%"
      );

      const diagRows = diagRowsRaw.filter(
        (q) => !isDraftEditionQuestionRow(q, lineageInfo)
      );
      const quarterlyRows = quarterlyRowsRaw.filter(
        (q) => !isDraftEditionQuestionRow(q, lineageInfo)
      );
      const { diagTree, qIdsByItemId } = buildDiagAndQuarterlyStep1Payload(
        diagRows,
        quarterlyRows
      );

      const built: ExamStep1ServerIndexSnapshot = {
        builtAt: Date.now(),
        betaCountsByCode: betaRes.countsByCode,
        betaTotalCount: betaRes.totalCount,
        diagTree,
        qIdsByItemId,
      };
      holder.cache = built;
      return built;
    } finally {
      holder.inflight = null;
    }
  })();

  return holder.inflight;
}

export async function GET(req: NextRequest) {
  const authRes = await authenticateQuestionActor(req);
  if (!authRes.ok) {
    return NextResponse.json(
      { success: false, error: authRes.error },
      { status: authRes.status }
    );
  }

  try {
    const { searchParams } = new URL(req.url);
    const forceRefresh = searchParams.get("refresh") === "1";
    const snap = await getOrBuildExamStep1ServerIndex(
      authRes.actor.db,
      forceRefresh
    );

    return NextResponse.json({
      success: true,
      builtAt: snap.builtAt,
      betaCountsByCode: snap.betaCountsByCode,
      betaTotalCount: snap.betaTotalCount,
      diagTree: snap.diagTree,
      qIdsByItemId: snap.qIdsByItemId,
    });
  } catch (err: any) {
    console.error("[/api/exam-step1-index GET] 오류:", err);
    return NextResponse.json(
      {
        success: false,
        error:
          err?.message ||
          "출제 엔진 Step 1 인덱스를 불러오는 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
