// src/app/api/gemini-twin/route.ts
import { GoogleGenerativeAI, SchemaType } from "@google/generative-ai";
import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  deleteQuestionSafely,
  hideQuestionInMasterDb,
  inspectQuestionDeleteImpact,
  verifyQuestionMutationCaller,
} from "@/lib/questionSafeDeleteServer";
import {
  buildWorkbookIndexAndDuplicates,
  type WorkbookDuplicateSummary,
} from "@/lib/questionDuplicateAnalyzer";
import { isConfidentialExamText, isConfidentialQuestionObj } from "@/lib/confidentialExamGuard";
import { isDraftEditionBookName } from "@/lib/questionLatestVersionFilter";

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
    __logicaTaxonomyWorkbookServerCacheV5?: ServerWorkbookCacheHolder;
  };
  if (!g.__logicaTaxonomyWorkbookServerCacheV5) {
    g.__logicaTaxonomyWorkbookServerCacheV5 = {
      fastCache: null,
      deepCache: null,
      fastInflight: null,
      deepInflight: null,
    };
  }
  return g.__logicaTaxonomyWorkbookServerCacheV5;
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

  if (deep) {
    if (!forceRefresh && holder.deepInflight) return holder.deepInflight;
    holder.deepInflight = (async () => {
      try {
        const [tbRows, qbRows] = await Promise.all([
          fetchTextbooksSimple(supabaseReader),
          fetchQuestionDbUuidShards(
            supabaseReader,
            "question_id, origin_question_id, source_book_name, book_name, pdf_source, final_printed_page, detected_page_num, question_number, sub_num, sub_sub_num, question, question_2, answer, image_url, taxonomy_id, derivation_type, parent_question_id, created_at, is_hidden"
          ),
        ]);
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
      const [tbRows, qbRows] = await Promise.all([
        fetchTextbooksSimple(supabaseReader),
        fetchQuestionDbUuidShards(
          supabaseReader,
          "question_id, source_book_name, book_name, pdf_source, is_hidden"
        ),
      ]);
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

export async function POST(req: NextRequest) {
  try {
    // 🔒 1. 보안 자물쇠: 토큰 검증
    let token = req.headers.get("authorization")?.replace("Bearer ", "");
    if (!token) token = req.cookies.get("sb-access-token")?.value;
    if (!token) {
      const allCookies = req.cookies.getAll();
      const authCookie = allCookies.find((c) => c.name.startsWith("sb-") && c.name.endsWith("-auth-token"));
      if (authCookie) {
        try {
          token = JSON.parse(authCookie.value)[0];
        } catch (e) {}
      }
    }

    if (!token) {
      return NextResponse.json({ success: false, error: "Unauthorized: 접근 권한이 없습니다." }, { status: 401 });
    }

    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
    );
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return NextResponse.json({ success: false, error: "Unauthorized: 유효하지 않은 세션입니다." }, { status: 401 });
    }

    // ----------------------------------------------------
    // 2. 본문 로직 (멀티모달 원본 이미지 분석 + 코드 기반 SVG 도형/그래프 생성)
    // ----------------------------------------------------
    const body = await req.json();
    const {
      questionId,
      originalQuestion,
      originalQuestion2,
      originalAnswer,
      visualDesc,
      taxonomyStr,
      step1Concept,
      step2Approach,
      step3Process,
      step4Conclusion,
      imageUrl,
      image2Url,
      answerImageUrl,
      modelName,
    } = body;

    let effectiveVisualDesc = typeof visualDesc === "string" ? visualDesc.trim() : "";
    if (!effectiveVisualDesc && questionId) {
      try {
        const readerKey = process.env.SUPABASE_SERVICE_ROLE_KEY || process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
        if (readerKey) {
          const sbReader = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, readerKey, {
            auth: { persistSession: false, autoRefreshToken: false },
          });
          const { data: qRow } = await sbReader
            .from("question_db")
            .select("visual_desc")
            .eq("question_id", String(questionId))
            .maybeSingle();
          if (typeof qRow?.visual_desc === "string" && qRow.visual_desc.trim()) {
            effectiveVisualDesc = qRow.visual_desc.trim();
          }
        }
      } catch {
        // visual_desc 조회 실패 시 기존 입력만으로 계속 진행
      }
    }

    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      return NextResponse.json({ success: false, error: "서버에 API 키가 설정되지 않았습니다." });
    }

    const primaryImgUrl = imageUrl || image2Url || "";
    const [problemImgPart, answerImgPart] = await Promise.all([
      fetchImageAsInlinePart(primaryImgUrl),
      fetchImageAsInlinePart(answerImageUrl),
    ]);
    const hasProblemImage = Boolean(problemImgPart);
    const hasAnswerImage = Boolean(answerImgPart);

    const ALLOWED_TWIN_MODELS = new Set([
      "gemini-3.8-flash",
      "gemini-4-neon",
      "gemini-4-argon",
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
                question_type: { type: SchemaType.STRING, description: "'쌍둥이' 또는 '유사'" },
                question: { type: SchemaType.STRING, description: "생성된 문제 상단 텍스트 (LaTeX 수식 포함)" },
                question_2: {
                  type: SchemaType.STRING,
                  description: "이미지 하단에 이어지는 추가 발문 텍스트 (원본에 question_2가 있을 때만 작성, 없으면 빈 문자열)",
                },
                answer: { type: SchemaType.STRING, description: "생성된 문제의 정확한 정답" },
                step_1_concept: { type: SchemaType.STRING, description: "핵심 개념 1~2줄 요약 (해당 학년 교육과정 수준 준수)" },
                step_2_approach: { type: SchemaType.STRING, description: "풀이 전략 2~3줄 요약" },
                step_3_process: { type: SchemaType.STRING, description: "구체적인 단계별 풀이 과정" },
                step_4_conclusion: { type: SchemaType.STRING, description: "최종 정답 도출 1줄 결론" },
                svg_code: {
                  type: SchemaType.STRING,
                  description:
                    "원본에 문제 이미지가 있을 때, 변형된 문제의 수치·도형·그래프 조건과 100% 일치하도록 원본 교재 디자인 스타일로 새로 렌더링한 완전한 <svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"...\">...</svg> 벡터 코드 (원본 이미지가 없으면 빈 문자열)",
                },
                answer_svg_code: {
                  type: SchemaType.STRING,
                  description:
                    "원본에 정답/해설 이미지(answer_image_url)가 있을 때, 변형된 문제의 정답(예: 도형 분할선 등)을 표시한 완전한 <svg> 벡터 코드 (없으면 빈 문자열)",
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
                "svg_code",
                "answer_svg_code",
              ],
            },
          },
        },
      });

    const imageInstructions = hasProblemImage
      ? `
      [🎨 원본 이미지 분석 및 코드 기반 고품질 SVG 복제 지침 (필수!)]
      첨부된 원본 문제 이미지를 정밀 분석하여, '쌍둥이'와 '유사' 두 문항 모두 각각의 새로운 조건/수치에 완벽히 부합하는 새로운 <svg> 이미지를 \`svg_code\` 필드에 작성하십시오. (절대 svg_code를 비워두지 마십시오!)
      1. 공통 SVG 규칙:
         - 반드시 \`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 360" width="100%" height="100%">\` 형태로 시작하고 맨 뒤에 \`</svg>\`로 닫으십시오.
         - 첫 줄에 흰색 배경 \`<rect width="100%" height="100%" fill="#ffffff" />\`를 깔아주십시오.
         - 모든 한글/숫자 텍스트는 \`font-family="Pretendard, 'NanumSquare', 'Malgun Gothic', sans-serif"\` 속성을 지정하여 깨짐 없이 선명하게 렌더링되게 하십시오.
      2. 모눈종이(Grid) 도형 넓이/분할 문제인 경우:
         - 원본처럼 정갈한 사각 점선 모눈(예: 한 칸 크기 50px, 외곽선 \`stroke="#888888" stroke-width="1.5"\`, 내부 점선 \`stroke="#999999" stroke-dasharray="4,4" stroke-width="1"\`)을 그리십시오.
         - 각 도형의 꼭짓점은 반드시 격자점(Grid intersection) 위에 정확히 위치시켜 \`<polygon points="..." fill="..." fill-opacity="0.78" stroke="#333333" stroke-width="1.8" stroke-linejoin="round" />\`로 그리십시오.
         - 파스텔톤 색상(\`#dcf0f7\` 하늘색, \`#e2f0d5\` 연두색, \`#e5dff0\` 연보라색, \`#faecc0\` 연노란색)을 원본처럼 도형별로 적용하십시오.
         - 원본 이미지 하단에 빈칸 네모 박스(□)가 있다면 각 도형 중앙 하단에 둥근 사각형(\`<rect width="36" height="36" rx="6" ry="6" fill="#ffffff" stroke="#999999" stroke-width="1.5" />\`)을 배치하십시오.
         - ⚠️ [수학적 무결성 절대 검증]: 도형의 격자 꼭짓점 좌표로 계산한 실제 넓이(신발끈 공식 또는 온전한 칸 + 반 칸의 합)와 \`answer\`, \`step_3_process\`, \`step_4_conclusion\`의 수치가 단 1의 오차도 없이 100% 일치해야 합니다!
      3. 꺾은선그래프 / 막대그래프 / 표 문제인 경우:
         - 한국 초등 수학 교과서 특유의 표 결합형 축 헤더(배경 \`#d2eef0\`, 테두리 및 눈금선 \`#009eb0\`, 대각선 분할 라벨, 물결선 생략 기호, 자주색 꺾은선 \`#a6004b\` 및 데이터 점 \`<circle>\`)를 원본과 동일한 디자인으로 그리십시오.
         - 변형된 문제의 질문(\`question\`, \`question_2\`)과 정답(\`answer\`)이 그래프에 찍힌 점의 눈금 위치와 정확히 일치하는지 검증하십시오.
      ${
        hasAnswerImage
          ? `4. 정답/해설 이미지(\`answer_svg_code\`) 생성:
         - 원본에 정답 이미지가 포함되어 있으므로, \`svg_code\`의 문제 도형 위에 정답 보조선/분할선(예: 굵은 빨간색 실선 \`stroke="#e11d48" stroke-width="3.5"\`)을 추가한 완전한 \`<svg>\` 코드를 \`answer_svg_code\`에 함께 작성하십시오.`
          : `- 원본에 별도 정답 이미지가 없으므로 \`answer_svg_code\`는 빈 문자열("")로 두십시오.`
      }
      `
      : `- 이 문항은 원본 이미지가 없으므로 \`svg_code\`와 \`answer_svg_code\`는 빈 문자열("")로 두십시오.`;

    const promptText = `
      당신은 대한민국 최고 수준의 초·중등 사고력 수학 교재 출제 및 그래픽 조판 AI입니다.
      아래 원본 문항(및 첨부된 이미지)을 분석하여, 학생이 완벽하게 복습할 수 있도록 변형 문제 딱 2개(1번: "쌍둥이", 2번: "유사")를 생성하십시오.

      [원본 문항 정보]
      - 문항 분류(Taxonomy): ${taxonomyStr || "미분류"}
      - 원본 문제 상단 텍스트(question): ${originalQuestion || ""}
      - 원본 문제 하단 추가 발문(question_2): ${originalQuestion2 || "(없음)"}
      - 원본 그림/표 내부 텍스트(visual_desc — 학생 화면 비노출, 출제 참고 전용): ${effectiveVisualDesc || "(없음)"}
      - 원본 정답(answer): ${originalAnswer || "제공되지 않음"}
      - 원본 해설 참고:
        * 개념: ${step1Concept || ""}
        * 접근: ${step2Approach || ""}
        * 과정: ${step3Process || ""}
        * 결론: ${step4Conclusion || ""}

      [🚨 변형 문항 출제 규칙 (정확히 2개 생성)]
      1. 첫 번째 문항 (question_type: "쌍둥이"):
         - 원본 문항의 구조, 발문 형태, 도형/그래프 구성을 그대로 유지하되, 도형의 모양(좌표)·수치·주제를 새롭게 변형하십시오.
         - 이미지가 있는 문항이라면 원본처럼 "아래 도형/그래프를 보고..." 식의 발문을 유지하고, 변형된 새 도형/그래프를 \`svg_code\`로 그리십시오. (절대 이미지 문제를 텍스트만의 문장제로 바꾸지 마십시오!)
      2. 두 번째 문항 (question_type: "유사"):
         - 핵심 수학 개념은 동일하되, 조건을 한 단계 응용(예: 모눈 한 칸의 넓이를 다르게 주거나, 모양과 넓이 조건을 변형)하되, 원본에 이미지가 있다면 유사 문항 역시 그에 맞는 새 도형/그래프 이미지를 \`svg_code\`로 함께 생성하십시오.

      [🚨 학년 수준에 맞는 해설 교정 및 수식 규칙]
      1. 분류 코드(Taxonomy)나 문제 수준이 초등 저·중학년(예: 초3 E3...)인 경우, 고학년 공식(밑변×높이÷2 등)을 쓰지 말고 '온전한 모눈 칸의 개수와 나누어진 조각(반 칸 등)을 합쳐서 세는 방법'으로 해당 학년 눈높이에 맞게 해설을 정확히 작성하십시오.
      2. 수식 포맷: 달러 기호($)를 사용한 LaTeX 형식을 유지하십시오. (예: $\\square$, $\\frac{1}{2}$, $18\\text{cm}$)
      3. 원본에 \`question_2\`(이미지 아래에 나오는 질문)가 있었다면 생성되는 문항도 상단 도입부는 \`question\`에, 이미지 아래 질문은 \`question_2\`에 나누어 담으십시오. 원본에 \`question_2\`가 없었다면 \`question_2\`는 ""(빈 문자열)로 두십시오.
      4. 이미지(\`svg_code\`)를 함께 생성하는 문항의 경우, 그림/표 내부에 그려 넣은 라벨·수치·선잇기 보기를 상단 발문(\`question\`)에 중복으로 나열하지 마십시오. (\`question\`에는 깔끔한 지시 발문만 적고, 도식 내부 텍스트는 \`svg_code\` 안에만 그리십시오.)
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
        console.warn(`${requestedModel} 호출 실패, gemini-3.8-flash로 자동 폴백합니다:`, modelErr?.message);
        usedModel = "gemini-3.8-flash";
        const fallbackModel = buildModel("gemini-3.8-flash");
        result = await fallbackModel.generateContent(contents);
      } else {
        throw modelErr;
      }
    }

    let responseText = result.response.text();
    responseText = responseText.replace(/```json/gi, "").replace(/```/g, "").trim();

    let parsedData;
    try {
      parsedData = JSON.parse(responseText);
    } catch (parseError) {
      const escapedText = responseText.replace(/\\/g, "\\\\");
      parsedData = JSON.parse(escapedText);
    }

    return NextResponse.json({
      success: true,
      modelUsed: usedModel,
      hasImageGenerated: hasProblemImage,
      data: parsedData,
    });
  } catch (error: any) {
    console.error("Twin Generator Error:", error);
    return NextResponse.json({ success: false, error: `AI 생성 실패: ${error.message}` });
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
      const authCheck = await verifyQuestionMutationCaller(
        supabaseAdmin,
        userToken,
        hasServiceRoleKey
      );
      if (!authCheck.ok) {
        return NextResponse.json(
          { success: false, error: authCheck.error },
          { status: authCheck.status }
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
        supabaseAdmin,
        String(questionId)
      );
      return NextResponse.json({ success: true, impact });
    }

    if (action === "hide_question") {
      const authCheck = await verifyQuestionMutationCaller(
        supabaseAdmin,
        userToken,
        hasServiceRoleKey
      );
      if (!authCheck.ok) {
        return NextResponse.json(
          { success: false, error: authCheck.error },
          { status: authCheck.status }
        );
      }

      const { questionId } = body;
      const result = await hideQuestionInMasterDb(
        supabaseAdmin,
        String(questionId || "")
      );
      invalidateWorkbookServerCache();
      return NextResponse.json(result);
    }

    if (action === "delete_question") {
      const authCheck = await verifyQuestionMutationCaller(
        supabaseAdmin,
        userToken,
        hasServiceRoleKey
      );
      if (!authCheck.ok) {
        return NextResponse.json(
          { success: false, error: authCheck.error },
          { status: authCheck.status }
        );
      }

      const { questionId, forceCascade } = body;
      const result = await deleteQuestionSafely(
        supabaseAdmin,
        String(questionId || ""),
        { forceCascade: Boolean(forceCascade) }
      );
      invalidateWorkbookServerCache();
      return NextResponse.json(result);
    }

    if (action === "upload_image") {
      const { imageBase64, fileName, contentType = "image/png" } = body;
      if (!imageBase64 || !fileName) {
        return NextResponse.json({
          success: false,
          error: "이미지 데이터 또는 파일명이 누락되었습니다.",
        });
      }

      const base64Clean = String(imageBase64).replace(/^data:[^;]+;base64,/, "");
      const buffer = Buffer.from(base64Clean, "base64");

      let { error: uploadErr } = await supabaseAdmin.storage
        .from("question_images")
        .upload(fileName, buffer, {
          contentType,
          upsert: false,
        });

      if (uploadErr && /already exists|Duplicate/i.test(uploadErr.message || "")) {
        const retry = await supabaseAdmin.storage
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

    if (action === "save_twins") {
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

      // 고정 부모 링크(parent_question_id / parent_relations) 및 T·S 접미사를 쌓지 않고,
      // 원본 출처 메타데이터(raw_source_tags.generated_from)와 정규 분류(taxonomy_id · item_id)만 저장
      const sanitizedInserts = twinInserts.map((raw: any) => {
        const copy: Record<string, any> = { ...raw };
        const legacyParentId = copy.parent_question_id ? String(copy.parent_question_id).trim() : "";
        copy.parent_question_id = null;
        copy.parent_relations = null;
        copy.related_question_ids = null;
        copy.derivation_type = "DERIVED";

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
        if (!existingTags.generated_from && legacyParentId) {
          existingTags.generated_from = { question_id: legacyParentId };
        }
        if (Object.keys(existingTags).length > 0) {
          copy.raw_source_tags = existingTags;
        }
        return copy;
      });

      let { error: insertErr } = await supabaseAdmin.from("question_db").insert(sanitizedInserts);
      if (insertErr && String(insertErr.message || "").includes("item_id")) {
        const withoutItem = sanitizedInserts.map((r: any) => ({ ...r, item_id: null }));
        insertErr = (await supabaseAdmin.from("question_db").insert(withoutItem)).error;
      }

      if (insertErr) {
        return NextResponse.json({ success: false, error: insertErr.message });
      }

      const uniqueBooks = Array.from(
        new Set(sanitizedInserts.map((q: any) => q.source_book_name).filter(Boolean))
      );

      for (const book of uniqueBooks) {
        const { data: tb } = await supabaseAdmin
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
            await supabaseAdmin.from("textbook_question").insert(tqInserts);
          }
        }
      }

      invalidateWorkbookServerCache();
      return NextResponse.json({ success: true });
    }

    if (action === "update_question") {
      const { questionId, updateData, textbookUpdateData } = body;
      if (!questionId) {
        return NextResponse.json({ success: false, error: "문항 ID가 없습니다." });
      }

      const { data: updatedRows, error: dbErr } = await supabaseAdmin
        .from("question_db")
        .update(updateData)
        .eq("question_id", questionId)
        .select("question_id");

      if (dbErr) {
        return NextResponse.json({ success: false, error: dbErr.message });
      }
      if (!updatedRows || updatedRows.length === 0) {
        return NextResponse.json({
          success: false,
          error: "question_db 업데이트 대상 행이 없거나 권한(RLS)에 의해 차단되었습니다.",
        });
      }

      const imgFields = [
        "image_url",
        "image_2_url",
        "answer_image_url",
        "answer_image_2_url",
        "image_box",
        "image_2_box",
        "answer_image_box",
      ];
      const hasImageUpdate =
        updateData && imgFields.some((k) => Object.prototype.hasOwnProperty.call(updateData, k));

      if (hasImageUpdate) {
        const { data: tqRows } = await supabaseAdmin
          .from("textbook_question")
          .select("tq_id, raw_metadata")
          .eq("question_id", questionId);

        if (Array.isArray(tqRows) && tqRows.length > 0) {
          for (const row of tqRows) {
            let meta: Record<string, any> = {};
            if (row.raw_metadata) {
              if (typeof row.raw_metadata === "string") {
                try {
                  meta = JSON.parse(row.raw_metadata) || {};
                } catch (e) {
                  meta = {};
                }
              } else if (typeof row.raw_metadata === "object") {
                meta = { ...row.raw_metadata };
              }
            }
            for (const f of imgFields) {
              if (Object.prototype.hasOwnProperty.call(updateData, f)) {
                const val = updateData[f];
                meta[f] = val === "" ? null : val;
                if (f === "image_url") {
                  meta.imageUrl = val === "" ? null : val;
                  const isDeleted = !val || String(val).trim() === "";
                  meta.image_deleted = isDeleted;
                  if (!isDeleted) meta._dropped_images = false;
                }
                if (f === "image_2_url") {
                  meta.image2Url = val === "" ? null : val;
                  const isDeleted2 = !val || String(val).trim() === "";
                  meta.image_2_deleted = isDeleted2;
                  if (!isDeleted2) meta._dropped_images = false;
                }
                if (f === "answer_image_url") {
                  meta.answerImageUrl = val === "" ? null : val;
                  meta.answer_image_deleted = !val || String(val).trim() === "";
                }
                if (f === "answer_image_2_url") {
                  meta.answerImage2Url = val === "" ? null : val;
                  meta.answer_image_2_deleted = !val || String(val).trim() === "";
                }
              }
            }
            await supabaseAdmin
              .from("textbook_question")
              .update({
                ...(textbookUpdateData || {}),
                raw_metadata: meta,
              })
              .eq("tq_id", row.tq_id);
          }
        } else if (textbookUpdateData && Object.keys(textbookUpdateData).length > 0) {
          await supabaseAdmin
            .from("textbook_question")
            .update(textbookUpdateData)
            .eq("question_id", questionId);
        }
      } else if (textbookUpdateData && Object.keys(textbookUpdateData).length > 0) {
        await supabaseAdmin
          .from("textbook_question")
          .update(textbookUpdateData)
          .eq("question_id", questionId);
      }

      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ success: false, error: "알 수 없는 요청입니다." }, { status: 400 });
  } catch (err: any) {
    return NextResponse.json(
      { success: false, error: err?.message || "서버 처리 중 오류가 발생했습니다." },
      { status: 500 }
    );
  }
}
