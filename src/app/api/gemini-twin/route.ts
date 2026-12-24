// src/app/api/gemini-twin/route.ts
import { GoogleGenerativeAI, SchemaType } from "@google/generative-ai";
import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  deleteQuestionSafely,
  hideQuestionInMasterDb,
  inspectQuestionDeleteImpact,
} from "@/lib/questionSafeDeleteServer";
import {
  authenticateQuestionActor,
  buildQuestionSnapshotMeta,
  executeAuditedQuestionUpdate,
  insertDetailedAuditLog,
  type QuestionAuditChangeKind,
} from "@/lib/questionMutationAuditServer";
import {
  buildWorkbookIndexAndDuplicates,
  type WorkbookDuplicateSummary,
} from "@/lib/questionDuplicateAnalyzer";
import { isConfidentialExamText, isConfidentialQuestionObj } from "@/lib/confidentialExamGuard";
import { normalizeSourceQuestionId, upgradeLatexFracDeep } from "@/lib/questionDbRow";
import {
  fetchAllowedDerivedBankQuestionIds,
  isDerivedBankBookName,
  isDraftEditionBookName,
  resolveCanonicalBookBundle,
} from "@/lib/questionLatestVersionFilter";
import {
  buildLogicaFlatIllustrationPrompt,
  buildLogicaSvgStyleInstructions,
  composeHybridIllustrationSvg,
  normalizeLogicaSvgTypographyAndStyle,
  type LogicaImageStyleMode,
} from "@/lib/logicaPublisherImageStyle";

interface ServerWorkbookCachePayload {
  builtAt: number;
  deepScanned: boolean;
  workbooks: string[];
  questionDbBooks: string[];
  metaByBook: Record<string, WorkbookDuplicateSummary>;
}

interface ServerWorkbookCacheHolder {
  fastCache: ServerWorkbookCachePayload | null;
  deepCache: ServerWorkbookCachePayload | null;
  fastInflight: Promise<ServerWorkbookCachePayload> | null;
  deepInflight: Promise<ServerWorkbookCachePayload> | null;
}

export interface ServerFactoryStatsPayload {
  builtAt: number;
  totalQuestions: number;
  totalBooks: number;
  recentUploads: number;
  difficulty: { 최상: number; 상: number; 중: number; 하: number; 최하: number; 미지정: number };
  schoolLevel: { 초등: number; 중등: number; 고등: number; 분류필요: number };
}

interface ServerFactoryStatsHolder {
  cache: ServerFactoryStatsPayload | null;
  inflight: Promise<ServerFactoryStatsPayload> | null;
}

const WORKBOOK_SERVER_CACHE_TTL_MS = 2 * 60 * 60 * 1000; // 2시간 서버 캐시 (변경 시 자동 무효화)
const FACTORY_STATS_CACHE_TTL_MS = 30 * 60 * 1000; // 30분 서버 캐시

function getWorkbookServerCacheHolder(): ServerWorkbookCacheHolder {
  const g = globalThis as unknown as {
    __logicaTaxonomyWorkbookServerCacheV6?: ServerWorkbookCacheHolder;
  };
  if (!g.__logicaTaxonomyWorkbookServerCacheV6) {
    g.__logicaTaxonomyWorkbookServerCacheV6 = {
      fastCache: null,
      deepCache: null,
      fastInflight: null,
      deepInflight: null,
    };
  }
  return g.__logicaTaxonomyWorkbookServerCacheV6;
}

function getFactoryStatsCacheHolder(): ServerFactoryStatsHolder {
  const g = globalThis as unknown as {
    __logicaFactoryStatsCacheV3?: ServerFactoryStatsHolder;
  };
  if (!g.__logicaFactoryStatsCacheV3) {
    g.__logicaFactoryStatsCacheV3 = { cache: null, inflight: null };
  }
  return g.__logicaFactoryStatsCacheV3;
}

function invalidateWorkbookServerCache(): void {
  const holder = getWorkbookServerCacheHolder();
  holder.fastCache = null;
  holder.deepCache = null;
  const statsHolder = getFactoryStatsCacheHolder();
  statsHolder.cache = null;
}

const sleepMs = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const UUID_SHARD_BOUNDS: Array<[string | null, string | null]> = [
  [null, "20000000-0000-0000-0000-000000000000"],
  ["20000000-0000-0000-0000-000000000000", "40000000-0000-0000-0000-000000000000"],
  ["40000000-0000-0000-0000-000000000000", "60000000-0000-0000-0000-000000000000"],
  ["60000000-0000-0000-0000-000000000000", "80000000-0000-0000-0000-000000000000"],
  ["80000000-0000-0000-0000-000000000000", "a0000000-0000-0000-0000-000000000000"],
  ["a0000000-0000-0000-0000-000000000000", "c0000000-0000-0000-0000-000000000000"],
  ["c0000000-0000-0000-0000-000000000000", "e0000000-0000-0000-0000-000000000000"],
  ["e0000000-0000-0000-0000-000000000000", null],
];

// 🌟 OFFSET 및 COUNT(*) 없이 PK B-Tree 인덱스만 타는 8-샤드 병렬 Keyset 스캐너
async function fetchQuestionDbUuidShards(
  supabaseReader: SupabaseClient,
  selectCols: string
): Promise<any[]> {
  const step = 1000;
  const shardResults = await Promise.all(
    UUID_SHARD_BOUNDS.map(async ([lo, hi]) => {
      const rows: any[] = [];
      let cursor: string | null = null;

      while (true) {
        let pageData: any[] | null = null;
        let lastErr: any = null;

        for (let attempt = 1; attempt <= 3; attempt++) {
          let q = supabaseReader
            .from("question_db")
            .select(selectCols)
            .order("question_id", { ascending: true })
            .limit(step);

          if (cursor !== null) {
            q = q.gt("question_id", cursor);
          } else if (lo !== null) {
            q = q.gte("question_id", lo);
          }
          if (hi !== null) {
            q = q.lt("question_id", hi);
          }

          const { data, error } = await q;
          if (!error && data) {
            pageData = data;
            lastErr = null;
            break;
          }
          lastErr = error;
          await sleepMs(120 * attempt);
        }

        if (lastErr || !pageData) {
          throw new Error(`question_db 샤드 조회 실패: ${lastErr?.message || "unknown"}`);
        }
        if (pageData.length === 0) break;

        rows.push(...pageData);
        const tailId = pageData[pageData.length - 1]?.question_id;
        if (!tailId || pageData.length < step) break;
        cursor = String(tailId);
      }

      return rows;
    })
  );

  const merged: any[] = [];
  for (const shard of shardResults) {
    for (let i = 0; i < shard.length; i++) {
      merged.push(shard[i]);
    }
  }
  return merged;
}

async function fetchTextbooksSimple(supabaseReader: SupabaseClient): Promise<any[]> {
  const rows: any[] = [];
  let cursor: any = null;
  const step = 1000;
  while (true) {
    let q = supabaseReader
      .from("textbook")
      .select("book_id, title, edition_status")
      .order("book_id", { ascending: true })
      .limit(step);
    if (cursor !== null) q = q.gt("book_id", cursor);
    const { data, error } = await q;
    if (error || !data || data.length === 0) break;
    rows.push(...data);
    if (data.length < step) break;
    cursor = data[data.length - 1]?.book_id;
    if (cursor === undefined || cursor === null) break;
  }
  return rows;
}

// textbook.title 과 question_db.book_name 이 달라 count === 0 인 소수 교재에 대해서만 textbook_question 보완 조회
async function fetchMissingTextbookQuestionLinks(
  supabaseReader: SupabaseClient,
  tbRows: any[],
  qbRows: any[]
): Promise<Array<{ book_id: any; question_id: any }>> {
  if (!tbRows || tbRows.length === 0) return [];
  const qdbNames = new Set<string>();
  for (let i = 0; i < qbRows.length; i++) {
    const q = qbRows[i];
    if (!q) continue;
    if (q.book_name) qdbNames.add(String(q.book_name).normalize("NFC").trim());
    if (q.source_book_name) qdbNames.add(String(q.source_book_name).normalize("NFC").trim());
  }

  const unmatchedBookIds: string[] = [];
  for (const tb of tbRows) {
    const title = String(tb?.title || "").normalize("NFC").trim();
    const bid = String(tb?.book_id ?? "").trim();
    const isDraft = String(tb?.edition_status || "").toUpperCase() === "DRAFT";
    // 새 원고 파이프라인 개정 초안(DRAFT)은 문제 교정·출제 목록에 불러오지 않도록 배제
    if (!title || !bid || isDraft || isConfidentialExamText(title) || isDraftEditionBookName(title)) continue;
    if (!qdbNames.has(title)) {
      unmatchedBookIds.push(bid);
    }
  }

  if (unmatchedBookIds.length === 0) return [];

  const links: Array<{ book_id: any; question_id: any }> = [];
  for (let i = 0; i < unmatchedBookIds.length; i += 50) {
    const chunk = unmatchedBookIds.slice(i, i + 50);
    let cursor: any = null;
    while (true) {
      let q = supabaseReader
        .from("textbook_question")
        .select("tq_id, book_id, question_id")
        .in("book_id", chunk)
        .order("tq_id", { ascending: true })
        .limit(1000);
      if (cursor !== null) q = q.gt("tq_id", cursor);
      const { data, error } = await q;
      if (error || !data || data.length === 0) break;
      links.push(...data);
      if (data.length < 1000) break;
      cursor = data[data.length - 1]?.tq_id;
      if (cursor === undefined || cursor === null) break;
    }
  }
  return links;
}

async function getServerWorkbookIndex(
  supabaseReader: SupabaseClient,
  forceRefresh: boolean = false,
  deep: boolean = false
): Promise<ServerWorkbookCachePayload> {
  const holder = getWorkbookServerCacheHolder();
  const now = Date.now();

  if (!forceRefresh) {
    if (
      holder.deepCache &&
      now - holder.deepCache.builtAt < WORKBOOK_SERVER_CACHE_TTL_MS
    ) {
      return holder.deepCache;
    }
    if (
      !deep &&
      holder.fastCache &&
      now - holder.fastCache.builtAt < WORKBOOK_SERVER_CACHE_TTL_MS
    ) {
      return holder.fastCache;
    }
  }

  const filterPendingBatchDerivedRows = (
    rows: any[],
    allowedDerivedIds: Set<string> | null
  ): any[] => {
    if (!allowedDerivedIds) return rows;
    return rows.filter((q) => {
      if (!q) return false;
      const canonical = resolveCanonicalBookBundle(q);
      if (
        !isDerivedBankBookName(canonical) &&
        !isDerivedBankBookName(q.book_name) &&
        !isDerivedBankBookName(q.source_book_name)
      ) {
        return true;
      }
      const qid = String(q.question_id || "").trim().toLowerCase();
      return Boolean(qid && allowedDerivedIds.has(qid));
    });
  };

  if (deep) {
    if (!forceRefresh && holder.deepInflight) return holder.deepInflight;
    holder.deepInflight = (async () => {
      try {
        const [tbRows, rawQbRows, allowedDerivedIds] = await Promise.all([
          fetchTextbooksSimple(supabaseReader),
          fetchQuestionDbUuidShards(
            supabaseReader,
            "question_id, origin_question_id, source_book_name, book_name, pdf_source, final_printed_page, detected_page_num, question_number, sub_num, sub_sub_num, question, question_2, answer, image_url, taxonomy_id, derivation_type, parent_question_id, created_at, is_hidden"
          ),
          fetchAllowedDerivedBankQuestionIds(supabaseReader),
        ]);
        const qbRows = filterPendingBatchDerivedRows(rawQbRows, allowedDerivedIds);
        const tqRows = await fetchMissingTextbookQuestionLinks(supabaseReader, tbRows, qbRows);
        const built = buildWorkbookIndexAndDuplicates(qbRows, tbRows, tqRows, {
          skipDeepFingerprints: false,
        });
        const payload: ServerWorkbookCachePayload = {
          builtAt: Date.now(),
          deepScanned: true,
          workbooks: built.workbooks,
          questionDbBooks: built.questionDbBooks,
          metaByBook: built.metaByBook,
        };
        holder.deepCache = payload;
        holder.fastCache = payload;
        return payload;
      } finally {
        holder.deepInflight = null;
      }
    })();
    return holder.deepInflight;
  }

  if (!forceRefresh && holder.fastInflight) return holder.fastInflight;
  holder.fastInflight = (async () => {
    try {
      const [tbRows, rawQbRows, allowedDerivedIds] = await Promise.all([
        fetchTextbooksSimple(supabaseReader),
        fetchQuestionDbUuidShards(
          supabaseReader,
          "question_id, source_book_name, book_name, pdf_source, is_hidden"
        ),
        fetchAllowedDerivedBankQuestionIds(supabaseReader),
      ]);
      const qbRows = filterPendingBatchDerivedRows(rawQbRows, allowedDerivedIds);
      const tqRows = await fetchMissingTextbookQuestionLinks(supabaseReader, tbRows, qbRows);
      const built = buildWorkbookIndexAndDuplicates(qbRows, tbRows, tqRows, {
        skipDeepFingerprints: true,
      });
      const payload: ServerWorkbookCachePayload = {
        builtAt: Date.now(),
        deepScanned: false,
        workbooks: built.workbooks,
        questionDbBooks: built.questionDbBooks,
        metaByBook: built.metaByBook,
      };
      holder.fastCache = payload;
      return payload;
    } finally {
      holder.fastInflight = null;
    }
  })();
  return holder.fastInflight;
}

async function getServerFactoryStats(
  supabaseReader: SupabaseClient,
  forceRefresh: boolean = false
): Promise<ServerFactoryStatsPayload> {
  const holder = getFactoryStatsCacheHolder();
  if (
    !forceRefresh &&
    holder.cache &&
    Date.now() - holder.cache.builtAt < FACTORY_STATS_CACHE_TTL_MS
  ) {
    return holder.cache;
  }
  if (!forceRefresh && holder.inflight) return holder.inflight;

  holder.inflight = (async () => {
    try {
      const sevenDaysAgoIso = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
      const activeOr = "is_hidden.is.null,is_hidden.eq.false";

      const countActive = (
        customize?: (q: any) => any
      ): PromiseLike<number> => {
        let q: any = supabaseReader
          .from("question_db")
          .select("question_id", { count: "exact", head: true })
          .or(activeOr);
        if (customize) q = customize(q);
        return q.then(({ count }: any) => Number(count || 0));
      };

      const fetchConfidentialActiveRows = async (): Promise<any[]> => {
        const confRows: any[] = [];
        let cursor: string | null = null;
        while (true) {
          let q = supabaseReader
            .from("question_db")
            .select(
              "question_id, difficulty, taxonomy_id, created_at, is_hidden, source_book_name, book_name, pdf_source"
            )
            .or(
              "pdf_source.ilike.%입학테스트%,pdf_source.ilike.%진단평가%,source_book_name.ilike.%입학테스트%,source_book_name.ilike.%진단평가%,book_name.ilike.%입학테스트%,book_name.ilike.%진단평가%,pdf_source.ilike.%입학 테스트%,pdf_source.ilike.%진단 평가%,source_book_name.ilike.%입학 테스트%,source_book_name.ilike.%진단 평가%,book_name.ilike.%입학 테스트%,book_name.ilike.%진단 평가%"
            )
            .order("question_id", { ascending: true })
            .limit(1000);
          if (cursor) q = q.gt("question_id", cursor);
          const { data, error } = await q;
          if (error || !data || data.length === 0) break;
          confRows.push(...data);
          if (data.length < 1000) break;
          cursor = String(data[data.length - 1]?.question_id || "");
          if (!cursor) break;
        }
        return confRows;
      };

      const [
        tbRows,
        confRows,
        rawTotal,
        rawRecent,
        rawElem,
        rawMid,
        rawHigh,
        rawD1,
        rawD2,
        rawD3,
        rawD4,
        rawD5,
      ] = await Promise.all([
        fetchTextbooksSimple(supabaseReader),
        fetchConfidentialActiveRows(),
        countActive(),
        countActive((q) => q.gte("created_at", sevenDaysAgoIso)),
        countActive((q) => q.gte("taxonomy_id", "E").lt("taxonomy_id", "F")),
        countActive((q) => q.gte("taxonomy_id", "M").lt("taxonomy_id", "N")),
        countActive((q) => q.gte("taxonomy_id", "H").lt("taxonomy_id", "I")),
        countActive((q) => q.eq("difficulty", "최상")),
        countActive((q) => q.eq("difficulty", "상")),
        countActive((q) => q.eq("difficulty", "중")),
        countActive((q) => q.eq("difficulty", "하")),
        countActive((q) => q.eq("difficulty", "최하")),
      ]);

      const sevenDaysAgoMs = Date.now() - 7 * 24 * 60 * 60 * 1000;
      let confTotal = 0;
      let confRecent = 0;
      let confElem = 0;
      let confMid = 0;
      let confHigh = 0;
      const confDiff = { 최상: 0, 상: 0, 중: 0, 하: 0, 최하: 0 };

      for (const r of confRows) {
        if (!r || r.is_hidden === true || r.is_hidden === "Y" || r.is_hidden === "true") continue;
        if (!isConfidentialQuestionObj(r)) continue;
        confTotal++;
        if (r.created_at && new Date(r.created_at).getTime() >= sevenDaysAgoMs) confRecent++;
        const tax = String(r.taxonomy_id || "");
        if (tax >= "E" && tax < "F") confElem++;
        else if (tax >= "M" && tax < "N") confMid++;
        else if (tax >= "H" && tax < "I") confHigh++;
        const d = String(r.difficulty || "").trim();
        if (d === "최상" || d === "상" || d === "중" || d === "하" || d === "최하") {
          confDiff[d]++;
        }
      }

      const totalQuestions = Math.max(0, rawTotal - confTotal);
      const recentUploads = Math.max(0, rawRecent - confRecent);
      const elem = Math.max(0, rawElem - confElem);
      const mid = Math.max(0, rawMid - confMid);
      const high = Math.max(0, rawHigh - confHigh);
      const unmapped = Math.max(0, totalQuestions - elem - mid - high);

      const d최상 = Math.max(0, rawD1 - confDiff.최상);
      const d상 = Math.max(0, rawD2 - confDiff.상);
      const d중 = Math.max(0, rawD3 - confDiff.중);
      const d하 = Math.max(0, rawD4 - confDiff.하);
      const d최하 = Math.max(0, rawD5 - confDiff.최하);
      const d미지정 = Math.max(0, totalQuestions - d최상 - d상 - d중 - d하 - d최하);

      const totalBooks = (tbRows || []).filter(
        (t: any) =>
          t?.title &&
          String(t?.edition_status || "").toUpperCase() !== "DRAFT" &&
          !isConfidentialExamText(t.title) &&
          !isDraftEditionBookName(t.title)
      ).length;

      const payload: ServerFactoryStatsPayload = {
        builtAt: Date.now(),
        totalQuestions,
        totalBooks,
        recentUploads,
        difficulty: {
          최상: d최상,
          상: d상,
          중: d중,
          하: d하,
          최하: d최하,
          미지정: d미지정,
        },
        schoolLevel: {
          초등: elem,
          중등: mid,
          고등: high,
          분류필요: unmapped,
        },
      };
      holder.cache = payload;
      return payload;
    } finally {
      holder.inflight = null;
    }
  })();

  return holder.inflight;
}

async function fetchImageAsInlinePart(url?: string | null) {
  if (!url || typeof url !== "string" || url === "null" || url === "undefined") return null;
  try {
    let targetUrl = url.trim();
    if (!targetUrl.startsWith("http")) {
      const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://kfwlmbwornivkrvoeqdh.supabase.co";
      targetUrl = `${baseUrl}/storage/v1/object/public/question_images/${targetUrl.replace(/^\/+/, "")}`;
    }
    const res = await fetch(targetUrl);
    if (!res.ok) return null;
    const contentType = res.headers.get("content-type") || "image/png";
    const arrayBuffer = await res.arrayBuffer();
    const base64Data = Buffer.from(arrayBuffer).toString("base64");
    return {
      inlineData: {
        data: base64Data,
        mimeType: contentType.startsWith("image/") ? contentType : "image/png",
      },
    };
  } catch (e) {
    console.warn("원본 이미지 로드 실패 (텍스트만으로 진행):", e);
    return null;
  }
}

const GEMINI_REST_BASE = "https://generativelanguage.googleapis.com/v1beta";
const LOGICA_ILLUSTRATION_IMAGE_MODELS = [
  "gemini-3.1-flash-image",
  "gemini-2.5-flash-image",
  "gemini-nano-banana-3",
] as const;

async function generateLogicaFlatIllustrationDataUrl(params: {
  apiKey: string;
  illustrationPrompt: string;
  questionContext?: string;
  referenceImagePart?: { inlineData: { data: string; mimeType: string } } | null;
}): Promise<{ dataUrl: string; imageModelUsed: string } | null> {
  const { apiKey, illustrationPrompt, questionContext, referenceImagePart } = params;
  if (!illustrationPrompt || !illustrationPrompt.trim()) return null;

  const stylePrompt = buildLogicaFlatIllustrationPrompt({
    illustrationPrompt,
    questionContext,
  });

  const parts: any[] = [];
  if (referenceImagePart) {
    parts.push(referenceImagePart);
  }
  parts.push({ text: stylePrompt });

  for (const imgModel of LOGICA_ILLUSTRATION_IMAGE_MODELS) {
    try {
      const res = await fetch(
        `${GEMINI_REST_BASE}/models/${imgModel}:generateContent`,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": apiKey,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: {
              responseModalities: ["TEXT", "IMAGE"],
            },
          }),
        }
      );
      if (!res.ok) {
        continue;
      }
      const rawJson = await res.json().catch(() => null);
      const candParts: any[] = rawJson?.candidates?.[0]?.content?.parts || [];
      const imgPart = candParts.find(
        (p) =>
          p?.inlineData?.data &&
          typeof p?.inlineData?.mimeType === "string" &&
          p.inlineData.mimeType.startsWith("image/")
      );
      if (imgPart?.inlineData?.data) {
        return {
          dataUrl: `data:${imgPart.inlineData.mimeType};base64,${imgPart.inlineData.data}`,
          imageModelUsed: imgModel,
        };
      }
    } catch (err) {
      console.warn(`[LogicaHybridIllust] ${imgModel} 호출 경고:`, err);
    }
  }
  return null;
}

export async function POST(req: NextRequest) {
  try {
    // 🔒 1. 보안 자물쇠: 토큰 및 쌍둥이/유사 생성 권한 검증
    const authRes = await authenticateQuestionActor(req);
    if (!authRes.ok) {
      return NextResponse.json(
        { success: false, error: authRes.error },
        { status: authRes.status }
      );
    }

    // ----------------------------------------------------
    // 2. 본문 로직 (멀티모달 원본 이미지 분석 + 로지카 본교재 표준 SVG + 하이브리드 플랫 삽화 생성)
    // ----------------------------------------------------
    const body = await req.json();
    const reqSourceScreen = String(body?.sourceScreen || "/taxonomy-editor");
    const canGenerate =
      reqSourceScreen === "/exam/step2"
        ? authRes.perms.twinExam
        : authRes.perms.twinFactory || authRes.perms.twinExam;
    if (!canGenerate) {
      return NextResponse.json(
        {
          success: false,
          error:
            reqSourceScreen === "/exam/step2"
              ? "⛔ 시험지 쌍둥이/유사 생성 권한(action_generate_twins_exam)이 없습니다."
              : "⛔ 팩토리 쌍둥이/유사 문제 생성 권한(action_generate_twins)이 없습니다.",
        },
        { status: 403 }
      );
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return NextResponse.json({
        success: false,
        error: "서버에 API 키가 설정되지 않았습니다.",
      });
    }

    // 🌟 개별 문항 카드에서 [출판사 화풍 AI 삽화 생성/재생성] 버튼 클릭 시 단독 삽화 재합성 처리
    if (body?.action === "regenerate_illustration") {
      const refPart = await fetchImageAsInlinePart(
        body?.referenceImageUrl || body?.imageUrl || ""
      );
      let effectiveIllustPrompt = String(body?.illustrationPrompt || "").trim();
      const baseOverlaySvg = String(
        body?.baseOverlaySvg || body?.svgCode || ""
      ).trim();
      const illustLayout = String(body?.illustrationLayout || "center").trim();
      const twinQuestionText = String(body?.twinQuestion || "").trim();

      // 프롬프트가 비어 있으면 문제 텍스트로부터 글자 없는 플랫 삽화 장면 설명을 짧게 추출
      if (!effectiveIllustPrompt) {
        const genAIForPrompt = new GoogleGenerativeAI(apiKey);
        const fastModel = genAIForPrompt.getGenerativeModel({
          model: "gemini-3.8-flash",
        });
        const sceneRes = await fastModel.generateContent([
          ...(refPart ? [refPart] : []),
          {
            text: `다음 초·중등 수학 문제에 어울리는 글자·숫자·말풍선 없는 순수 캐릭터 또는 사물 일러스트 장면을 영문 2문장 이내로 묘사하십시오.
문제: ${twinQuestionText}
참고 시각 설명: ${String(body?.visualDesc || "")}`,
          },
        ]);
        effectiveIllustPrompt = sceneRes.response.text().trim();
      }

      const generatedImg = await generateLogicaFlatIllustrationDataUrl({
        apiKey,
        illustrationPrompt: effectiveIllustPrompt,
        questionContext: twinQuestionText,
        referenceImagePart: refPart,
      });

      if (!generatedImg) {
        return NextResponse.json(
          {
            success: false,
            error:
              "출판사 화풍 AI 삽화 생성에 실패했습니다. 잠시 후 다시 시도해 주세요.",
          },
          { status: 502 }
        );
      }

      const compositedSvg = composeHybridIllustrationSvg({
        baseSvgCode: baseOverlaySvg,
        illustrationDataUrl: generatedImg.dataUrl,
        illustrationLayout: illustLayout,
      });

      return NextResponse.json({
        success: true,
        svg_code: compositedSvg,
        illustration_prompt: effectiveIllustPrompt,
        illustration_layout: illustLayout,
        imageModelUsed: generatedImg.imageModelUsed,
        has_hybrid_illustration: true,
      });
    }

    const {
      questionId,
      originalQuestion,
      originalQuestion2,
      originalAnswer,
      visualDesc,
      taxonomyStr,
      taxonomyName,
      step1Concept,
      step2Approach,
      step3Process,
      step4Conclusion,
      originalExplanation,
      imageUrl,
      image2Url,
      answerImageUrl,
      modelName,
      imageStyleMode: rawImageStyleMode,
    } = body;

    const imageStyleMode: LogicaImageStyleMode =
      rawImageStyleMode === "vector" ||
      rawImageStyleMode === "hybrid_illustration"
        ? rawImageStyleMode
        : "auto";

    let effectiveVisualDesc = typeof visualDesc === "string" ? visualDesc.trim() : "";
    let dbFallbackImageUrl = "";
    if ((!effectiveVisualDesc || (!imageUrl && !image2Url)) && questionId) {
      try {
        const readerKey =
          process.env.SUPABASE_SERVICE_ROLE_KEY ||
          process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
          "";
        if (readerKey) {
          const sbReader = createClient(
            process.env.NEXT_PUBLIC_SUPABASE_URL!,
            readerKey,
            {
              auth: { persistSession: false, autoRefreshToken: false },
            }
          );
          const { data: qRow } = await sbReader
            .from("question_db")
            .select("visual_desc, image_url, image_2_url")
            .eq("question_id", String(questionId))
            .maybeSingle();
          if (
            !effectiveVisualDesc &&
            typeof qRow?.visual_desc === "string" &&
            qRow.visual_desc.trim()
          ) {
            effectiveVisualDesc = qRow.visual_desc.trim();
          }
          if (!imageUrl && !image2Url) {
            dbFallbackImageUrl = String(
              qRow?.image_url || qRow?.image_2_url || ""
            ).trim();
          }
        }
      } catch {
        // 보조 조회 실패 시 기존 입력만으로 계속 진행
      }
    }

    const primaryImgUrl = imageUrl || image2Url || dbFallbackImageUrl || "";
    const [problemImgPart, answerImgPart] = await Promise.all([
      fetchImageAsInlinePart(primaryImgUrl),
      fetchImageAsInlinePart(answerImageUrl),
    ]);
    const hasProblemImage = Boolean(problemImgPart);
    const hasAnswerImage = Boolean(answerImgPart);

    const ALLOWED_TWIN_MODELS = new Set([
      "gemini-3.8-flash",
      "gemini-4-neon",
      "gemini-4-carbon",
    ]);
    const requestedModel = ALLOWED_TWIN_MODELS.has(modelName)
      ? String(modelName)
      : "gemini-3.8-flash";

    const genAI = new GoogleGenerativeAI(apiKey);

    const buildModel = (mName: string) =>
      genAI.getGenerativeModel({
        model: mName,
        generationConfig: {
          temperature: 0.55,
          responseMimeType: "application/json",
          responseSchema: {
            type: SchemaType.ARRAY,
            items: {
              type: SchemaType.OBJECT,
              properties: {
                question_type: {
                  type: SchemaType.STRING,
                  description: "'쌍둥이' 또는 '유사'",
                },
                question: {
                  type: SchemaType.STRING,
                  description: "생성된 문제 상단 텍스트 (LaTeX 수식 포함)",
                },
                question_2: {
                  type: SchemaType.STRING,
                  description:
                    "이미지 하단에 이어지는 추가 발문 텍스트 (원본에 question_2가 있을 때만 작성, 없으면 빈 문자열)",
                },
                answer: {
                  type: SchemaType.STRING,
                  description: "생성된 문제의 정확한 정답",
                },
                step_1_concept: {
                  type: SchemaType.STRING,
                  description:
                    "핵심 개념 1~2줄 요약 (해당 학년 교육과정 수준 준수)",
                },
                step_2_approach: {
                  type: SchemaType.STRING,
                  description: "풀이 전략 2~3줄 요약",
                },
                step_3_process: {
                  type: SchemaType.STRING,
                  description: "구체적인 단계별 풀이 과정",
                },
                step_4_conclusion: {
                  type: SchemaType.STRING,
                  description: "최종 정답 도출 1줄 결론",
                },
                visual_mode: {
                  type: SchemaType.STRING,
                  description:
                    "'vector_diagram' (순수 SVG 도형·표·그래프·수직선·소품) 또는 'hybrid_illustration' (캐릭터·동물·실생활 삽화 + 나눔스퀘어 SVG 레이어 합성)",
                },
                illustration_layout: {
                  type: SchemaType.STRING,
                  description:
                    "visual_mode가 'hybrid_illustration'일 때 삽화 배치 위치 ('right' | 'left' | 'top' | 'center'), 그 외 빈 문자열",
                },
                illustration_prompt: {
                  type: SchemaType.STRING,
                  description:
                    "visual_mode가 'hybrid_illustration'일 때 로지카 플랫 2D 화풍으로 그릴 글자·숫자·말풍선 없는 순수 캐릭터/사물 장면 묘사 (영문 권장, 그 외 빈 문자열)",
                },
                svg_code: {
                  type: SchemaType.STRING,
                  description:
                    "로지카 본교재 표준 팔레트·선 두께 및 나눔스퀘어(NanumSquare) 폰트 규격으로 작성한 완전한 <svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"...\">...</svg> 벡터 코드 (원본 이미지가 없으면 빈 문자열)",
                },
                answer_svg_code: {
                  type: SchemaType.STRING,
                  description:
                    "원본에 정답/해설 이미지(answer_image_url)가 있을 때, 변형된 문제의 정답 보조선 등을 표시한 완전한 <svg> 벡터 코드 (없으면 빈 문자열)",
                },
              },
              required: [
                "question_type",
                "question",
                "question_2",
                "answer",
                "step_1_concept",
                "step_2_approach",
                "step_3_process",
                "step_4_conclusion",
                "visual_mode",
                "illustration_layout",
                "illustration_prompt",
                "svg_code",
                "answer_svg_code",
              ],
            },
          },
        },
      });

    const imageInstructions = buildLogicaSvgStyleInstructions({
      hasProblemImage,
      hasAnswerImage,
      imageStyleMode,
    });

    const effectiveTaxonomy = taxonomyStr || taxonomyName || "미분류";
    const promptText = `
      당신은 대한민국 최고 수준의 초·중등 사고력 수학 출판사 '로지카(LOGICA PRO·MAX)'의 수석 출제 위원 및 그래픽 조판 AI입니다.
      아래 원본 문항(및 첨부된 이미지)을 분석하여, 학생이 완벽하게 복습할 수 있도록 변형 문제 딱 2개(1번: "쌍둥이", 2번: "유사")를 생성하십시오.

      [원본 문항 정보]
      - 문항 분류(Taxonomy): ${effectiveTaxonomy}
      - 원본 문제 상단 텍스트(question): ${originalQuestion || ""}
      - 원본 문제 하단 추가 발문(question_2): ${originalQuestion2 || "(없음)"}
      - 원본 그림/표 내부 텍스트(visual_desc — 학생 화면 비노출, 출제 참고 전용): ${effectiveVisualDesc || "(없음)"}
      - 원본 정답(answer): ${originalAnswer || "제공되지 않음"}
      - 원본 해설 참고:
        * 개념: ${step1Concept || originalExplanation || ""}
        * 접근: ${step2Approach || ""}
        * 과정: ${step3Process || ""}
        * 결론: ${step4Conclusion || ""}

      [🚨 변형 문항 출제 규칙 (정확히 2개 생성)]
      1. 첫 번째 문항 (question_type: "쌍둥이"):
         - 원본 문항의 구조, 발문 형태, 도형/그래프/삽화 구성을 그대로 유지하되, 도형의 모양(좌표)·수치·주제를 새롭게 변형하십시오.
         - 이미지가 있는 문항이라면 원본처럼 시각 자료를 활용하는 발문을 유지하고, 변형된 새 도식/삽화 레이아웃을 \`svg_code\`로 그리십시오. (절대 이미지 문제를 텍스트만의 문장제로 바꾸지 마십시오!)
      2. 두 번째 문항 (question_type: "유사"):
         - 핵심 수학 개념은 동일하되, 조건을 한 단계 응용하되 원본에 이미지가 있다면 유사 문항 역시 그에 맞는 새 도식/삽화를 \`svg_code\`로 함께 생성하십시오.

      [🚨 학년 수준에 맞는 해설 교정 및 수식 규칙]
      1. 분류 코드(Taxonomy)나 문제 수준이 초등 저·중학년(예: 초3 E3...)인 경우, 고학년 공식을 쓰지 말고 해당 학년 눈높이에 맞게 해설을 정확히 작성하십시오.
      2. 수식 포맷: 달러 기호($)를 사용한 LaTeX 형식을 유지하며, 모든 분수는 \\frac 대신 \\dfrac 을 사용하십시오. (예: $\\square$, $\\dfrac{1}{2}$, $18\\text{cm}$)
      3. 원본에 \`question_2\`(이미지 아래에 나오는 질문)가 있었다면 생성되는 문항도 상단 도입부는 \`question\`에, 이미지 아래 질문은 \`question_2\`에 나누어 담으십시오. 원본에 \`question_2\`가 없었다면 \`question_2\`는 ""(빈 문자열)로 두십시오.
      4. 이미지(\`svg_code\`)를 함께 생성하는 문항의 경우, 그림/표/말풍선 내부에 그려 넣은 텍스트·라벨·수치를 상단 발문(\`question\`)에 중복으로 나열하지 마십시오.
      ${imageInstructions}
    `;

    const contents: any[] = [];
    if (problemImgPart) {
      contents.push(problemImgPart);
    }
    if (answerImgPart) {
      contents.push(answerImgPart);
    }
    contents.push({ text: promptText });

    let result;
    let usedModel = requestedModel;
    try {
      const model = buildModel(requestedModel);
      result = await model.generateContent(contents);
    } catch (modelErr: any) {
      if (requestedModel !== "gemini-3.8-flash") {
        console.warn(
          `${requestedModel} 호출 실패, gemini-3.8-flash로 자동 폴백합니다:`,
          modelErr?.message
        );
        usedModel = "gemini-3.8-flash";
        const fallbackModel = buildModel("gemini-3.8-flash");
        result = await fallbackModel.generateContent(contents);
      } else {
        throw modelErr;
      }
    }

    let responseText = result.response.text();
    responseText = responseText
      .replace(/```json/gi, "")
      .replace(/```/g, "")
      .trim();

    let parsedData: any[];
    try {
      parsedData = JSON.parse(responseText);
    } catch {
      const escapedText = responseText.replace(/\\/g, "\\\\");
      parsedData = JSON.parse(escapedText);
    }

    // 🌟 후처리:
    // 1) 모든 SVG 코드에 나눔스퀘어(NanumSquare) 최우선 지정 및 본교재 먹색(#231F20) 정규화
    // 2) 하이브리드 삽화 대상 문항은 병렬로 로지카 플랫 2D 일러스트를 생성하여 나눔스퀘어 SVG 레이어와 단일 SVG로 합성
    const processedData = await Promise.all(
      (Array.isArray(parsedData) ? parsedData : []).map(async (item: any) => {
        const normalizedSvg = item?.svg_code
          ? normalizeLogicaSvgTypographyAndStyle(String(item.svg_code))
          : "";
        const normalizedAnsSvg = item?.answer_svg_code
          ? normalizeLogicaSvgTypographyAndStyle(String(item.answer_svg_code))
          : "";

        const wantsHybrid =
          hasProblemImage &&
          imageStyleMode !== "vector" &&
          (item?.visual_mode === "hybrid_illustration" ||
            imageStyleMode === "hybrid_illustration") &&
          Boolean(String(item?.illustration_prompt || "").trim());

        if (!wantsHybrid) {
          return {
            ...item,
            svg_code: normalizedSvg,
            base_overlay_svg: normalizedSvg,
            answer_svg_code: normalizedAnsSvg,
            has_hybrid_illustration: false,
          };
        }

        const generatedIllust = await generateLogicaFlatIllustrationDataUrl({
          apiKey,
          illustrationPrompt: String(item.illustration_prompt),
          questionContext: String(item?.question || ""),
          referenceImagePart: problemImgPart,
        });

        if (!generatedIllust) {
          return {
            ...item,
            svg_code: normalizedSvg,
            base_overlay_svg: normalizedSvg,
            answer_svg_code: normalizedAnsSvg,
            has_hybrid_illustration: false,
          };
        }

        const hybridSvg = composeHybridIllustrationSvg({
          baseSvgCode: normalizedSvg,
          illustrationDataUrl: generatedIllust.dataUrl,
          illustrationLayout: String(item?.illustration_layout || "center"),
        });

        return {
          ...item,
          svg_code: hybridSvg,
          base_overlay_svg: normalizedSvg,
          answer_svg_code: normalizedAnsSvg,
          has_hybrid_illustration: true,
          image_model_used: generatedIllust.imageModelUsed,
        };
      })
    );

    return NextResponse.json({
      success: true,
      modelUsed: usedModel,
      hasImageGenerated: hasProblemImage,
      imageStyleMode,
      data: upgradeLatexFracDeep(processedData),
      twins: upgradeLatexFracDeep(processedData),
    });
  } catch (error: any) {
    console.error("Twin Generator Error:", error);
    return NextResponse.json({
      success: false,
      error: `AI 생성 실패: ${error.message}`,
    });
  }
}


// 🔒 마스터키(SERVICE_ROLE_KEY)를 사용하여 RLS 정책에 막히지 않고 question_images 스토리지 업로드 및 question_db 저장을 처리합니다.
export async function PUT(req: NextRequest) {
  try {
    const supabaseUrl =
      process.env.NEXT_PUBLIC_SUPABASE_URL || "https://kfwlmbwornivkrvoeqdh.supabase.co";
    const hasServiceRoleKey = Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY);
    const serviceKey =
      process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";

    let userToken = req.headers.get("authorization")?.replace("Bearer ", "");
    if (!userToken) userToken = req.cookies.get("sb-access-token")?.value;
    if (!userToken) {
      const allCookies = req.cookies.getAll();
      const authCookie = allCookies.find((c) => c.name.startsWith("sb-") && c.name.endsWith("-auth-token"));
      if (authCookie) {
        try {
          userToken = JSON.parse(authCookie.value)[0];
        } catch (e) {}
      }
    }

    // 조회 전용 액션(list_workbooks, factory_stats)은 만료된 브라우저 쿠키(JWT expired)나 authenticated RLS 함수 오버헤드를 피하기 위해 순수 service/anon 클라이언트 사용
    const supabaseReader = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const supabaseAdmin = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false, autoRefreshToken: false },
      ...(!hasServiceRoleKey && userToken
        ? { global: { headers: { Authorization: `Bearer ${userToken}` } } }
        : {}),
    });

    const body = await req.json();
    const { action } = body;

    if (action === "list_workbooks") {
      const forceRefresh = Boolean(body?.forceRefresh);
      const deep = Boolean(body?.deep);
      const indexed = await getServerWorkbookIndex(supabaseReader, forceRefresh, deep);
      return NextResponse.json({
        success: true,
        deepScanned: indexed.deepScanned,
        workbooks: indexed.workbooks,
        questionDbBooks: indexed.questionDbBooks,
        metaByBook: indexed.metaByBook,
        builtAt: indexed.builtAt,
      });
    }

    if (action === "factory_stats") {
      const forceRefresh = Boolean(body?.forceRefresh);
      const stats = await getServerFactoryStats(supabaseReader, forceRefresh);
      return NextResponse.json({
        success: true,
        stats,
      });
    }

    if (action === "invalidate_workbooks_cache") {
      invalidateWorkbookServerCache();
      return NextResponse.json({ success: true });
    }

    if (action === "inspect_delete_question") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      if (!authRes.perms.delete) {
        return NextResponse.json(
          { success: false, error: "⛔ 문항 삭제 권한(action_delete_question)이 없습니다." },
          { status: 403 }
        );
      }

      const { questionId } = body;
      if (!questionId) {
        return NextResponse.json({
          success: false,
          error: "문항 ID가 없습니다.",
        });
      }

      const impact = await inspectQuestionDeleteImpact(
        authRes.actor.db,
        String(questionId)
      );
      return NextResponse.json({ success: true, impact });
    }

    if (action === "hide_question") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      if (!authRes.perms.delete) {
        return NextResponse.json(
          { success: false, error: "⛔ 문항 삭제/숨김 권한(action_delete_question)이 없습니다." },
          { status: 403 }
        );
      }

      const qid = String(body?.questionId || "").trim();
      const sourceScreen = String(body?.sourceScreen || "/taxonomy-editor");
      const sourceLabel = String(body?.sourceLabel || "문제 교정 에디터");

      const { data: beforeRow } = await authRes.actor.db
        .from("question_db")
        .select("*")
        .eq("question_id", qid)
        .maybeSingle();

      const result = await hideQuestionInMasterDb(authRes.actor.db, qid);
      if ((result as any)?.success && beforeRow) {
        await insertDetailedAuditLog({
          actor: authRes.actor,
          questionId: qid,
          changeKind: "QUESTION_HIDE",
          actionLabel: "문항 출제 숨김(보관) 처리",
          sourceScreen,
          sourceLabel,
          changedFields: ["is_hidden"],
          oldValues: { is_hidden: Boolean(beforeRow.is_hidden) },
          newValues: { is_hidden: true },
          questionSnapshot: buildQuestionSnapshotMeta(beforeRow),
        });
      }
      invalidateWorkbookServerCache();
      return NextResponse.json(result);
    }

    if (action === "delete_question") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      if (!authRes.perms.delete) {
        return NextResponse.json(
          { success: false, error: "⛔ 문항 완전 삭제 권한(action_delete_question)이 없습니다." },
          { status: 403 }
        );
      }

      const qid = String(body?.questionId || "").trim();
      const forceCascade = Boolean(body?.forceCascade);
      const sourceScreen = String(body?.sourceScreen || "/taxonomy-editor");
      const sourceLabel = String(body?.sourceLabel || "문제 교정 에디터");

      const [{ data: beforeRow }, { data: beforeTqRows }] = await Promise.all([
        authRes.actor.db.from("question_db").select("*").eq("question_id", qid).maybeSingle(),
        authRes.actor.db.from("textbook_question").select("*").eq("question_id", qid),
      ]);

      const result = await deleteQuestionSafely(authRes.actor.db, qid, {
        forceCascade,
      });

      if ((result as any)?.success && beforeRow) {
        await insertDetailedAuditLog({
          actor: authRes.actor,
          questionId: qid,
          changeKind: "QUESTION_DELETE",
          actionLabel: forceCascade ? "문항 및 연관 이력 완전 삭제" : "문항 완전 삭제",
          sourceScreen,
          sourceLabel,
          changedFields: ["question", "answer", "image_url"].filter(
            (k) => beforeRow[k] !== null && beforeRow[k] !== undefined && beforeRow[k] !== ""
          ),
          oldValues: {
            question: beforeRow.question ?? null,
            question_2: beforeRow.question_2 ?? null,
            answer: beforeRow.answer ?? null,
            image_url: beforeRow.image_url ?? null,
            image_2_url: beforeRow.image_2_url ?? null,
            taxonomy_id: beforeRow.taxonomy_id ?? null,
            _deleted_row: beforeRow,
            _deleted_tq_rows: beforeTqRows || [],
          },
          newValues: {},
          questionSnapshot: buildQuestionSnapshotMeta(beforeRow),
        });
      }

      invalidateWorkbookServerCache();
      return NextResponse.json(result);
    }

    if (action === "upload_image") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      if (
        !authRes.perms.edit &&
        !authRes.perms.add &&
        !authRes.perms.twinFactory &&
        !authRes.perms.twinExam
      ) {
        return NextResponse.json(
          { success: false, error: "⛔ 문항 이미지 업로드 권한이 없습니다." },
          { status: 403 }
        );
      }

      const { imageBase64, fileName, contentType = "image/png" } = body;
      if (!imageBase64 || !fileName) {
        return NextResponse.json({
          success: false,
          error: "이미지 데이터 또는 파일명이 누락되었습니다.",
        });
      }

      const base64Clean = String(imageBase64).replace(/^data:[^;]+;base64,/, "");
      const buffer = Buffer.from(base64Clean, "base64");

      let { error: uploadErr } = await authRes.actor.db.storage
        .from("question_images")
        .upload(fileName, buffer, {
          contentType,
          upsert: false,
        });

      if (uploadErr && /already exists|Duplicate/i.test(uploadErr.message || "")) {
        const retry = await authRes.actor.db.storage
          .from("question_images")
          .upload(fileName, buffer, {
            contentType,
            upsert: true,
          });
        uploadErr = retry.error;
      }

      if (uploadErr) {
        return NextResponse.json({ success: false, error: uploadErr.message });
      }

      const publicUrl = `${supabaseUrl}/storage/v1/object/public/question_images/${fileName}`;
      return NextResponse.json({ success: true, publicUrl });
    }

    if (action === "create_question") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      if (!authRes.perms.add) {
        return NextResponse.json(
          { success: false, error: "⛔ 새 문항 추가 권한(action_add_question)이 없습니다." },
          { status: 403 }
        );
      }

      const newDbData = body?.newDbData;
      const selectedBook = String(body?.selectedBook || newDbData?.source_book_name || "").trim();
      const sourceScreen = String(body?.sourceScreen || "/taxonomy-editor");
      const sourceLabel = String(body?.sourceLabel || "문제 교정 에디터");

      if (!newDbData || !newDbData.question_id) {
        return NextResponse.json(
          { success: false, error: "추가할 문항 데이터가 올바르지 않습니다." },
          { status: 400 }
        );
      }

      const existingCreateTags =
        newDbData.raw_source_tags &&
        typeof newDbData.raw_source_tags === "object" &&
        !Array.isArray(newDbData.raw_source_tags)
          ? newDbData.raw_source_tags
          : {};

      const cleanCreateSourceId = normalizeSourceQuestionId(
        newDbData.source_question_id ?? existingCreateTags?.generated_from?.question_id,
        newDbData.question_id
      );

      const insertPayload: Record<string, any> = {
        ...newDbData,
        ...(cleanCreateSourceId ? { source_question_id: cleanCreateSourceId } : {}),
        book_name: newDbData.book_name || selectedBook || null,
        source_book_name: newDbData.source_book_name || selectedBook || null,
        raw_source_tags: {
          ...existingCreateTags,
          generated_by: existingCreateTags.generated_by || "MANUAL_ADD",
          added_from_screen: sourceScreen,
        },
      };
      if (!cleanCreateSourceId) {
        delete insertPayload.source_question_id;
      }

      let { data: newQ, error: dbErr } = await authRes.actor.db
        .from("question_db")
        .insert(insertPayload)
        .select()
        .single();
      if (dbErr && String(dbErr.message || "").includes("source_question_id")) {
        const retryPayload = { ...insertPayload };
        delete retryPayload.source_question_id;
        const retryRes = await authRes.actor.db
          .from("question_db")
          .insert(retryPayload)
          .select()
          .single();
        newQ = retryRes.data;
        dbErr = retryRes.error;
      }
      if (dbErr) {
        return NextResponse.json({ success: false, error: dbErr.message }, { status: 500 });
      }

      if (selectedBook) {
        const { data: tb } = await authRes.actor.db
          .from("textbook")
          .select("book_id")
          .eq("title", selectedBook)
          .maybeSingle();
        if (tb?.book_id) {
          await authRes.actor.db.from("textbook_question").insert({
            book_id: tb.book_id,
            question_id: newQ.question_id,
            page_number: Number(newQ.final_printed_page) || 999,
            question_number: newQ.question_number || "NEW",
            question: newQ.question,
            question_category: "일반",
            taxonomy_id: newQ.taxonomy_id || "미분류",
          });
        }
      }

      await insertDetailedAuditLog({
        actor: authRes.actor,
        questionId: String(newQ.question_id),
        changeKind: "QUESTION_CREATE",
        actionLabel: "새 문항 추가",
        sourceScreen,
        sourceLabel,
        changedFields: ["book_name", "question_number", "question"],
        oldValues: {},
        newValues: {
          book_name: newQ.book_name || selectedBook,
          question_number: newQ.question_number,
          question: newQ.question,
        },
        questionSnapshot: buildQuestionSnapshotMeta(newQ),
      });

      invalidateWorkbookServerCache();
      return NextResponse.json({ success: true, question: newQ });
    }

    if (action === "clone_question") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      if (!authRes.perms.add) {
        return NextResponse.json(
          { success: false, error: "⛔ 새 문항 추가·복제 권한(action_add_question)이 없습니다." },
          { status: 403 }
        );
      }

      const cloneData = body?.cloneData;
      const originQuestionId = String(body?.originQuestionId || "").trim();
      const targetBookName = String(
        body?.targetBookName || cloneData?.book_name || cloneData?.source_book_name || ""
      ).trim();
      const sourceScreen = String(body?.sourceScreen || "/taxonomy-editor");
      const sourceLabel = String(body?.sourceLabel || "문제 교정 에디터");

      if (!cloneData || !cloneData.question_id || !targetBookName) {
        return NextResponse.json(
          { success: false, error: "복제할 문항 또는 대상 교재명이 누락되었습니다." },
          { status: 400 }
        );
      }
      if (isConfidentialExamText(targetBookName)) {
        return NextResponse.json(
          { success: false, error: "⛔ 진단평가·입학테스트 명칭은 사용할 수 없습니다." },
          { status: 400 }
        );
      }

      let originSnapForClone: Record<string, any> | null = null;
      if (originQuestionId) {
        let origRes: { data: Record<string, any> | null; error: any } = await authRes.actor.db
          .from("question_db")
          .select(
            "question_id, source_question_id, book_name, source_book_name, final_printed_page, detected_page_num, question_number, raw_source_tags"
          )
          .eq("question_id", originQuestionId)
          .maybeSingle();
        if (origRes.error && String(origRes.error.message || "").includes("source_question_id")) {
          origRes = await authRes.actor.db
            .from("question_db")
            .select(
              "question_id, book_name, source_book_name, final_printed_page, detected_page_num, question_number, raw_source_tags"
            )
            .eq("question_id", originQuestionId)
            .maybeSingle();
        }
        if (origRes.data) originSnapForClone = origRes.data;
      }

      // 2차 복제(파생 -> 재복제) 시에도 항상 최초 루트 원본 문항 ID로 평탄화(Root Flattening)
      const origTagsGfId =
        originSnapForClone?.raw_source_tags &&
        typeof originSnapForClone.raw_source_tags === "object" &&
        !Array.isArray(originSnapForClone.raw_source_tags)
          ? (originSnapForClone.raw_source_tags as any)?.generated_from?.question_id
          : null;
      const rootCloneSourceId =
        normalizeSourceQuestionId(
          originSnapForClone?.source_question_id ||
            origTagsGfId ||
            cloneData?.source_question_id ||
            originQuestionId,
          cloneData.question_id
        ) || null;

      let rootSnapForClone: Record<string, any> | null = originSnapForClone;
      if (rootCloneSourceId && originQuestionId && rootCloneSourceId !== originQuestionId) {
        const { data: rootRow } = await authRes.actor.db
          .from("question_db")
          .select(
            "question_id, book_name, source_book_name, final_printed_page, detected_page_num, question_number"
          )
          .eq("question_id", rootCloneSourceId)
          .maybeSingle();
        if (rootRow) rootSnapForClone = rootRow;
      }

      const sanitizedClone: Record<string, any> = {
        ...cloneData,
        // 주의: 타 교재 복제는 판본 대체(REVISION_OF)가 아니므로 origin_question_id 를 절대 복사하지 않음 (원본 숨김 버그 방지)
        origin_question_id: null,
        source_question_id: rootCloneSourceId,
        raw_source_tags: {
          generated_by: "CLONE",
          ...(rootCloneSourceId || originQuestionId
            ? {
                generated_from: {
                  question_id: rootCloneSourceId || originQuestionId,
                  book_name:
                    rootSnapForClone?.source_book_name ||
                    rootSnapForClone?.book_name ||
                    originSnapForClone?.source_book_name ||
                    originSnapForClone?.book_name ||
                    null,
                  page:
                    rootSnapForClone?.final_printed_page ??
                    rootSnapForClone?.detected_page_num ??
                    originSnapForClone?.final_printed_page ??
                    originSnapForClone?.detected_page_num ??
                    null,
                  question_number:
                    rootSnapForClone?.question_number ||
                    originSnapForClone?.question_number ||
                    null,
                },
                ...(rootCloneSourceId && originQuestionId && rootCloneSourceId !== originQuestionId
                  ? { cloned_via_question_id: originQuestionId }
                  : {}),
              }
            : {}),
        },
      };
      delete sanitizedClone.raw_metadata;
      delete sanitizedClone.content_locked;
      delete sanitizedClone.locked_at;
      delete sanitizedClone.lock_reason;

      let workingClone: Record<string, any> = { ...sanitizedClone };
      let { error: dbErr } = await authRes.actor.db.from("question_db").insert(workingClone);
      for (let attempt = 0; attempt < 2 && dbErr; attempt++) {
        const msg = String(dbErr.message || "");
        const dropSource = msg.includes("source_question_id") && "source_question_id" in workingClone;
        const dropItem = msg.includes("item_id") && workingClone.item_id != null;
        if (!dropSource && !dropItem) break;
        workingClone = { ...workingClone };
        if (dropSource) delete workingClone.source_question_id;
        if (dropItem) workingClone.item_id = null;
        dbErr = (await authRes.actor.db.from("question_db").insert(workingClone)).error;
      }
      if (dbErr) {
        return NextResponse.json({ success: false, error: dbErr.message }, { status: 500 });
      }

      const { data: tb } = await authRes.actor.db
        .from("textbook")
        .select("book_id")
        .eq("title", targetBookName)
        .maybeSingle();
      if (tb?.book_id) {
        await authRes.actor.db.from("textbook_question").insert({
          book_id: tb.book_id,
          question_id: sanitizedClone.question_id,
          page_number: Number(sanitizedClone.final_printed_page) || 999,
          question_number: sanitizedClone.question_number || "NEW",
          question: sanitizedClone.question,
          answer: sanitizedClone.answer,
          taxonomy_id: sanitizedClone.taxonomy_id || "미분류",
          question_category: "일반",
        });
      }

      await insertDetailedAuditLog({
        actor: authRes.actor,
        questionId: String(sanitizedClone.question_id),
        changeKind: "QUESTION_CLONE",
        actionLabel: `타 교재로 문항 복제 (${targetBookName})`,
        sourceScreen,
        sourceLabel,
        changedFields: ["book_name", "final_printed_page", "question_number", "question"],
        oldValues:
          rootCloneSourceId || originQuestionId
            ? { source_book_name: `원본 ID: ${rootCloneSourceId || originQuestionId}` }
            : {},
        newValues: {
          book_name: targetBookName,
          source_question_id: rootCloneSourceId,
          final_printed_page: sanitizedClone.final_printed_page,
          question_number: sanitizedClone.question_number,
          question: sanitizedClone.question,
        },
        questionSnapshot: buildQuestionSnapshotMeta(sanitizedClone),
      });

      invalidateWorkbookServerCache();
      return NextResponse.json({ success: true });
    }

    if (action === "rename_book") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      if (!authRes.perms.edit) {
        return NextResponse.json(
          { success: false, error: "⛔ 문항 수정 권한(action_edit_question)이 없습니다." },
          { status: 403 }
        );
      }

      const oldName = String(body?.oldName || "").trim();
      const newName = String(body?.newName || "").trim();
      const sourceScreen = String(body?.sourceScreen || "/taxonomy-editor");
      const sourceLabel = String(body?.sourceLabel || "문제 교정 에디터");

      if (!oldName || !newName || oldName === newName) {
        return NextResponse.json(
          { success: false, error: "변경 전·후 교재명이 올바르지 않습니다." },
          { status: 400 }
        );
      }
      if (isConfidentialExamText(newName)) {
        return NextResponse.json(
          { success: false, error: "⛔ 진단평가·입학테스트 명칭은 사용할 수 없습니다." },
          { status: 400 }
        );
      }

      const [{ error: qErr1 }, { error: qErr2 }] = await Promise.all([
        authRes.actor.db
          .from("question_db")
          .update({ source_book_name: newName, book_name: newName })
          .eq("source_book_name", oldName),
        authRes.actor.db
          .from("question_db")
          .update({ source_book_name: newName, book_name: newName })
          .eq("book_name", oldName),
      ]);
      if (qErr1 || qErr2) {
        return NextResponse.json(
          { success: false, error: (qErr1 || qErr2)!.message },
          { status: 500 }
        );
      }

      const [{ data: oldTb }, { data: targetTb }] = await Promise.all([
        authRes.actor.db.from("textbook").select("book_id").eq("title", oldName).maybeSingle(),
        authRes.actor.db.from("textbook").select("book_id").eq("title", newName).maybeSingle(),
      ]);
      if (oldTb?.book_id) {
        if (targetTb?.book_id && targetTb.book_id !== oldTb.book_id) {
          await authRes.actor.db
            .from("textbook_question")
            .update({ book_id: targetTb.book_id })
            .eq("book_id", oldTb.book_id);
          await authRes.actor.db.from("textbook").delete().eq("book_id", oldTb.book_id);
        } else {
          await authRes.actor.db
            .from("textbook")
            .update({ title: newName })
            .eq("book_id", oldTb.book_id);
        }
      }

      await insertDetailedAuditLog({
        actor: authRes.actor,
        questionId: "*",
        changeKind: "BOOK_RENAME",
        actionLabel: "교재 묶음 이름 일괄 변경",
        sourceScreen,
        sourceLabel,
        changedFields: ["book_name", "source_book_name"],
        oldValues: { book_name: oldName, source_book_name: oldName },
        newValues: { book_name: newName, source_book_name: newName },
        questionSnapshot: {
          book_name: newName,
          source_book_name: newName,
          page_number: null,
          question_number: null,
          sub_num: 0,
          taxonomy_id: null,
          taxonomy_name: null,
          difficulty: null,
          content_locked: false,
        },
      });

      invalidateWorkbookServerCache();
      return NextResponse.json({ success: true });
    }

    if (action === "save_twins") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      const sourceScreen = String(body?.sourceScreen || "/taxonomy-editor");
      const sourceLabel = String(
        body?.sourceLabel ||
          (sourceScreen === "/exam/step2" ? "시험지 출제·편집 (Step 2)" : "문제 교정 에디터")
      );
      const canSaveTwins =
        sourceScreen === "/exam/step2"
          ? authRes.perms.twinExam
          : authRes.perms.twinFactory || authRes.perms.twinExam;
      if (!canSaveTwins) {
        return NextResponse.json(
          {
            success: false,
            error: "⛔ 쌍둥이/유사 문제 저장 권한이 없습니다.",
          },
          { status: 403 }
        );
      }

      const { twinInserts } = body;
      if (!Array.isArray(twinInserts) || twinInserts.length === 0) {
        return NextResponse.json({ success: false, error: "저장할 문항 데이터가 없습니다." });
      }

      const normalizeGeneratedBook = (rawBook: unknown): string => {
        const cleaned = String(rawBook || "")
          .normalize("NFC")
          .replace(/\s*(?:쌍둥이|유사|TWIN|SIMILAR)\s*$/i, "")
          .trim();
        if (!cleaned) return "문제은행 (파생)";
        const isLogicaMainOrWb =
          /(?:초등|중등|고등)\s*로지카/i.test(cleaned) &&
          !/(?:추가\s*문제|추가\s*문항|_추가|추가_|추가|파생|테스트|평가|보충|클리닉|프린트)/i.test(cleaned);
        return isLogicaMainOrWb ? "문제은행 (파생)" : cleaned;
      };

      const toLeafTaxName = (val: unknown): string | null => {
        if (!val) return null;
        let s = String(val).normalize("NFC").trim();
        if (!s) return null;
        if (/^(?:초등|중학|고등)학교\s*>\s*/.test(s)) {
          const parts = s.split(/\s*>\s*/).filter(Boolean);
          s = parts[parts.length - 1] || s;
        }
        return s.slice(0, 100);
      };

      // 파생 문항의 출처 원본 ID 수집 후 DB에서 1회 배치 조회하여 최초 루트 원본(Root Source)으로 평탄화
      const candidateParentIds = Array.from(
        new Set(
          twinInserts
            .map((raw: any) =>
              normalizeSourceQuestionId(
                raw?.source_question_id ??
                  raw?.raw_source_tags?.generated_from?.question_id ??
                  raw?.parent_question_id,
                raw?.question_id
              )
            )
            .filter((v): v is string => Boolean(v))
        )
      );

      const rootSourceByCandidateId = new Map<string, string>();
      if (candidateParentIds.length > 0) {
        let pRes: { data: any[] | null; error: any } = await authRes.actor.db
          .from("question_db")
          .select("question_id, source_question_id, raw_source_tags")
          .in("question_id", candidateParentIds);
        if (pRes.error && String(pRes.error.message || "").includes("source_question_id")) {
          pRes = await authRes.actor.db
            .from("question_db")
            .select("question_id, raw_source_tags")
            .in("question_id", candidateParentIds);
        }
        for (const pRow of pRes.data || []) {
          const pid = String(pRow?.question_id || "").trim();
          if (!pid) continue;
          const pGfId =
            pRow?.raw_source_tags &&
            typeof pRow.raw_source_tags === "object" &&
            !Array.isArray(pRow.raw_source_tags)
              ? (pRow.raw_source_tags as any)?.generated_from?.question_id
              : null;
          const flattened =
            normalizeSourceQuestionId(pRow?.source_question_id ?? pGfId, pid) || pid;
          rootSourceByCandidateId.set(pid, flattened);
        }
      }

      const sanitizedInserts = twinInserts.map((raw: any) => {
        const copy: Record<string, any> = { ...raw };
        for (const fKey of [
          "question",
          "question_2",
          "answer",
          "explanation",
          "solution",
          "step_1_concept",
          "step_2_approach",
          "step_3_process",
          "step_4_conclusion",
          "options",
        ]) {
          if (copy[fKey] !== null && copy[fKey] !== undefined) {
            copy[fKey] = upgradeLatexFracDeep(copy[fKey]);
          }
        }
        const legacyParentId = copy.parent_question_id ? String(copy.parent_question_id).trim() : "";
        const directSourceCandidate = normalizeSourceQuestionId(
          copy.source_question_id ??
            copy?.raw_source_tags?.generated_from?.question_id ??
            legacyParentId,
          copy.question_id
        );
        const resolvedRootSourceId = directSourceCandidate
          ? normalizeSourceQuestionId(
              rootSourceByCandidateId.get(directSourceCandidate) || directSourceCandidate,
              copy.question_id
            )
          : null;

        copy.parent_question_id = null;
        copy.origin_question_id = null;
        copy.source_question_id = resolvedRootSourceId;
        copy.parent_relations = null;
        copy.related_question_ids = null;
        copy.derivation_type = "DERIVED";

        const rawOrigBook = String(copy.book_name || copy.source_book_name || "").normalize("NFC").trim();
        const inferredTwinType =
          /유사|SIMILAR/i.test(rawOrigBook) || /-?(?:SIMILAR|S)\d+$/i.test(String(copy.question_number || ""))
            ? "유사"
            : /쌍둥이|TWIN/i.test(rawOrigBook) || /-?(?:TWIN|T)\d+$/i.test(String(copy.question_number || ""))
              ? "쌍둥이"
              : null;

        const cleanBook = normalizeGeneratedBook(copy.book_name || copy.source_book_name);
        copy.book_name = cleanBook;
        copy.source_book_name = cleanBook;

        if (copy.question_number) {
          copy.question_number = String(copy.question_number)
            .trim()
            .replace(/-(?:TWIN|SIMILAR|T|S)\d+$/i, "");
        }

        const taxId = copy.taxonomy_id ? String(copy.taxonomy_id).trim().toUpperCase() : null;
        copy.taxonomy_id = taxId;
        if (!copy.item_id && taxId && /-\d{3}$/.test(taxId)) {
          copy.item_id = taxId;
        }
        copy.taxonomy_name = toLeafTaxName(copy.taxonomy_name);
        copy.sub_taxonomy_name = toLeafTaxName(copy.sub_taxonomy_name);
        if (copy.thk_taxonomy_name) {
          copy.thk_taxonomy_name = String(copy.thk_taxonomy_name).trim().slice(0, 100);
        }

        const existingTags =
          copy.raw_source_tags && typeof copy.raw_source_tags === "object" && !Array.isArray(copy.raw_source_tags)
            ? { ...copy.raw_source_tags }
            : {};
        if (resolvedRootSourceId) {
          const prevGf =
            existingTags.generated_from &&
            typeof existingTags.generated_from === "object" &&
            !Array.isArray(existingTags.generated_from)
              ? { ...existingTags.generated_from }
              : {};
          existingTags.generated_from = {
            ...prevGf,
            question_id: resolvedRootSourceId,
          };
        } else if (!existingTags.generated_from && legacyParentId) {
          existingTags.generated_from = { question_id: legacyParentId };
        }
        if (!existingTags.twin_type && inferredTwinType) {
          existingTags.twin_type = inferredTwinType;
        }
        if (Object.keys(existingTags).length > 0) {
          copy.raw_source_tags = existingTags;
        }
        return copy;
      });

      let workingInserts: Record<string, any>[] = sanitizedInserts;
      let { error: insertErr } = await authRes.actor.db.from("question_db").insert(workingInserts);
      for (let attempt = 0; attempt < 2 && insertErr; attempt++) {
        const msg = String(insertErr.message || "");
        const dropSource =
          msg.includes("source_question_id") &&
          workingInserts.some((r) => "source_question_id" in r);
        const dropItem =
          msg.includes("item_id") && workingInserts.some((r) => r.item_id != null);
        if (!dropSource && !dropItem) break;
        workingInserts = workingInserts.map((r: any) => {
          const next = { ...r };
          if (dropSource) delete next.source_question_id;
          if (dropItem) next.item_id = null;
          return next;
        });
        insertErr = (await authRes.actor.db.from("question_db").insert(workingInserts)).error;
      }

      if (insertErr) {
        return NextResponse.json({ success: false, error: insertErr.message });
      }

      // question_relation 테이블에도 TWIN_OF / SIMILAR_TO 관계 동기화 (실패 시 무시하여 하위 호환 유지)
      try {
        const relationRows = sanitizedInserts
          .map((row: any) => {
            const fromId = String(row?.question_id || "").trim();
            const toId = String(
              row?.source_question_id || row?.raw_source_tags?.generated_from?.question_id || ""
            ).trim();
            if (!fromId || !toId || fromId === toId) return null;
            const tType = String(row?.raw_source_tags?.twin_type || "").trim();
            const relType = tType === "유사" ? "SIMILAR_TO" : "TWIN_OF";
            return {
              from_question_id: fromId,
              to_question_id: toId,
              relation_type: relType,
              source: "AI_GENERATED",
              created_by: authRes.actor.name || authRes.actor.instructorId,
            };
          })
          .filter((r): r is NonNullable<typeof r> => r !== null);
        if (relationRows.length > 0) {
          await authRes.actor.db
            .from("question_relation")
            .upsert(relationRows, { onConflict: "from_question_id,to_question_id,relation_type" });
        }
      } catch {}

      const uniqueBooks = Array.from(
        new Set(sanitizedInserts.map((q: any) => q.source_book_name).filter(Boolean))
      );

      for (const book of uniqueBooks) {
        const { data: tb } = await authRes.actor.db
          .from("textbook")
          .select("book_id")
          .eq("title", book)
          .maybeSingle();

        if (tb && tb.book_id) {
          const tqInserts = sanitizedInserts
            .filter((q: any) => q.source_book_name === book)
            .map((q: any) => ({
              book_id: tb.book_id,
              question_id: q.question_id,
              page_number: q.final_printed_page || 999,
              question_number: q.question_number,
              question: q.question,
              answer: q.answer,
              taxonomy_id: q.taxonomy_id,
              taxonomy_name: q.taxonomy_name || null,
              sub_taxonomy_id: q.sub_taxonomy_id || null,
              sub_taxonomy_name: q.sub_taxonomy_name || null,
              thk_taxonomy_id: q.thk_taxonomy_id || null,
              thk_taxonomy_name: q.thk_taxonomy_name || null,
              question_category: "일반",
            }));

          if (tqInserts.length > 0) {
            await authRes.actor.db.from("textbook_question").insert(tqInserts);
          }
        }
      }

      for (const row of sanitizedInserts) {
        await insertDetailedAuditLog({
          actor: authRes.actor,
          questionId: String(row.question_id),
          changeKind: "TWIN_CREATE",
          actionLabel: "AI 쌍둥이/유사 문항 생성 저장",
          sourceScreen,
          sourceLabel,
          changedFields: ["book_name", "question", "answer", "image_url"].filter(
            (k) => row[k] !== null && row[k] !== undefined && row[k] !== ""
          ),
          oldValues: {},
          newValues: {
            book_name: row.book_name,
            question: row.question,
            answer: row.answer,
            image_url: row.image_url || null,
            taxonomy_id: row.taxonomy_id || null,
          },
          questionSnapshot: buildQuestionSnapshotMeta(row),
        });
      }

      invalidateWorkbookServerCache();
      return NextResponse.json({ success: true });
    }

    if (action === "update_question") {
      const authRes = await authenticateQuestionActor(req, userToken);
      if (!authRes.ok) {
        return NextResponse.json(
          { success: false, error: authRes.error },
          { status: authRes.status }
        );
      }
      if (!authRes.perms.edit) {
        return NextResponse.json(
          {
            success: false,
            error: "⛔ 문항 & 해설 & 이미지 수정 권한(action_edit_question)이 없습니다.",
          },
          { status: 403 }
        );
      }

      const {
        questionId,
        updateData,
        textbookUpdateData,
        sourceScreen = "/taxonomy-editor",
        sourceLabel = "문제 교정 에디터",
        changeKind,
        actionLabel,
      } = body;

      if (!questionId) {
        return NextResponse.json({ success: false, error: "문항 ID가 없습니다." }, { status: 400 });
      }

      const updRes = await executeAuditedQuestionUpdate({
        actor: authRes.actor,
        questionId: String(questionId),
        updateData: updateData || {},
        textbookUpdateData,
        sourceScreen: String(sourceScreen),
        sourceLabel: String(sourceLabel),
        changeKind: changeKind as QuestionAuditChangeKind | undefined,
        actionLabel: actionLabel ? String(actionLabel) : undefined,
      });

      if (!updRes.ok) {
        return NextResponse.json(
          { success: false, error: updRes.error },
          { status: updRes.status }
        );
      }

      invalidateWorkbookServerCache();
      return NextResponse.json({ success: true, changedFields: updRes.changedFields });
    }

    return NextResponse.json({ success: false, error: "알 수 없는 요청입니다." }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "서버 처리 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
