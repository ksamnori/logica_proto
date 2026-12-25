// src/app/api/taxonomy-workbench/route.ts
// 분류 정밀 확정 워크벤치 전용 서버 API
// - 분류 마스터(교과 master_category / master_item + 사고력 thinking_category) 및 분류별 문항 수 초고속 부트스트랩
// - 특정 분류(depth8 / depth7 / THK) 소속 전체 문항 조회 (커버링 인덱스 활용 + 본교재/워크북/파생 구분)
// - 문항 단건·다건 분류 이동 (question_db.taxonomy_id + item_id + taxonomy_name + thk_taxonomy_id + textbook_question 동시 동기화)
// - 분류 검수 확정 도장(raw_source_tags.taxonomy_curated) 및 실행 취소(Undo) 복원
// - 무결성 보장 신규 분류 추가 / 분류명 다듬기 / 빈 분류 삭제
//   (정식 코드 자동 채번 + DB 정본 마스터 + math_ontology_node + 통합 분류 서버 캐시(/api/taxonomy-master) 즉시 동기화)

import { NextRequest, NextResponse } from "next/server";
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  getServerTaxonomyMaster,
  invalidateServerTaxonomyMasterCache,
} from "@/lib/taxonomyMasterServer";
import {
  isConfidentialExamText,
  isConfidentialQuestionObj,
} from "@/lib/confidentialExamGuard";
import {
  fetchSupersededLineageInfo,
  filterLatestQuestionsForBook,
  isDraftEditionBookName,
  resolveCanonicalBookBundle,
  type SupersededLineageInfo,
} from "@/lib/questionLatestVersionFilter";
import {
  applyInPlaceQuestionDbPatch,
  authenticateQuestionActor,
  executeAuditedQuestionUpdate,
  type QuestionMutationActor,
} from "@/lib/questionMutationAuditServer";
import { invalidateEditorialServerCache } from "@/lib/hq/editorialServerEngine";
import { sortQuestionsList } from "@/app/(dashboard)/taxonomy-editor/taxonomyUtils";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export interface WorkbenchCategoryRow {
  category_id: string;
  curriculum_version: string;
  depth1: string;
  depth2: string;
  depth3: string;
  depth4: string;
  depth5: string;
  depth6: string;
  depth7: string;
  full_path: string;
}

export interface WorkbenchItemRow {
  item_id: string;
  category_id: string;
  depth6: string | null;
  depth8: string | null;
  type: string | null;
}

export interface WorkbenchThinkingRow {
  category_id: string;
  depth1: string;
  depth2: string;
  depth3: string;
  full_path: string;
  sort_order: number;
  is_active: boolean;
}

export interface NodeCountEntry {
  main: number;
  total: number;
}

interface WorkbenchMasterCache {
  builtAt: number;
  taxonomyVersion: string;
  hasTypeColumnOnItem: boolean;
  hasCurriculumVersionOnCategory: boolean;
  qdbColumns: Set<string>;
  categories: WorkbenchCategoryRow[];
  catByUpper: Map<string, WorkbenchCategoryRow>;
  items: WorkbenchItemRow[];
  itemByUpper: Map<string, WorkbenchItemRow>;
  itemsByCatUpper: Map<string, WorkbenchItemRow[]>;
  thinking: WorkbenchThinkingRow[];
  thkByUpper: Map<string, WorkbenchThinkingRow>;
  countsByCurrLeaf: Record<string, NodeCountEntry>;
  countsByCurrCat: Record<string, NodeCountEntry>;
  countsByThk: Record<string, NodeCountEntry>;
  publishedBookTitles: Set<string>;
  draftBookTitles: Set<string>;
  orderedDraftBookTitles: string[];
  draftPlacedQidsAll: Set<string>;
  draftPlacedByTitle: Map<string, Set<string>>;
  availableWorkbooks: string[];
  mainOrWbTitles: Set<string>;
  excludedEvalTitles: Set<string>;
  excludedEvalQuestionIds: Set<string>;
  legacyAcademyMainWbTitles: Set<string>;
  legacyAcademyMainWbQuestionIds: Set<string>;
  lineageInfo: SupersededLineageInfo;
}

const CACHE_TTL_MS = 3 * 60 * 1000;

const EXCLUDED_EVAL_EXAM_RE = /(?:중간|분기)\s*(?:평가|테스트)/i;
const DRAFT_BOOK_TITLE_RE =
  /개정\s*초안|개정판\s*초안|단원\s*초안|원고\s*배치|\(\s*(?:\d{4,8}\s*)?초안\s*\)|\[\s*(?:\d{4,8}\s*)?초안\s*\]/i;

const NON_MAIN_OR_WB_KEYWORDS_RE =
  /(?:추가\s*문제|추가\s*문항|_추가|추가_|쌍둥이|TWIN|유사|SIMILAR|파생|문제은행|주간\s*테스트|중간\s*테스트|분기\s*테스트|단원\s*테스트|단원\s*평가|분기\s*평가|중간\s*평가|입학\s*테스트|진단\s*평가|테스트|평가|보충|클리닉|프린트|모의고사|기출)/i;
const EXTRA_OR_EVAL_OR_DERIV_BOOK_RE =
  /(?:추가\s*문제|추가\s*문항|_추가|추가_|쌍둥이|TWIN|유사|SIMILAR|파생|문제은행|주간\s*테스트|중간\s*테스트|분기\s*테스트|단원\s*테스트|단원\s*평가|분기\s*평가|중간\s*평가|입학\s*테스트|진단\s*평가|테스트|평가)/i;
const LEGACY_ACADEMY_LOGICA_RE = /(?:로지카|LOGICA)/i;
const LEGACY_ACADEMY_CANONICAL_RE = /^[EMH]\|(?:PRO|MAX|CORE)\|/i;
const DERIVED_TYPES_SET = new Set([
  "DERIVED",
  "AI_GENERATED",
  "파생",
  "TWIN",
  "쌍둥이",
  "SIMILAR",
  "유사",
]);

function isExcludedEvalExamText(...values: unknown[]): boolean {
  for (const v of values) {
    if (!v) continue;
    const s = String(v).normalize("NFC").trim();
    if (s && EXCLUDED_EVAL_EXAM_RE.test(s)) return true;
  }
  return false;
}

function isExcludedEvalExamQuestion(
  row: Record<string, any> | null | undefined,
  excludedEvalQuestionIds: Set<string>
): boolean {
  if (!row) return false;
  const qidLower = String(row.question_id || "")
    .trim()
    .replace(/_added_\d+$/, "")
    .toLowerCase();
  if (qidLower && excludedEvalQuestionIds.has(qidLower)) return true;
  if (
    isExcludedEvalExamText(
      row.book_name,
      row.source_book_name,
      row.pdf_source
    )
  ) {
    return true;
  }
  const tags = row.raw_source_tags;
  if (tags && typeof tags === "object" && !Array.isArray(tags)) {
    const gfBook = (tags as any)?.generated_from?.book_name;
    if (gfBook && isExcludedEvalExamText(gfBook)) return true;
  }
  return false;
}

function isDraftBookRowOrTitle(rawTitle: unknown, editionStatus?: unknown): boolean {
  if (String(editionStatus || "").trim().toUpperCase() === "DRAFT") return true;
  const title = String(rawTitle || "").normalize("NFC").trim();
  if (!title) return false;
  return DRAFT_BOOK_TITLE_RE.test(title) || isDraftEditionBookName(title);
}

/**
 * 기존 학원(로지카 학원: 초등로지카 PRO/MAX, 중등로지카 코어 등)의 '출간/구판 주교재(본교재)' 및 '워크북' 여부 판별
 * - 전자칠판 가로 재배치용 개정 초안(edition_status='DRAFT' 또는 '(개정 초안)' 표기)은 작업 대상이므로 제외하지 않음!
 * - 추가문제·쌍둥이·유사·파생 묶음 및 시중/출판사 교재도 제외 대상이 아님
 */
function isLegacyAcademyMainOrWorkbookTitle(
  rawTitle: unknown,
  canonicalKey?: unknown,
  editionStatus?: unknown
): boolean {
  const title = String(rawTitle || "").normalize("NFC").trim();
  const ck = String(canonicalKey || "").normalize("NFC").trim();
  if (!title && !ck) return false;
  if (isDraftBookRowOrTitle(title, editionStatus)) return false;
  const isLogicaSeries =
    LEGACY_ACADEMY_LOGICA_RE.test(title) || LEGACY_ACADEMY_CANONICAL_RE.test(ck);
  if (!isLogicaSeries) return false;
  if (title && EXTRA_OR_EVAL_OR_DERIV_BOOK_RE.test(title)) return false;
  return true;
}

function isLegacyAcademyMainOrWorkbookQuestion(
  row: Record<string, any>,
  legacyAcademyMainWbTitles: Set<string>,
  legacyAcademyMainWbQuestionIds: Set<string>,
  draftBookTitles: Set<string>,
  draftPlacedQidsAll: Set<string>
): boolean {
  if (!row) return false;
  const qidLower = String(row.question_id || "")
    .trim()
    .replace(/_added_\d+$/, "")
    .toLowerCase();

  // 전자칠판 가로 재배치 개정 초안(DRAFT) 교재에 현재 유효 수록된 문항은 LINK_EXISTING 재사용 문항이라도 항상 노출 허용
  if (qidLower && draftPlacedQidsAll.has(qidLower)) {
    return false;
  }

  const bn = String(row.book_name || "").normalize("NFC").trim();
  const sb = String(row.source_book_name || "").normalize("NFC").trim();
  const pdf = String(row.pdf_source || "").normalize("NFC").trim();

  if (
    (bn && (draftBookTitles.has(bn) || isDraftBookRowOrTitle(bn))) ||
    (!bn && sb && (draftBookTitles.has(sb) || isDraftBookRowOrTitle(sb)))
  ) {
    return false;
  }

  const deriv = String(row.derivation_type || row.problem_type || "")
    .trim()
    .toUpperCase();
  const qNum = String(row.question_number || "").trim();
  const isExplicitDerived =
    DERIVED_TYPES_SET.has(deriv) || /-(?:TWIN|SIMILAR|T|S)\d+$/i.test(qNum);

  if (!isExplicitDerived && qidLower && legacyAcademyMainWbQuestionIds.has(qidLower)) {
    return true;
  }

  if (isExplicitDerived) {
    return false;
  }

  if (bn && (legacyAcademyMainWbTitles.has(bn) || isLegacyAcademyMainOrWorkbookTitle(bn))) {
    return true;
  }
  if (!bn && sb && (legacyAcademyMainWbTitles.has(sb) || isLegacyAcademyMainOrWorkbookTitle(sb))) {
    return true;
  }
  if (
    bn &&
    sb &&
    (legacyAcademyMainWbTitles.has(sb) || isLegacyAcademyMainOrWorkbookTitle(sb)) &&
    !EXTRA_OR_EVAL_OR_DERIV_BOOK_RE.test(bn) &&
    !draftBookTitles.has(bn) &&
    !isDraftBookRowOrTitle(bn)
  ) {
    return true;
  }
  if (!bn && !sb && pdf && isLegacyAcademyMainOrWorkbookTitle(pdf)) {
    return true;
  }
  return false;
}

/**
 * 워크벤치 전역 문항 제외 판정 (집계 및 분류 소속 문항 공통)
 * - 숨김 / 입학테스트·진단평가 / 중간평가·분기평가 / 대체된 구버전 / 초안 재반영 시 탈락한 고아 초안 문항 / 기존 학원 주교재·워크북 제외
 * - 현재 작업 중인 개정 초안(DRAFT) 교재의 유효 수록 문항은 포함
 */
function shouldExcludeQuestionFromWorkbench(
  row: Record<string, any> | null | undefined,
  cache: Pick<
    WorkbenchMasterCache,
    | "publishedBookTitles"
    | "draftBookTitles"
    | "draftPlacedQidsAll"
    | "draftPlacedByTitle"
    | "excludedEvalQuestionIds"
    | "legacyAcademyMainWbTitles"
    | "legacyAcademyMainWbQuestionIds"
  >,
  lineageInfo: SupersededLineageInfo
): boolean {
  if (!row || row.is_hidden === true || row.is_hidden === "Y" || row.is_hidden === "true") {
    return true;
  }
  if (isConfidentialQuestionObj(row)) return true;
  if (isExcludedEvalExamQuestion(row, cache.excludedEvalQuestionIds)) return true;

  const qidLower = String(row.question_id || "")
    .trim()
    .replace(/_added_\d+$/, "")
    .toLowerCase();
  if (!qidLower) return true;

  const isActivelyPlacedInDraft = cache.draftPlacedQidsAll.has(qidLower);
  if (!isActivelyPlacedInDraft && lineageInfo.publishedSupersededIds.has(qidLower)) {
    return true;
  }

  // 초안(DRAFT) 전용 교재 묶음 소속인데 현재 textbook_question 수록에서 빠진 고아(이전 배치 잔재) 문항은 배제
  const bn = String(row.book_name || "").normalize("NFC").trim();
  const sb = String(row.source_book_name || "").normalize("NFC").trim();
  const bundle = resolveCanonicalBookBundle(row) || bn || sb;
  if (
    bundle &&
    cache.draftBookTitles.has(bundle) &&
    !cache.publishedBookTitles.has(bundle)
  ) {
    const placedForDraft = cache.draftPlacedByTitle.get(bundle);
    if (
      placedForDraft &&
      placedForDraft.size > 0 &&
      !placedForDraft.has(qidLower) &&
      !isActivelyPlacedInDraft
    ) {
      return true;
    }
  }

  if (
    isLegacyAcademyMainOrWorkbookQuestion(
      row,
      cache.legacyAcademyMainWbTitles,
      cache.legacyAcademyMainWbQuestionIds,
      cache.draftBookTitles,
      cache.draftPlacedQidsAll
    )
  ) {
    return true;
  }

  return false;
}

function getGlobalCacheHolder(): {
  cache: WorkbenchMasterCache | null;
  inflight: Promise<WorkbenchMasterCache> | null;
} {
  const g = globalThis as unknown as {
    __logicaTaxonomyWorkbenchCache?: {
      cache: WorkbenchMasterCache | null;
      inflight: Promise<WorkbenchMasterCache> | null;
    };
  };
  if (!g.__logicaTaxonomyWorkbenchCache) {
    g.__logicaTaxonomyWorkbenchCache = { cache: null, inflight: null };
  }
  return g.__logicaTaxonomyWorkbenchCache;
}

function invalidateAllServerTaxonomyCaches() {
  invalidateServerTaxonomyMasterCache();
  const holder = getGlobalCacheHolder();
  holder.cache = null;
  holder.inflight = null;
  try {
    invalidateEditorialServerCache();
  } catch {}
  try {
    const g = globalThis as unknown as {
      __logicaTaxTwinIdx?: { cache: unknown; inflight: unknown };
    };
    if (g.__logicaTaxTwinIdx) {
      g.__logicaTaxTwinIdx.cache = null;
    }
  } catch {}
}

function sanitizeCode(raw: unknown): string {
  if (!raw) return "";
  const s = String(raw).trim();
  if (!s) return "";
  const upper = s.toUpperCase();
  if (["NULL", "UNDEFINED", "NONE", "미분류", "-"].includes(upper)) return "";
  return upper;
}

function normalizeTitleKey(raw: unknown): string {
  return String(raw || "")
    .normalize("NFC")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function inferGradeCodeFromCurrCode(codeRaw: unknown): string | null {
  const code = sanitizeCode(codeRaw);
  if (!code || code.startsWith("THK-")) return null;
  const em = code.match(/^E([1-6])/);
  if (em) return `E${em[1]}`;
  const mm = code.match(/^M([1-3])/);
  if (mm) return `M${mm[1]}`;
  const hm = code.match(/^H([1-3])/);
  if (hm) return `H${hm[1]}`;
  if (/^H[0A-Z]/.test(code)) return "H1";
  return null;
}

function inferGradeCodeFromRow(row: Record<string, any>): string | null {
  const byCode =
    inferGradeCodeFromCurrCode(row.taxonomy_id) ||
    inferGradeCodeFromCurrCode(row.item_id) ||
    inferGradeCodeFromCurrCode(row.sub_taxonomy_id);
  if (byCode) return byCode;

  const tg = String(row.target_grade_code || "").trim().toUpperCase();
  if (/^[EMH][1-6]$/.test(tg)) return tg;

  const bookText = `${row.book_name || ""} ${row.source_book_name || ""}`.normalize("NFC");
  const hm = bookText.match(/고(?:등|교)?\s*([1-3])/);
  if (hm) return `H${hm[1]}`;
  const mm789 = bookText.match(/(?:중등|중학|MAKE\s*UP|로지카|LOGICA).*?([789])\s*-\s*[1-4]/i);
  if (mm789) return `M${Number(mm789[1]) - 6}`;
  const mm = bookText.match(/중(?:등|학)?\s*([1-3])/);
  if (mm) return `M${mm[1]}`;
  const em =
    bookText.match(/초(?:등)?\s*([1-6])/) ||
    bookText.match(/(?:로지카|LOGICA)\s*(?:PRO|MAX|코어|CORE)?\s*([1-6])\s*-\s*[1-4]/i);
  if (em) return `E${em[1]}`;
  return null;
}

function classifyQuestionSourceKind(
  row: Record<string, any>,
  mainOrWbTitles: Set<string>
): "MAIN" | "WORKBOOK" | "DERIVED" | "OTHER" {
  const deriv = String(row.derivation_type || row.problem_type || "").trim().toUpperCase();
  if (DERIVED_TYPES_SET.has(deriv)) return "DERIVED";
  const qNum = String(row.question_number || "").trim();
  if (/-(?:TWIN|SIMILAR|T|S)\d+$/i.test(qNum)) return "DERIVED";

  const bn = String(row.book_name || "").normalize("NFC").trim();
  const sb = String(row.source_book_name || "").normalize("NFC").trim();
  const combined = `${bn} ${sb}`.trim();

  if (/(?:문제은행\s*\((?:파생|학원)\)|쌍둥이|TWIN|유사|SIMILAR)/i.test(combined)) {
    return "DERIVED";
  }
  if (/(?:워크북|WORKBOOK)/i.test(combined) && !NON_MAIN_OR_WB_KEYWORDS_RE.test(combined)) {
    return "WORKBOOK";
  }
  if (
    (bn && mainOrWbTitles.has(bn)) ||
    (sb && mainOrWbTitles.has(sb)) ||
    (!NON_MAIN_OR_WB_KEYWORDS_RE.test(combined) && Boolean(bn || sb))
  ) {
    return /(?:워크북|WORKBOOK)/i.test(combined) ? "WORKBOOK" : "MAIN";
  }
  return "OTHER";
}

async function fetchLightQuestionsSharded(
  db: SupabaseClient,
  cols: string,
  maxConcurrency = 3
): Promise<Record<string, any>[]> {
  const shards: Array<[string | null, string | null]> = [
    [null, "20000000-0000-0000-0000-000000000000"],
    ["20000000-0000-0000-0000-000000000000", "40000000-0000-0000-0000-000000000000"],
    ["40000000-0000-0000-0000-000000000000", "60000000-0000-0000-0000-000000000000"],
    ["60000000-0000-0000-0000-000000000000", "80000000-0000-0000-0000-000000000000"],
    ["80000000-0000-0000-0000-000000000000", "a0000000-0000-0000-0000-000000000000"],
    ["a0000000-0000-0000-0000-000000000000", "c0000000-0000-0000-0000-000000000000"],
    ["c0000000-0000-0000-0000-000000000000", "e0000000-0000-0000-0000-000000000000"],
    ["e0000000-0000-0000-0000-000000000000", null],
  ];

  // 동시 DB 커넥션 폭주(53300: too many clients already) 방지를 위해 최대 3개 워커 풀로 제한
  const shardResults: Record<string, any>[][] = new Array(shards.length).fill([]);
  let nextShardIdx = 0;
  const workerCount = Math.max(1, Math.min(maxConcurrency, shards.length));

  const workers = Array.from({ length: workerCount }, async () => {
    while (nextShardIdx < shards.length) {
      const idx = nextShardIdx++;
      const [lo, hi] = shards[idx];
      const arr: Record<string, any>[] = [];
      let cursor: string | null = null;
      while (true) {
        let rows: Record<string, any>[] | null = null;
        for (let attempt = 1; attempt <= 3; attempt++) {
          let q = db
            .from("question_db")
            .select(cols)
            .order("question_id", { ascending: true })
            .limit(1000);
          if (cursor !== null) q = q.gt("question_id", cursor);
          else if (lo !== null) q = q.gte("question_id", lo);
          if (hi !== null) q = q.lt("question_id", hi);
          const { data, error } = await q;
          if (!error) {
            rows = (data || []) as unknown as Record<string, any>[];
            break;
          }
          if (attempt < 3) {
            await new Promise((r) => setTimeout(r, 150 * attempt));
          }
        }
        if (!rows || rows.length === 0) break;
        arr.push(...rows);
        if (rows.length < 1000) break;
        cursor = String(rows[rows.length - 1]?.question_id || "");
        if (!cursor) break;
      }
      shardResults[idx] = arr;
    }
  });

  await Promise.all(workers);
  return shardResults.flat();
}

async function getOrBuildWorkbenchMasterCache(
  db: SupabaseClient,
  forceRefresh = false
): Promise<WorkbenchMasterCache> {
  const holder = getGlobalCacheHolder();
  if (!forceRefresh && holder.cache && Date.now() - holder.cache.builtAt < CACHE_TTL_MS) {
    return holder.cache;
  }
  if (!forceRefresh && holder.inflight) {
    return holder.inflight;
  }

  holder.inflight = (async () => {
    try {
      const sampleRes = await db.from("question_db").select("*").limit(1);
      const qdbColumns = new Set<string>();
      if (sampleRes.data?.[0] && typeof sampleRes.data[0] === "object") {
        for (const k of Object.keys(sampleRes.data[0])) qdbColumns.add(k);
      }

      const desiredLightCols = [
        "question_id",
        "taxonomy_id",
        "item_id",
        "thk_taxonomy_id",
        "derivation_type",
        "problem_type",
        "question_number",
        "book_name",
        "source_book_name",
        "pdf_source",
        "is_hidden",
      ];
      const lightCols =
        qdbColumns.size > 0
          ? desiredLightCols.filter((c) => qdbColumns.has(c)).join(", ")
          : "question_id, taxonomy_id, derivation_type, book_name, source_book_name, is_hidden";

      // 1단계: 경량 메타 테이블 먼저 조회 (피크 커넥션 분산)
      const [masterSnap, tbRes, batchRes, lineageInfo] = await Promise.all([
        getServerTaxonomyMaster({ db, forceRefresh }),
        db
          .from("textbook")
          .select(
            "book_id, title, book_type, edition_status, canonical_key, is_archived, created_at"
          )
          .order("created_at", { ascending: false })
          .limit(2500),
        Promise.resolve(
          db
            .from("ingest_batch")
            .select("target_book_id, created_at")
            .not("target_book_id", "is", null)
            .order("created_at", { ascending: false })
            .limit(400)
        ).catch(() => ({ data: [] as any[] })),
        fetchSupersededLineageInfo(db),
      ]);

      // 2단계: question_db 경량 컬럼 3-워커 샤드 스캔
      const lightQuestions = await fetchLightQuestionsSharded(db, lightCols, 3);

      const categories: WorkbenchCategoryRow[] = [];
      const catByUpper = new Map<string, WorkbenchCategoryRow>();
      for (const r of masterSnap.categories) {
        const row: WorkbenchCategoryRow = {
          category_id: r.category_id,
          curriculum_version: r.curriculum_version,
          depth1: r.depth1,
          depth2: r.depth2,
          depth3: r.depth3,
          depth4: r.depth4,
          depth5: r.depth5,
          depth6: r.depth6,
          depth7: r.depth7,
          full_path: r.full_path,
        };
        categories.push(row);
        catByUpper.set(r.category_id.toUpperCase(), row);
      }

      const items: WorkbenchItemRow[] = [];
      const itemByUpper = new Map<string, WorkbenchItemRow>();
      const itemsByCatUpper = new Map<string, WorkbenchItemRow[]>();
      for (const r of masterSnap.items) {
        const row: WorkbenchItemRow = {
          item_id: r.item_id,
          category_id: r.category_id,
          depth6: r.depth6,
          depth8: r.depth8,
          type: r.type,
        };
        items.push(row);
        itemByUpper.set(r.item_id.toUpperCase(), row);
        const cUpper = r.category_id.toUpperCase();
        const arr = itemsByCatUpper.get(cUpper);
        if (arr) arr.push(row);
        else itemsByCatUpper.set(cUpper, [row]);
      }

      const thinking: WorkbenchThinkingRow[] = [];
      const thkByUpper = new Map<string, WorkbenchThinkingRow>();
      for (const t of masterSnap.thinking) {
        const row: WorkbenchThinkingRow = {
          category_id: t.category_id,
          depth1: t.depth1,
          depth2: t.depth2,
          depth3: t.depth3,
          full_path: t.full_path,
          sort_order: t.sort_order,
          is_active: t.is_active,
        };
        thinking.push(row);
        thkByUpper.set(t.category_id.toUpperCase(), row);
      }

      const latestBatchTimeByBookId = new Map<string, number>();
      for (const bt of (batchRes as any)?.data || []) {
        const tbid = bt?.target_book_id ? String(bt.target_book_id).trim() : "";
        if (!tbid || latestBatchTimeByBookId.has(tbid)) continue;
        const ts = bt?.created_at ? new Date(bt.created_at).getTime() : 0;
        if (Number.isFinite(ts) && ts > 0) {
          latestBatchTimeByBookId.set(tbid, ts);
        }
      }

      const publishedBookTitles = new Set<string>();
      const draftBookTitles = new Set<string>();
      const draftTitleBestTs = new Map<string, number>();
      const draftBookIdToTitle = new Map<string, string>();
      const mainOrWbTitles = new Set<string>();
      const excludedEvalTitles = new Set<string>();
      const excludedEvalBookIds: string[] = [];
      const legacyAcademyMainWbTitles = new Set<string>();
      const legacyAcademyBookIds: string[] = [];

      for (const tb of tbRes.data || []) {
        const title = String(tb?.title || "").normalize("NFC").trim();
        const ck = String((tb as any)?.canonical_key || "").normalize("NFC").trim();
        const bid = tb?.book_id ? String(tb.book_id).trim() : "";
        const status = String(tb?.edition_status || "").trim().toUpperCase();

        if (isConfidentialExamText(title) || isExcludedEvalExamText(title, ck)) {
          if (title) excludedEvalTitles.add(title);
          if (bid) excludedEvalBookIds.push(bid);
          continue;
        }

        const isDraft = isDraftBookRowOrTitle(title, status);
        if (isDraft) {
          if (title) {
            draftBookTitles.add(title);
            if (!NON_MAIN_OR_WB_KEYWORDS_RE.test(title)) {
              mainOrWbTitles.add(title);
            }
            const tbTs = (tb as any)?.created_at
              ? new Date((tb as any).created_at).getTime()
              : 0;
            const btTs = bid ? latestBatchTimeByBookId.get(bid) || 0 : 0;
            const bestTs = Math.max(
              Number.isFinite(tbTs) ? tbTs : 0,
              btTs,
              draftTitleBestTs.get(title) || 0
            );
            draftTitleBestTs.set(title, bestTs);
          }
          if (bid && title) draftBookIdToTitle.set(bid, title);
          continue;
        }

        if (isLegacyAcademyMainOrWorkbookTitle(title, ck, status)) {
          if (title) legacyAcademyMainWbTitles.add(title);
          if (bid) legacyAcademyBookIds.push(bid);
          continue;
        }

        if (!title) continue;
        publishedBookTitles.add(title);
        if (!NON_MAIN_OR_WB_KEYWORDS_RE.test(title)) {
          mainOrWbTitles.add(title);
        }
      }

      const collectPlacementsForBookIds = async (
        bookIds: string[],
        onRow: (bookId: string, qidLower: string) => void
      ) => {
        if (bookIds.length === 0) return;
        const uniqueBookIds = Array.from(new Set(bookIds));
        const bookChunks: string[][] = [];
        for (let i = 0; i < uniqueBookIds.length; i += 15) {
          bookChunks.push(uniqueBookIds.slice(i, i + 15));
        }
        let chunkIdx = 0;
        const workers = Array.from(
          { length: Math.min(2, bookChunks.length) },
          async () => {
            while (chunkIdx < bookChunks.length) {
              const chunk = bookChunks[chunkIdx++];
              let lastTqId: string | number | null = null;
              while (true) {
                let q = db
                  .from("textbook_question")
                  .select("tq_id, book_id, question_id")
                  .in("book_id", chunk)
                  .not("question_id", "is", null)
                  .order("tq_id", { ascending: true })
                  .limit(1000);
                if (lastTqId !== null) q = q.gt("tq_id", lastTqId);
                const { data: tqRows, error: tqErr } = await q;
                if (tqErr || !tqRows || tqRows.length === 0) break;
                for (const r of tqRows) {
                  if (r?.question_id && r?.book_id) {
                    onRow(
                      String(r.book_id).trim(),
                      String(r.question_id).trim().toLowerCase()
                    );
                  }
                }
                if (tqRows.length < 1000) break;
                const nextCursor = tqRows[tqRows.length - 1]?.tq_id;
                if (!nextCursor || nextCursor === lastTqId) break;
                lastTqId = nextCursor;
              }
            }
          }
        );
        await Promise.all(workers);
      };

      const draftPlacedQidsAll = new Set<string>();
      const draftPlacedByTitle = new Map<string, Set<string>>();
      const excludedEvalQuestionIds = new Set<string>();
      const legacyAcademyMainWbQuestionIds = new Set<string>();

      // 3×4=12개 동시 textbook_question 쿼리가 몰리지 않도록 그룹별 순차(그룹 내 최대 2워커) 실행
      await collectPlacementsForBookIds(
        Array.from(draftBookIdToTitle.keys()),
        (bid, qidLower) => {
          draftPlacedQidsAll.add(qidLower);
          const t = draftBookIdToTitle.get(bid);
          if (t) {
            let set = draftPlacedByTitle.get(t);
            if (!set) {
              set = new Set<string>();
              draftPlacedByTitle.set(t, set);
            }
            set.add(qidLower);
          }
        }
      );
      await collectPlacementsForBookIds(excludedEvalBookIds, (_bid, qidLower) => {
        excludedEvalQuestionIds.add(qidLower);
      });
      await collectPlacementsForBookIds(legacyAcademyBookIds, (_bid, qidLower) => {
        legacyAcademyMainWbQuestionIds.add(qidLower);
      });

      // 개정 초안(DRAFT) 교재에서 LINK_EXISTING 으로 재사용 중인 문항은 기존 학원 교재 제외 집합에서 면제
      draftPlacedQidsAll.forEach((qidLower) => {
        legacyAcademyMainWbQuestionIds.delete(qidLower);
      });

      const countsByCurrLeaf: Record<string, NodeCountEntry> = {};
      const countsByCurrCat: Record<string, NodeCountEntry> = {};
      const countsByThk: Record<string, NodeCountEntry> = {};

      const bump = (map: Record<string, NodeCountEntry>, key: string, isMainOrWb: boolean) => {
        if (!key) return;
        let entry = map[key];
        if (!entry) {
          entry = { main: 0, total: 0 };
          map[key] = entry;
        }
        entry.total += 1;
        if (isMainOrWb) entry.main += 1;
      };

      const exclusionCtx = {
        publishedBookTitles,
        draftBookTitles,
        draftPlacedQidsAll,
        draftPlacedByTitle,
        excludedEvalQuestionIds,
        legacyAcademyMainWbTitles,
        legacyAcademyMainWbQuestionIds,
      };

      const discoveredQdbBooks = new Set<string>();

      for (const q of lightQuestions) {
        if (shouldExcludeQuestionFromWorkbench(q, exclusionCtx, lineageInfo)) {
          continue;
        }

        const bundleName =
          resolveCanonicalBookBundle(q) ||
          String(q.book_name || q.source_book_name || "").normalize("NFC").trim();
        if (
          bundleName &&
          !isConfidentialExamText(bundleName) &&
          !isExcludedEvalExamText(bundleName) &&
          !excludedEvalTitles.has(bundleName) &&
          !(
            !draftBookTitles.has(bundleName) &&
            (legacyAcademyMainWbTitles.has(bundleName) ||
              isLegacyAcademyMainOrWorkbookTitle(bundleName))
          )
        ) {
          discoveredQdbBooks.add(bundleName);
          if (isDraftBookRowOrTitle(bundleName) && !publishedBookTitles.has(bundleName)) {
            draftBookTitles.add(bundleName);
          }
        }

        const srcKind = classifyQuestionSourceKind(q, mainOrWbTitles);
        const isMainOrWb = srcKind === "MAIN" || srcKind === "WORKBOOK";

        const rawItem = sanitizeCode(q.item_id);
        const rawTax = sanitizeCode(q.taxonomy_id);
        const primaryCode = rawItem && itemByUpper.has(rawItem) ? rawItem : rawTax || rawItem;

        if (primaryCode && !primaryCode.startsWith("THK-")) {
          const matchedItem = itemByUpper.get(primaryCode);
          if (matchedItem) {
            bump(countsByCurrLeaf, matchedItem.item_id.toUpperCase(), isMainOrWb);
            bump(countsByCurrCat, matchedItem.category_id.toUpperCase(), isMainOrWb);
          } else if (catByUpper.has(primaryCode)) {
            bump(countsByCurrCat, primaryCode, isMainOrWb);
          } else {
            bump(countsByCurrLeaf, primaryCode, isMainOrWb);
            const parts = primaryCode.split("-");
            for (let cut = parts.length - 1; cut >= 3; cut--) {
              const candCat = parts.slice(0, cut).join("-");
              if (catByUpper.has(candCat)) {
                bump(countsByCurrCat, candCat, isMainOrWb);
                break;
              }
            }
          }
        }

        const thkCode =
          sanitizeCode(q.thk_taxonomy_id) ||
          (rawTax.startsWith("THK-") ? rawTax : "");
        if (thkCode) {
          bump(countsByThk, thkCode, isMainOrWb);
        }
      }

      const orderedDraftBookTitles = Array.from(draftBookTitles).sort((a, b) => {
        const tsDiff = (draftTitleBestTs.get(b) || 0) - (draftTitleBestTs.get(a) || 0);
        if (tsDiff !== 0) return tsDiff;
        return a.localeCompare(b, "ko", { numeric: true });
      });

      const allWorkbookSet = new Set<string>([
        ...orderedDraftBookTitles,
        ...Array.from(publishedBookTitles),
        ...Array.from(discoveredQdbBooks),
      ]);
      const availableWorkbooks = Array.from(allWorkbookSet)
        .filter(
          (t) =>
            t &&
            !isConfidentialExamText(t) &&
            !isExcludedEvalExamText(t) &&
            !excludedEvalTitles.has(t) &&
            !(
              !draftBookTitles.has(t) &&
              (legacyAcademyMainWbTitles.has(t) || isLegacyAcademyMainOrWorkbookTitle(t))
            )
        )
        .sort((a, b) => {
          const aDraft = draftBookTitles.has(a) ? 0 : 1;
          const bDraft = draftBookTitles.has(b) ? 0 : 1;
          if (aDraft !== bDraft) return aDraft - bDraft;
          if (aDraft === 0) {
            const tsDiff = (draftTitleBestTs.get(b) || 0) - (draftTitleBestTs.get(a) || 0);
            if (tsDiff !== 0) return tsDiff;
          }
          return a.localeCompare(b, "ko", { numeric: true });
        });

      const built: WorkbenchMasterCache = {
        builtAt: Date.now(),
        taxonomyVersion: masterSnap.version,
        hasTypeColumnOnItem: masterSnap.hasTypeColumnOnItem,
        hasCurriculumVersionOnCategory: masterSnap.hasCurriculumVersionOnCategory,
        qdbColumns,
        categories,
        catByUpper,
        items,
        itemByUpper,
        itemsByCatUpper,
        thinking,
        thkByUpper,
        countsByCurrLeaf,
        countsByCurrCat,
        countsByThk,
        publishedBookTitles,
        draftBookTitles,
        orderedDraftBookTitles,
        draftPlacedQidsAll,
        draftPlacedByTitle,
        availableWorkbooks,
        mainOrWbTitles,
        excludedEvalTitles,
        excludedEvalQuestionIds,
        legacyAcademyMainWbTitles,
        legacyAcademyMainWbQuestionIds,
        lineageInfo,
      };
      holder.cache = built;
      return built;
    } finally {
      holder.inflight = null;
    }
  })();

  return holder.inflight;
}

/**
 * public.math_ontology_node 테이블이 존재하는 환경일 경우 신규·수정 분류 노드를 자동 Upsert 합니다.
 */
async function syncMathOntologyNodeBestEffort(
  db: SupabaseClient,
  payload: {
    node_id: string;
    domain_track: "CURRICULUM" | "THINKING";
    depth1: string;
    depth2: string;
    title: string;
    full_path: string;
    min_grade_code?: string | null;
  }
) {
  try {
    const row: Record<string, any> = {
      node_id: payload.node_id,
      domain_track: payload.domain_track,
      depth1: payload.depth1 || null,
      depth2: payload.depth2 || null,
      title: payload.title,
      full_path: payload.full_path,
      is_active: true,
      updated_at: new Date().toISOString(),
    };
    if (payload.min_grade_code && /^[EM][1-6]$/.test(payload.min_grade_code)) {
      row.min_grade_code = payload.min_grade_code;
    }
    await db.from("math_ontology_node").upsert([row], { onConflict: "node_id" });
  } catch {
    // math_ontology_node 미생성 또는 grade_guardrail_policy 미시드 환경 무시
  }
}

/**
 * raw_source_tags 가 기존 배열(["[유사] ..."]) 형태이거나 객체 형태일 때 모두 기존 필드를 보존하면서 패치를 병합합니다.
 */
function mergeRawSourceTags(
  existingRaw: unknown,
  patch: Record<string, any>
): Record<string, any> {
  let base: Record<string, any> = {};
  let parsed: any = existingRaw;
  if (typeof existingRaw === "string") {
    const trimmed = existingRaw.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        parsed = existingRaw;
      }
    }
  }
  if (Array.isArray(parsed)) {
    base = { similar_tags: parsed };
  } else if (parsed && typeof parsed === "object") {
    base = { ...parsed };
  } else if (typeof parsed === "string" && parsed.trim() && parsed.trim() !== "null") {
    base = { legacy_tag: parsed.trim() };
  }

  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete base[k];
    else base[k] = v;
  }
  return base;
}

/**
 * image_url 이 비어 있는 본교재 수록 문항의 경우 textbook_question.raw_metadata 에서 이미지를 경량 복원합니다.
 */
async function hydrateMemberImagesServer(
  db: SupabaseClient,
  rows: Record<string, any>[]
): Promise<void> {
  const needHydration = rows.filter(
    (r) => r?.question_id && (!r.image_url || String(r.image_url).trim() === "")
  );
  if (needHydration.length === 0) return;

  const ids = needHydration.map((r) => String(r.question_id).trim());
  const byQid = new Map<string, Record<string, any>>();
  for (let i = 0; i < ids.length; i += 150) {
    const chunk = ids.slice(i, i + 150);
    const { data } = await db
      .from("textbook_question")
      .select("question_id, raw_metadata")
      .in("question_id", chunk);
    for (const tq of data || []) {
      const qid = String(tq?.question_id || "").trim();
      if (!qid || byQid.has(qid)) continue;
      let rm: any = tq.raw_metadata;
      if (typeof rm === "string") {
        try {
          rm = JSON.parse(rm);
        } catch {
          rm = null;
        }
      }
      if (rm && typeof rm === "object" && !rm._dropped_images && !rm.image_deleted) {
        const img1 = rm.image_url || rm.imageUrl;
        if (typeof img1 === "string" && img1.trim()) {
          byQid.set(qid, rm);
        }
      }
    }
  }

  for (const r of needHydration) {
    const rm = byQid.get(String(r.question_id).trim());
    if (!rm) continue;
    r.image_url = String(rm.image_url || rm.imageUrl || "").trim() || null;
    if (!r.image_2_url && !rm.image_2_deleted) {
      const img2 = rm.image_2_url || rm.image2Url;
      if (typeof img2 === "string" && img2.trim()) r.image_2_url = img2.trim();
    }
    if (!r.image_box && rm.image_box) r.image_box = rm.image_box;
    if (!r.image_2_box && rm.image_2_box) r.image_2_box = rm.image_2_box;
  }
}

async function applyTaxonomyMoveBatch(params: {
  actor: QuestionMutationActor;
  cache: WorkbenchMasterCache;
  questionIds: string[];
  axis: "curriculum" | "thinking";
  targetCode: string | null;
  markCurated: boolean;
  syncDerived?: boolean;
  extraNote?: string;
}): Promise<
  | {
      ok: true;
      updatedCount: number;
      syncedDerivedCount: number;
      resolvedPatch: Record<string, any>;
      undoSnapshots: Array<{
        questionId: string;
        taxonomy_id: string | null;
        item_id: string | null;
        taxonomy_name: string | null;
        thk_taxonomy_id: string | null;
        thk_taxonomy_name: string | null;
        target_grade_code: string | null;
        raw_source_tags: any;
      }>;
    }
  | { ok: false; status: number; error: string }
> {
  const {
    actor,
    cache,
    questionIds,
    axis,
    targetCode,
    markCurated,
    syncDerived = true,
    extraNote,
  } = params;
  const cleanIds = Array.from(
    new Set((questionIds || []).map((id) => String(id || "").trim()).filter(Boolean))
  );
  if (cleanIds.length === 0) {
    return { ok: false, status: 400, error: "이동할 대상 문항이 없습니다." };
  }

  const basePatch: Record<string, any> = {};
  const tqPatch: Record<string, any> = {};
  let actionLabel = "분류 변경";

  if (axis === "curriculum") {
    const upperTarget = sanitizeCode(targetCode);
    if (!upperTarget) {
      return { ok: false, status: 400, error: "이동할 교과 분류 코드를 선택해 주세요." };
    }
    const hitItem = cache.itemByUpper.get(upperTarget);
    const hitCat = hitItem
      ? cache.catByUpper.get(hitItem.category_id.toUpperCase())
      : cache.catByUpper.get(upperTarget);

    if (!hitItem && !hitCat) {
      return {
        ok: false,
        status: 404,
        error: `분류표에서 '${targetCode}' 코드를 찾을 수 없습니다.`,
      };
    }

    const canonicalTaxId = hitItem ? hitItem.item_id : hitCat!.category_id;
    const canonicalItemId = hitItem ? hitItem.item_id : null;
    const leafLabel = String(
      (hitItem && (hitItem.depth8 || hitItem.depth6)) ||
        (hitCat && (hitCat.depth7 || hitCat.depth6 || hitCat.depth5)) ||
        canonicalTaxId
    )
      .trim()
      .slice(0, 100);

    basePatch.taxonomy_id = canonicalTaxId;
    if (cache.qdbColumns.size === 0 || cache.qdbColumns.has("item_id")) {
      basePatch.item_id = canonicalItemId;
    }
    basePatch.taxonomy_name = leafLabel;

    const gradeCode = inferGradeCodeFromCurrCode(canonicalTaxId);
    if (gradeCode && cache.qdbColumns.has("target_grade_code")) {
      basePatch.target_grade_code = gradeCode;
    }

    tqPatch.taxonomy_id = canonicalTaxId;
    tqPatch.taxonomy_name = leafLabel;
    actionLabel = `교과 분류 이동 → ${leafLabel} (${canonicalTaxId})`;
  } else {
    const upperThk = sanitizeCode(targetCode);
    if (!upperThk) {
      basePatch.thk_taxonomy_id = null;
      basePatch.thk_taxonomy_name = null;
      tqPatch.thk_taxonomy_id = null;
      tqPatch.thk_taxonomy_name = null;
      actionLabel = "사고력(THK) 분류 해제 (순수 교과 문항)";
    } else {
      const hitThk = cache.thkByUpper.get(upperThk);
      if (!hitThk) {
        return {
          ok: false,
          status: 404,
          error: `사고력 분류표에서 '${targetCode}' 코드를 찾을 수 없습니다.`,
        };
      }
      const leafName = String(hitThk.depth3 || hitThk.full_path || hitThk.category_id)
        .trim()
        .slice(0, 100);
      basePatch.thk_taxonomy_id = hitThk.category_id;
      basePatch.thk_taxonomy_name = leafName;
      tqPatch.thk_taxonomy_id = hitThk.category_id;
      tqPatch.thk_taxonomy_name = leafName;
      actionLabel = `사고력 분류 이동 → ${leafName} (${hitThk.category_id})`;
    }
  }

  // 기존 문항 스냅샷 조회 (Undo 복원 및 raw_source_tags 안전 병합용)
  const explicitIdSet = new Set(cleanIds);
  const beforeMap = new Map<string, Record<string, any>>();
  for (let i = 0; i < cleanIds.length; i += 150) {
    const chunk = cleanIds.slice(i, i + 150);
    const { data, error } = await actor.db
      .from("question_db")
      .select("*")
      .in("question_id", chunk);
    if (error) {
      return { ok: false, status: 500, error: `문항 조회 실패: ${error.message}` };
    }
    for (const row of data || []) {
      if (row?.question_id) beforeMap.set(String(row.question_id).trim(), row);
    }
  }

  // source_question_id 로 연결된 파생 복제·AI 쌍둥이/유사 문항 자동 탐색 (원본 분류 이동 시 동반 동기화 + Ctrl+Z 동시 복원)
  const derivedSyncIds: string[] = [];
  if (
    syncDerived &&
    (cache.qdbColumns.size === 0 || cache.qdbColumns.has("source_question_id"))
  ) {
    for (let i = 0; i < cleanIds.length; i += 150) {
      const chunk = cleanIds.slice(i, i + 150);
      const { data: dRows, error: dErr } = await actor.db
        .from("question_db")
        .select("*")
        .in("source_question_id", chunk);
      if (dErr) {
        // 마이그레이션 적용 전 환경에서는 파생 자동 동기화만 조용히 생략
        break;
      }
      for (const dRow of dRows || []) {
        if (!dRow?.question_id) continue;
        if (dRow.is_hidden === true || dRow.is_hidden === "Y" || dRow.is_hidden === "true") {
          continue;
        }
        if (isConfidentialQuestionObj(dRow)) continue;
        const dId = String(dRow.question_id).trim();
        if (!dId || explicitIdSet.has(dId) || beforeMap.has(dId)) continue;
        beforeMap.set(dId, dRow);
        derivedSyncIds.push(dId);
      }
    }
  }

  const allTargetIds = [...cleanIds, ...derivedSyncIds];

  const undoSnapshots: Array<{
    questionId: string;
    taxonomy_id: string | null;
    item_id: string | null;
    taxonomy_name: string | null;
    thk_taxonomy_id: string | null;
    thk_taxonomy_name: string | null;
    target_grade_code: string | null;
    raw_source_tags: any;
  }> = [];

  const nowIso = new Date().toISOString();
  let updatedCount = 0;
  let syncedDerivedCount = 0;

  for (const qid of allTargetIds) {
    const beforeRow = beforeMap.get(qid);
    if (!beforeRow) continue;
    const isExplicitTarget = explicitIdSet.has(qid);

    undoSnapshots.push({
      questionId: qid,
      taxonomy_id: beforeRow.taxonomy_id ?? null,
      item_id: beforeRow.item_id ?? null,
      taxonomy_name: beforeRow.taxonomy_name ?? null,
      thk_taxonomy_id: beforeRow.thk_taxonomy_id ?? null,
      thk_taxonomy_name: beforeRow.thk_taxonomy_name ?? null,
      target_grade_code: beforeRow.target_grade_code ?? null,
      raw_source_tags: beforeRow.raw_source_tags ?? null,
    });

    const perRowPatch: Record<string, any> = { ...basePatch };
    if (isExplicitTarget) {
      // 명시적으로 새 분류로 이동한 문항은 보류(재분류 후보) 상태를 자동 해소하며, markCurated 시 확정 도장도 함께 기록
      const hadHold =
        beforeRow.raw_source_tags &&
        typeof beforeRow.raw_source_tags === "object" &&
        !Array.isArray(beforeRow.raw_source_tags) &&
        Boolean((beforeRow.raw_source_tags as any)?.taxonomy_hold?.held);
      if (markCurated || hadHold) {
        perRowPatch.raw_source_tags = mergeRawSourceTags(beforeRow.raw_source_tags, {
          ...(markCurated
            ? {
                taxonomy_curated: {
                  curated: true,
                  at: nowIso,
                  by: actor.name,
                },
              }
            : {}),
          taxonomy_hold: undefined,
        });
      }
    }

    const updRes = await executeAuditedQuestionUpdate({
      actor,
      questionId: qid,
      updateData: perRowPatch,
      textbookUpdateData: { taxonomy_id: tqPatch.taxonomy_id },
      sourceScreen: "/taxonomy-workbench",
      sourceLabel: "분류 정밀 워크벤치",
      changeKind: "TAXONOMY_EDIT",
      actionLabel: isExplicitTarget ? actionLabel : `${actionLabel} (출처 원본 연동 동기화)`,
      extraNote,
    });

    if (!updRes.ok) {
      return { ok: false, status: updRes.status, error: updRes.error };
    }

    // textbook_question 의 확장 분류 컬럼(taxonomy_name, thk_taxonomy_id, thk_taxonomy_name) 추가 동기화 (컬럼 미존재 환경 안전 폴백)
    try {
      const extTqPatch: Record<string, any> = {};
      if (Object.prototype.hasOwnProperty.call(tqPatch, "taxonomy_id")) {
        extTqPatch.taxonomy_id = tqPatch.taxonomy_id;
        extTqPatch.taxonomy_name = tqPatch.taxonomy_name;
      }
      if (Object.prototype.hasOwnProperty.call(tqPatch, "thk_taxonomy_id")) {
        extTqPatch.thk_taxonomy_id = tqPatch.thk_taxonomy_id;
        extTqPatch.thk_taxonomy_name = tqPatch.thk_taxonomy_name;
      }
      if (Object.keys(extTqPatch).length > 0) {
        const { error: tqExtErr } = await actor.db
          .from("textbook_question")
          .update(extTqPatch)
          .eq("question_id", qid);
        if (tqExtErr && Object.prototype.hasOwnProperty.call(tqPatch, "taxonomy_id")) {
          await actor.db
            .from("textbook_question")
            .update({ taxonomy_id: tqPatch.taxonomy_id })
            .eq("question_id", qid);
        }
      }
    } catch {}

    updatedCount += 1;
    if (!isExplicitTarget) {
      syncedDerivedCount += 1;
    }
  }

  // 카운트 캐시는 다음 조회 시 최신 반영되도록 무효화
  invalidateAllServerTaxonomyCaches();

  return {
    ok: true,
    updatedCount,
    syncedDerivedCount,
    resolvedPatch: {
      ...basePatch,
      ...(markCurated
        ? {
            taxonomy_curated: {
              curated: true,
              at: nowIso,
              by: actor.name,
            },
          }
        : {}),
    },
    undoSnapshots,
  };
}

// ============================================================================
// GET: 부트스트랩(분류표 + 문항 수 집계) 및 특정 분류 소속 전체 문항 조회
// ============================================================================
export async function GET(req: NextRequest) {
  const authRes = await authenticateQuestionActor(req);
  if (!authRes.ok) {
    return NextResponse.json(
      { success: false, error: authRes.error },
      { status: authRes.status }
    );
  }
  if (!authRes.actor.isStrictSuperAdmin) {
    return NextResponse.json(
      {
        success: false,
        error: "⛔ 분류 정밀 확정 워크벤치는 최고관리자(SUPER_ADMIN) 전용 도구입니다.",
      },
      { status: 403 }
    );
  }

  const { searchParams } = new URL(req.url);
  const action = String(searchParams.get("action") || "bootstrap").trim();
  const db = authRes.actor.db;

  try {
    if (action === "bootstrap") {
      const forceRefresh = searchParams.get("refresh") === "1";
      const cache = await getOrBuildWorkbenchMasterCache(db, forceRefresh);
      const lineageInfo = cache.lineageInfo;
      const heldProbe = await db
        .from("question_db")
        .select(
          "question_id, book_name, source_book_name, pdf_source, derivation_type, problem_type, question_number, is_hidden, raw_source_tags"
        )
        .contains("raw_source_tags", JSON.stringify({ taxonomy_hold: { held: true } }))
        .limit(1000);

      const heldIds: string[] = [];
      for (const hr of heldProbe.data || []) {
        if (shouldExcludeQuestionFromWorkbench(hr, cache, lineageInfo)) continue;
        const qid = String(hr?.question_id || "").trim();
        if (qid) heldIds.push(qid);
      }

      return NextResponse.json({
        success: true,
        actor: {
          name: authRes.actor.name,
          role: authRes.actor.roleUpper,
          isSuperAdmin: authRes.actor.isStrictSuperAdmin,
          canEdit: authRes.perms.edit,
        },
        taxonomyVersion: cache.taxonomyVersion,
        categories: cache.categories,
        items: cache.items,
        thinking: cache.thinking,
        workbooks: cache.availableWorkbooks,
        draftBookTitles: cache.orderedDraftBookTitles,
        excludedBookTitles: Array.from(
          new Set([...cache.legacyAcademyMainWbTitles, ...cache.excludedEvalTitles])
        ),
        heldCount: heldIds.length,
        heldIds,
        counts: {
          byCurrLeaf: cache.countsByCurrLeaf,
          byCurrCat: cache.countsByCurrCat,
          byThk: cache.countsByThk,
        },
      });
    }

    if (action === "held_questions") {
      const cache = await getOrBuildWorkbenchMasterCache(db, false);
      const lineageInfo = cache.lineageInfo;
      const heldRes = await db
        .from("question_db")
        .select("*")
        .contains("raw_source_tags", JSON.stringify({ taxonomy_hold: { held: true } }))
        .order("updated_at", { ascending: false })
        .limit(1000);

      if (heldRes.error) {
        return NextResponse.json(
          { success: false, error: heldRes.error.message },
          { status: 500 }
        );
      }

      const validHeld: Record<string, any>[] = [];
      for (const row of heldRes.data || []) {
        if (shouldExcludeQuestionFromWorkbench(row, cache, lineageInfo)) continue;
        validHeld.push({ ...row });
      }

      // 수록(textbook_question) 위치 및 ingest 고해상도 크롭 이미지 보강
      const heldIds = validHeld
        .map((q) => String(q.question_id || "").trim())
        .filter(Boolean);
      if (heldIds.length > 0) {
        const tqByQidLower = new Map<string, Record<string, any>>();
        for (let i = 0; i < heldIds.length; i += 150) {
          const chunk = heldIds.slice(i, i + 150);
          const { data: tqRows } = await db
            .from("textbook_question")
            .select(
              "question_id, page_number, question_number, sub_num, sub_sub_num, sort_order, raw_metadata"
            )
            .in("question_id", chunk);
          for (const pl of tqRows || []) {
            if (!pl?.question_id) continue;
            const k = String(pl.question_id).trim().toLowerCase();
            // ingest 이미지가 있는 배치를 우선 채택
            const prev = tqByQidLower.get(k);
            const hasIngest =
              pl.raw_metadata &&
              typeof pl.raw_metadata === "object" &&
              typeof (pl.raw_metadata as any).image_url === "string" &&
              String((pl.raw_metadata as any).image_url).includes("ingest/");
            if (!prev || hasIngest) {
              tqByQidLower.set(k, pl);
            }
          }
        }

        for (const q of validHeld) {
          const pl = tqByQidLower.get(String(q.question_id || "").trim().toLowerCase());
          if (!pl) continue;
          if (Number(pl.sort_order) > 0) q._tq_sort_order = Number(pl.sort_order);
          if (Number(pl.page_number) > 0) q._tq_page_number = Number(pl.page_number);
          if (pl.question_number != null) q._tq_question_number = pl.question_number;
          if (pl.sub_num != null) q._tq_sub_num = pl.sub_num;
          if (pl.sub_sub_num != null) q._tq_sub_sub_num = pl.sub_sub_num;
          const rm =
            pl.raw_metadata && typeof pl.raw_metadata === "object" && !Array.isArray(pl.raw_metadata)
              ? pl.raw_metadata
              : null;
          if (
            rm &&
            !rm._dropped_images &&
            !rm.image_deleted &&
            typeof rm.image_url === "string" &&
            rm.image_url.trim().includes("ingest/") &&
            !String(q.image_url || "").includes("ingest/")
          ) {
            q.image_url = rm.image_url.trim();
            if (!rm.image_2_deleted && typeof rm.image_2_url === "string") {
              q.image_2_url = rm.image_2_url.trim() || null;
            }
            if (rm.image_box) q.image_box = rm.image_box;
            if (rm.image_2_box) q.image_2_box = rm.image_2_box;
          }
        }
      }

      await hydrateMemberImagesServer(db, validHeld);

      // 가장 최근에 보류(재분류 후보)로 담은 순서대로 정렬
      validHeld.sort((a, b) => {
        const getHoldTs = (r: Record<string, any>): number => {
          const tags = r.raw_source_tags;
          const at =
            tags && typeof tags === "object" && !Array.isArray(tags)
              ? (tags as any)?.taxonomy_hold?.at
              : null;
          const ts = at ? new Date(at).getTime() : 0;
          return Number.isFinite(ts) ? ts : 0;
        };
        const diff = getHoldTs(b) - getHoldTs(a);
        if (diff !== 0) return diff;
        const ba = String(a.book_name || a.source_book_name || "");
        const bb = String(b.book_name || b.source_book_name || "");
        return ba.localeCompare(bb, "ko", { numeric: true });
      });

      return NextResponse.json({
        success: true,
        questions: validHeld,
        heldCount: validHeld.length,
      });
    }

    if (action === "book_questions") {
      const cleanBook = String(searchParams.get("book") || "")
        .normalize("NFC")
        .trim();
      if (!cleanBook) {
        return NextResponse.json(
          { success: false, error: "조회할 교재명이 비어 있습니다." },
          { status: 400 }
        );
      }
      if (isConfidentialExamText(cleanBook) || isExcludedEvalExamText(cleanBook)) {
        return NextResponse.json(
          {
            success: false,
            error: "⛔ 입학테스트·진단평가·중간평가·분기평가는 분류 정밀 워크벤치에서 노출되지 않습니다.",
          },
          { status: 403 }
        );
      }

      const [cache, tbRes] = await Promise.all([
        getOrBuildWorkbenchMasterCache(db, false),
        db
          .from("textbook")
          .select("book_id, title, edition_status, canonical_key, created_at")
          .eq("title", cleanBook)
          .order("created_at", { ascending: false }),
      ]);
      const lineageInfo = cache.lineageInfo;

      const tbRows = tbRes.data || [];
      const draftTbRows = tbRows.filter((t: any) =>
        isDraftBookRowOrTitle(cleanBook, t?.edition_status)
      );
      const isDraftTarget =
        draftTbRows.length > 0 ||
        cache.draftBookTitles.has(cleanBook) ||
        isDraftBookRowOrTitle(cleanBook);

      if (
        !isDraftTarget &&
        (cache.legacyAcademyMainWbTitles.has(cleanBook) ||
          isLegacyAcademyMainOrWorkbookTitle(cleanBook))
      ) {
        return NextResponse.json(
          {
            success: false,
            error: "⛔ 기존 학원의 주교재 및 워크북은 분류 정밀 워크벤치에서 노출되지 않습니다.",
          },
          { status: 403 }
        );
      }

      const targetTbRows = draftTbRows.length > 0 ? draftTbRows : tbRows;
      const bookIds = targetTbRows
        .map((t: any) => (t?.book_id ? String(t.book_id).trim() : ""))
        .filter(Boolean);

      const placementsByQid = new Map<string, Record<string, any>>();
      if (bookIds.length > 0) {
        let fromPl = 0;
        while (true) {
          const { data: plRows } = await db
            .from("textbook_question")
            .select(
              "question_id, page_number, question_number, sub_num, sub_sub_num, sort_order, corner_name, raw_metadata"
            )
            .in("book_id", bookIds)
            .range(fromPl, fromPl + 999);
          if (plRows && plRows.length > 0) {
            for (const pl of plRows) {
              if (pl?.question_id) {
                placementsByQid.set(String(pl.question_id).trim().toLowerCase(), pl);
              }
            }
          }
          if (!plRows || plRows.length < 1000) break;
          fromPl += 1000;
        }
      }

      const applyPlacement = (q: Record<string, any>) => {
        const pl = placementsByQid.get(String(q?.question_id || "").trim().toLowerCase());
        if (!pl) return;
        if (Number(pl.sort_order) > 0) q._tq_sort_order = Number(pl.sort_order);
        if (Number(pl.page_number) > 0) q._tq_page_number = Number(pl.page_number);
        if (pl.question_number != null) q._tq_question_number = pl.question_number;
        if (pl.sub_num != null) q._tq_sub_num = pl.sub_num;
        if (pl.sub_sub_num != null) q._tq_sub_sub_num = pl.sub_sub_num;
        const rm =
          pl.raw_metadata && typeof pl.raw_metadata === "object" && !Array.isArray(pl.raw_metadata)
            ? pl.raw_metadata
            : null;
        if (
          rm &&
          !rm._dropped_images &&
          !rm.image_deleted &&
          typeof rm.image_url === "string" &&
          rm.image_url.trim().includes("ingest/") &&
          !String(q.image_url || "").includes("ingest/")
        ) {
          q.image_url = rm.image_url.trim();
          if (!rm.image_2_deleted && typeof rm.image_2_url === "string") {
            q.image_2_url = rm.image_2_url.trim() || null;
          }
          if (rm.image_box) q.image_box = rm.image_box;
          if (rm.image_2_box) q.image_2_box = rm.image_2_box;
        }
      };

      const byQidLower = new Map<string, Record<string, any>>();
      const placedIds = Array.from(placementsByQid.values())
        .map((pl) => String(pl?.question_id || "").trim())
        .filter(Boolean);

      for (let i = 0; i < placedIds.length; i += 150) {
        const chunk = placedIds.slice(i, i + 150);
        const { data: qRows } = await db
          .from("question_db")
          .select("*")
          .in("question_id", chunk);
        for (const q of qRows || []) {
          if (!q?.question_id || q.is_hidden === true || q.is_hidden === "Y" || q.is_hidden === "true") {
            continue;
          }
          if (isConfidentialQuestionObj(q)) continue;
          if (isExcludedEvalExamQuestion(q, cache.excludedEvalQuestionIds)) continue;
          const k = String(q.question_id).trim().toLowerCase();
          const copy = { ...q };
          applyPlacement(copy);
          byQidLower.set(k, copy);
        }
      }

      // 원고 인제스트로 수록(textbook_question)이 관리되는 초안(DRAFT) 교재는 textbook_question 만 정본으로 삼아 고아 문항 혼입 방지
      const isManagedDraft = isDraftTarget && placementsByQid.size > 0;
      if (!isManagedDraft) {
        const fetchByCol = async (col: "book_name" | "source_book_name") => {
          const out: Record<string, any>[] = [];
          let from = 0;
          while (true) {
            const { data } = await db
              .from("question_db")
              .select("*")
              .eq(col, cleanBook)
              .range(from, from + 999);
            if (data && data.length > 0) out.push(...data);
            if (!data || data.length < 1000) break;
            from += 1000;
          }
          return out;
        };

        let directRows = await fetchByCol("book_name");
        if (directRows.length === 0) {
          directRows = await fetchByCol("source_book_name");
        }
        for (const q of directRows) {
          if (!q?.question_id) continue;
          const k = String(q.question_id).trim().toLowerCase();
          if (byQidLower.has(k)) continue;
          if (!placementsByQid.has(k) && shouldExcludeQuestionFromWorkbench(q, cache, lineageInfo)) {
            continue;
          }
          const copy = { ...q };
          applyPlacement(copy);
          byQidLower.set(k, copy);
        }
      }

      const placedSet = new Set<string>(Array.from(placementsByQid.keys()));
      const filtered = filterLatestQuestionsForBook(Array.from(byQidLower.values()), {
        targetBook: cleanBook,
        placedQidSet: placedSet,
        isManagedDraft,
        supersededIds: isDraftTarget ? null : lineageInfo.publishedSupersededIds,
      });

      await hydrateMemberImagesServer(db, filtered.latestRows);
      const sorted = sortQuestionsList(filtered.latestRows);

      return NextResponse.json({
        success: true,
        book: cleanBook,
        isDraft: isDraftTarget,
        questions: sorted,
      });
    }

    if (action === "category_members") {
      const axis =
        searchParams.get("axis") === "thinking" ? "thinking" : "curriculum";
      const rawCode = sanitizeCode(searchParams.get("code"));
      const includeChildren = searchParams.get("includeChildren") === "1";
      const limit = Math.min(
        400,
        Math.max(20, parseInt(String(searchParams.get("limit") || "240"), 10) || 240)
      );

      if (!rawCode) {
        return NextResponse.json({ success: true, members: [], totalFetched: 0 });
      }

      const cache = await getOrBuildWorkbenchMasterCache(db, false);
      const lineageInfo = cache.lineageInfo;

      const selectCols = [
        "question_id",
        "origin_question_id",
        "source_question_id",
        "book_name",
        "source_book_name",
        "pdf_source",
        "final_printed_page",
        "detected_page_num",
        "question_number",
        "sub_num",
        "sub_sub_num",
        "difficulty",
        "solving_probability",
        "problem_type",
        "derivation_type",
        "taxonomy_id",
        "item_id",
        "taxonomy_name",
        "sub_taxonomy_id",
        "thk_taxonomy_id",
        "thk_taxonomy_name",
        "target_grade_code",
        "question",
        "question_2",
        "options",
        "answer",
        "step_1_concept",
        "image_url",
        "image_2_url",
        "image_box",
        "image_2_box",
        "raw_source_tags",
        "is_hidden",
      ]
        .filter((c) => cache.qdbColumns.size === 0 || cache.qdbColumns.has(c))
        .join(", ");

      const hasItemCol =
        cache.qdbColumns.size === 0 || cache.qdbColumns.has("item_id");
      const hasThkCol =
        cache.qdbColumns.size === 0 || cache.qdbColumns.has("thk_taxonomy_id");

      const queries: Array<PromiseLike<{ data: any[] | null; error?: any }>> = [];

      if (axis === "thinking") {
        if (hasThkCol) {
          queries.push(
            db
              .from("question_db")
              .select(selectCols)
              .eq("thk_taxonomy_id", rawCode)
              .limit(limit * 2)
          );
        }
        queries.push(
          db
            .from("question_db")
            .select(selectCols)
            .eq("taxonomy_id", rawCode)
            .limit(120)
        );
      } else {
        const targetCodes = new Set<string>([rawCode]);
        if (includeChildren && cache.catByUpper.has(rawCode)) {
          const children = cache.itemsByCatUpper.get(rawCode) || [];
          for (const ch of children) targetCodes.add(ch.item_id.toUpperCase());
        }
        const codeList = Array.from(targetCodes);

        // 주의: .or("taxonomy_id.in...,item_id.in...") 대신 개별 B-Tree 인덱스 쿼리를 병렬 실행해 Seq Scan 방지
        queries.push(
          db
            .from("question_db")
            .select(selectCols)
            .in("taxonomy_id", codeList)
            .limit(limit * 2)
        );
        if (hasItemCol) {
          queries.push(
            db
              .from("question_db")
              .select(selectCols)
              .in("item_id", codeList)
              .limit(limit * 2)
          );
        }
      }

      const results = await Promise.all(queries);

      const deduped = new Map<string, Record<string, any>>();
      for (const res of results) {
        if (res.error || !Array.isArray(res.data)) continue;
        for (const row of res.data) {
          if (shouldExcludeQuestionFromWorkbench(row, cache, lineageInfo)) {
            continue;
          }
          const qid = String(row.question_id || "").trim();
          if (!qid) continue;

          // item_id 가 다른 세부유형으로 이미 확정되어 있는데 과거 taxonomy_id 만 남아 걸린 행은 정확도를 위해 제외
          if (axis === "curriculum" && !includeChildren && cache.itemByUpper.has(rawCode)) {
            const rItem = sanitizeCode(row.item_id);
            const rTax = sanitizeCode(row.taxonomy_id);
            const effectiveLeaf = rItem && cache.itemByUpper.has(rItem) ? rItem : rTax;
            if (effectiveLeaf && effectiveLeaf !== rawCode) continue;
          }

          if (!deduped.has(qid)) {
            deduped.set(qid, {
              ...row,
              _sourceKind: classifyQuestionSourceKind(row, cache.mainOrWbTitles),
              _gradeCode: inferGradeCodeFromRow(row),
            });
          }
        }
      }

      // 본교재·워크북 원본이 앞쪽에 오도록 우선 정렬한 뒤 교재명·페이지·번호 순 정렬
      const allValid = Array.from(deduped.values());
      const mainOrWbRows = allValid.filter(
        (r) => r._sourceKind === "MAIN" || r._sourceKind === "WORKBOOK"
      );
      const otherRows = allValid.filter(
        (r) => r._sourceKind !== "MAIN" && r._sourceKind !== "WORKBOOK"
      );

      const sortByBookAndLocator = (list: Record<string, any>[]) => {
        const byBook = new Map<string, Record<string, any>[]>();
        for (const r of list) {
          const bk = String(r.book_name || r.source_book_name || "기타").normalize("NFC").trim();
          const arr = byBook.get(bk);
          if (arr) arr.push(r);
          else byBook.set(bk, [r]);
        }
        const sortedBooks = Array.from(byBook.keys()).sort((a, b) =>
          a.localeCompare(b, "ko", { numeric: true })
        );
        const merged: Record<string, any>[] = [];
        for (const bk of sortedBooks) {
          merged.push(...sortQuestionsList(byBook.get(bk) || []));
        }
        return merged;
      };

      const ordered = [
        ...sortByBookAndLocator(mainOrWbRows),
        ...sortByBookAndLocator(otherRows),
      ].slice(0, limit);

      await hydrateMemberImagesServer(db, ordered);

      return NextResponse.json({
        success: true,
        members: ordered,
        totalValid: allValid.length,
        mainOrWbCount: mainOrWbRows.length,
        derivedOrOtherCount: otherRows.length,
      });
    }

    return NextResponse.json(
      { success: false, error: `지원하지 않는 조회 액션입니다: ${action}` },
      { status: 400 }
    );
  } catch (err: any) {
    console.error("[taxonomy-workbench GET] 오류:", err);
    return NextResponse.json(
      {
        success: false,
        error: err?.message || "분류 워크벤치 데이터를 불러오는 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}

// ============================================================================
// POST: 문항 분류 이동 · 확정 도장 · 실행취소 · 신규 분류 신설 · 분류명 변경 · 빈 분류 삭제
// ============================================================================
export async function POST(req: NextRequest) {
  const authRes = await authenticateQuestionActor(req);
  if (!authRes.ok) {
    return NextResponse.json(
      { success: false, error: authRes.error },
      { status: authRes.status }
    );
  }
  if (!authRes.actor.isStrictSuperAdmin) {
    return NextResponse.json(
      {
        success: false,
        error: "⛔ 분류 정밀 확정 워크벤치는 최고관리자(SUPER_ADMIN) 전용 도구입니다.",
      },
      { status: 403 }
    );
  }

  let body: Record<string, any> = {};
  try {
    body = (await req.json()) || {};
  } catch {
    return NextResponse.json(
      { success: false, error: "잘못된 JSON 요청입니다." },
      { status: 400 }
    );
  }

  const action = String(body.action || "").trim();
  const { actor } = authRes;
  const db = actor.db;

  try {
    // 1) 문항 단건·다건 분류 이동
    if (action === "move_questions") {
      const cache = await getOrBuildWorkbenchMasterCache(db, false);
      const axis = body.axis === "thinking" ? "thinking" : "curriculum";
      const questionIds: string[] = Array.isArray(body.questionIds)
        ? body.questionIds
        : body.questionId
          ? [body.questionId]
          : [];
      const targetCode =
        body.targetCode === null || body.targetCode === undefined
          ? null
          : String(body.targetCode).trim();
      const markCurated = body.markCurated !== false;
      const syncDerived = body.syncDerived !== false;

      const moveRes = await applyTaxonomyMoveBatch({
        actor,
        cache,
        questionIds,
        axis,
        targetCode,
        markCurated,
        syncDerived,
        extraNote: typeof body.note === "string" ? body.note.trim() : undefined,
      });

      if (!moveRes.ok) {
        return NextResponse.json(
          { success: false, error: moveRes.error },
          { status: moveRes.status }
        );
      }

      return NextResponse.json({
        success: true,
        updatedCount: moveRes.updatedCount,
        syncedDerivedCount: moveRes.syncedDerivedCount,
        resolvedPatch: moveRes.resolvedPatch,
        undoSnapshots: moveRes.undoSnapshots,
      });
    }

    // 2) 현재 분류 확정 도장 (분류 코드 변경 없이 '검수 완료' 상태만 기록/해제)
    if (action === "mark_curated") {
      const questionIds: string[] = Array.isArray(body.questionIds)
        ? body.questionIds
        : body.questionId
          ? [body.questionId]
          : [];
      const cleanIds = Array.from(
        new Set(questionIds.map((id) => String(id || "").trim()).filter(Boolean))
      );
      const curated = body.curated !== false;
      if (cleanIds.length === 0) {
        return NextResponse.json(
          { success: false, error: "확정 처리할 문항 ID가 없습니다." },
          { status: 400 }
        );
      }

      const { data: rows, error: fetchErr } = await db
        .from("question_db")
        .select("*")
        .in("question_id", cleanIds);
      if (fetchErr) {
        return NextResponse.json(
          { success: false, error: fetchErr.message },
          { status: 500 }
        );
      }

      const nowIso = new Date().toISOString();
      const curatedObj = curated
        ? { curated: true, at: nowIso, by: actor.name }
        : undefined;

      for (const row of rows || []) {
        const nextTags = mergeRawSourceTags(row.raw_source_tags, {
          taxonomy_curated: curatedObj,
          // 분류를 확정하면 기존 보류(재분류 후보) 상태는 자동 해제
          ...(curated ? { taxonomy_hold: undefined } : {}),
        });
        const patchRes = await applyInPlaceQuestionDbPatch({
          db,
          questionId: String(row.question_id),
          beforeRow: row,
          updateData: { raw_source_tags: nextTags },
        });
        if (!patchRes.ok) {
          return NextResponse.json(
            { success: false, error: patchRes.error },
            { status: 500 }
          );
        }
      }

      return NextResponse.json({
        success: true,
        curated,
        curatedMeta: curatedObj || null,
        updatedCount: (rows || []).length,
      });
    }

    // 2-2) 재분류 후보 보류(담기) · 보류 해제 토글
    if (action === "toggle_hold") {
      const questionIds: string[] = Array.isArray(body.questionIds)
        ? body.questionIds
        : body.questionId
          ? [body.questionId]
          : [];
      const cleanIds = Array.from(
        new Set(questionIds.map((id) => String(id || "").trim()).filter(Boolean))
      );
      const held = body.held !== false;
      const axis = body.axis === "thinking" ? "thinking" : "curriculum";
      const source = typeof body.source === "string" ? body.source.trim() : "focus";
      const reason =
        typeof body.reason === "string" && body.reason.trim()
          ? body.reason.trim().slice(0, 120)
          : undefined;

      if (cleanIds.length === 0) {
        return NextResponse.json(
          { success: false, error: "보류 처리할 문항 ID가 없습니다." },
          { status: 400 }
        );
      }

      const { data: rows, error: fetchErr } = await db
        .from("question_db")
        .select("*")
        .in("question_id", cleanIds);
      if (fetchErr) {
        return NextResponse.json(
          { success: false, error: fetchErr.message },
          { status: 500 }
        );
      }

      const nowIso = new Date().toISOString();
      const holdObj = held
        ? {
            held: true,
            at: nowIso,
            by: actor.name,
            axis,
            source,
            ...(reason ? { reason } : {}),
          }
        : undefined;

      for (const row of rows || []) {
        const nextTags = mergeRawSourceTags(row.raw_source_tags, {
          taxonomy_hold: holdObj,
          // 재분류 후보로 보류할 때는 기존 확정 도장을 해제하여 상태 충돌 방지
          ...(held ? { taxonomy_curated: undefined } : {}),
        });
        const patchRes = await applyInPlaceQuestionDbPatch({
          db,
          questionId: String(row.question_id),
          beforeRow: row,
          updateData: { raw_source_tags: nextTags },
        });
        if (!patchRes.ok) {
          return NextResponse.json(
            { success: false, error: patchRes.error },
            { status: 500 }
          );
        }
      }

      return NextResponse.json({
        success: true,
        held,
        holdMeta: holdObj || null,
        updatedIds: cleanIds,
        updatedCount: (rows || []).length,
      });
    }

    // 3) 실행 취소 (Ctrl+Z Undo 복원)
    if (action === "undo_move") {
      const snapshots: any[] = Array.isArray(body.snapshots) ? body.snapshots : [];
      if (snapshots.length === 0) {
        return NextResponse.json(
          { success: false, error: "원복할 스냅샷 정보가 없습니다." },
          { status: 400 }
        );
      }
      const cache = await getOrBuildWorkbenchMasterCache(db, false);
      const hasItemCol =
        cache.qdbColumns.size === 0 || cache.qdbColumns.has("item_id");
      const hasGradeCol = cache.qdbColumns.has("target_grade_code");

      let restored = 0;
      for (const snap of snapshots) {
        const qid = String(snap?.questionId || "").trim();
        if (!qid) continue;
        const restorePatch: Record<string, any> = {
          taxonomy_id: snap.taxonomy_id ?? null,
          taxonomy_name: snap.taxonomy_name ?? null,
          thk_taxonomy_id: snap.thk_taxonomy_id ?? null,
          thk_taxonomy_name: snap.thk_taxonomy_name ?? null,
        };
        if (hasItemCol) restorePatch.item_id = snap.item_id ?? null;
        if (hasGradeCol && snap.target_grade_code !== undefined) {
          restorePatch.target_grade_code = snap.target_grade_code ?? null;
        }
        if (snap.raw_source_tags !== undefined) {
          restorePatch.raw_source_tags = snap.raw_source_tags;
        }

        const res = await executeAuditedQuestionUpdate({
          actor,
          questionId: qid,
          updateData: restorePatch,
          textbookUpdateData: { taxonomy_id: snap.taxonomy_id ?? null },
          sourceScreen: "/taxonomy-workbench",
          sourceLabel: "분류 정밀 워크벤치",
          changeKind: "TAXONOMY_EDIT",
          actionLabel: "분류 이동 실행 취소 (원복)",
        });
        if (!res.ok) {
          return NextResponse.json(
            { success: false, error: res.error },
            { status: res.status }
          );
        }

        try {
          await db
            .from("textbook_question")
            .update({
              taxonomy_id: snap.taxonomy_id ?? null,
              taxonomy_name: snap.taxonomy_name ?? null,
              thk_taxonomy_id: snap.thk_taxonomy_id ?? null,
              thk_taxonomy_name: snap.thk_taxonomy_name ?? null,
            })
            .eq("question_id", qid);
        } catch {}

        restored += 1;
      }

      invalidateAllServerTaxonomyCaches();
      return NextResponse.json({ success: true, restoredCount: restored });
    }

    // 4) 무결성 보장 신규 분류 추가 (정식 코드 자동 채번 + 4중 동기화 + 선택 문항 즉시 이동)
    if (action === "create_node") {
      const mode = String(body.mode || "").trim();
      const assignQuestionIds: string[] = Array.isArray(body.assignQuestionIds)
        ? body.assignQuestionIds
        : [];
      const cache = await getOrBuildWorkbenchMasterCache(db, true);

      // 4-A. 기존 대표유형(category_id) 아래에 새 말단 세부유형(depth8 / 초1·2는 depth6) 추가
      if (mode === "curriculum_item") {
        const parentCatUpper = sanitizeCode(body.parentCategoryId);
        const leafTitle = String(body.leafTitle || "").normalize("NFC").trim();
        if (!parentCatUpper || !leafTitle) {
          return NextResponse.json(
            { success: false, error: "상위 분류 코드와 새 세부유형 이름을 모두 입력해 주세요." },
            { status: 400 }
          );
        }
        if (leafTitle.length > 95) {
          return NextResponse.json(
            { success: false, error: "세부유형 이름은 95자 이내로 입력해 주세요." },
            { status: 400 }
          );
        }

        const parentCat = cache.catByUpper.get(parentCatUpper);
        if (!parentCat) {
          return NextResponse.json(
            { success: false, error: `상위 대표유형(${body.parentCategoryId})을 찾을 수 없습니다.` },
            { status: 404 }
          );
        }

        const siblings = cache.itemsByCatUpper.get(parentCatUpper) || [];
        const normNewKey = normalizeTitleKey(leafTitle);
        const dup = siblings.find(
          (s) => normalizeTitleKey(s.depth8 || s.depth6) === normNewKey
        );
        if (dup) {
          return NextResponse.json(
            {
              success: false,
              error: `이미 같은 이름의 세부유형이 존재합니다: [${dup.item_id}] ${dup.depth8 || dup.depth6}`,
            },
            { status: 409 }
          );
        }

        // 정식 채번: {category_id}-{3자리 0패딩} (예: E321-01-02-01-004)
        let maxSeq = 0;
        const prefixUpper = `${parentCat.category_id.toUpperCase()}-`;
        for (const it of cache.items) {
          const iUp = it.item_id.toUpperCase();
          if (iUp.startsWith(prefixUpper)) {
            const tail = iUp.slice(prefixUpper.length);
            const num = parseInt(tail.replace(/\D/g, ""), 10);
            if (Number.isFinite(num) && num > maxSeq) maxSeq = num;
          }
        }
        let nextSeq = maxSeq + 1;
        let newItemId = `${parentCat.category_id}-${String(nextSeq).padStart(3, "0")}`;
        while (cache.itemByUpper.has(newItemId.toUpperCase())) {
          nextSeq += 1;
          newItemId = `${parentCat.category_id}-${String(nextSeq).padStart(3, "0")}`;
        }

        const isE12Style =
          !parentCat.depth6 || /^E[12]\d/i.test(parentCat.category_id);

        const newItemRow: Record<string, any> = {
          item_id: newItemId,
          category_id: parentCat.category_id,
          depth6: isE12Style ? leafTitle : parentCat.depth6 || null,
          depth8: isE12Style ? null : leafTitle,
        };
        if (cache.hasTypeColumnOnItem) {
          newItemRow.type = null;
        }

        const { error: insErr } = await db.from("master_item").insert([newItemRow]);
        if (insErr) {
          return NextResponse.json(
            { success: false, error: `master_item 추가 실패: ${insErr.message}` },
            { status: 500 }
          );
        }

        invalidateAllServerTaxonomyCaches();

        let moveResult: any = null;
        if (assignQuestionIds.length > 0) {
          const refreshedCache = await getOrBuildWorkbenchMasterCache(db, true);
          const mv = await applyTaxonomyMoveBatch({
            actor,
            cache: refreshedCache,
            questionIds: assignQuestionIds,
            axis: "curriculum",
            targetCode: newItemId,
            markCurated: true,
            extraNote: "신규 세부유형 신설 후 즉시 배정",
          });
          if (mv.ok) moveResult = mv;
        }

        return NextResponse.json({
          success: true,
          createdKind: "curriculum_item",
          createdCode: newItemId,
          createdCategory: parentCat,
          createdItem: {
            item_id: newItemId,
            category_id: parentCat.category_id,
            depth6: newItemRow.depth6,
            depth8: newItemRow.depth8,
            type: newItemRow.type ?? null,
          },
          moveResult,
        });
      }

      // 4-B. 같은 소단원 내 새 대표유형(depth7 / 초1·2는 depth5) + 첫 말단 세부유형(-001) 동시 신설
      if (mode === "curriculum_category_and_item") {
        const templateCatUpper = sanitizeCode(body.templateCategoryId);
        const categoryTitle = String(body.categoryTitle || "").normalize("NFC").trim();
        const firstLeafTitle = String(body.firstLeafTitle || categoryTitle)
          .normalize("NFC")
          .trim();
        const overrideDepth6 =
          typeof body.depth6Title === "string" && body.depth6Title.trim()
            ? body.depth6Title.normalize("NFC").trim()
            : null;

        if (!templateCatUpper || !categoryTitle) {
          return NextResponse.json(
            {
              success: false,
              error: "기준 단원(인접 대표유형)과 새 대표유형 이름을 입력해 주세요.",
            },
            { status: 400 }
          );
        }

        const tplCat = cache.catByUpper.get(templateCatUpper);
        if (!tplCat) {
          return NextResponse.json(
            { success: false, error: "기준 상위 단원 정보를 찾을 수 없습니다." },
            { status: 404 }
          );
        }

        const isE12Style = !tplCat.depth6 || /^E[12]\d/i.test(tplCat.category_id);

        // 중복 대표유형 검사
        const normCatKey = normalizeTitleKey(categoryTitle);
        const dupCat = cache.categories.find((c) => {
          if (c.depth1 !== tplCat.depth1 || c.depth2 !== tplCat.depth2 || c.depth3 !== tplCat.depth3 || c.depth4 !== tplCat.depth4) {
            return false;
          }
          if (isE12Style) return normalizeTitleKey(c.depth5) === normCatKey;
          const targetD6 = overrideDepth6 || tplCat.depth6;
          return (
            c.depth5 === tplCat.depth5 &&
            c.depth6 === targetD6 &&
            normalizeTitleKey(c.depth7) === normCatKey
          );
        });
        if (dupCat) {
          return NextResponse.json(
            {
              success: false,
              error: `이미 동일한 대표유형이 존재합니다: [${dupCat.category_id}] ${isE12Style ? dupCat.depth5 : dupCat.depth7}`,
            },
            { status: 409 }
          );
        }

        // category_id 접두어 추출 및 마지막 세그먼트 +1 자동 채번
        const segs = tplCat.category_id.split("-");
        const parentPrefix =
          segs.length >= 2 ? segs.slice(0, -1).join("-") : tplCat.category_id;
        const padLen = Math.max(2, (segs[segs.length - 1] || "01").length);
        let maxCatSeq = 0;
        const catPrefixUpper = `${parentPrefix.toUpperCase()}-`;
        for (const c of cache.categories) {
          const cUp = c.category_id.toUpperCase();
          if (cUp.startsWith(catPrefixUpper)) {
            const rem = cUp.slice(catPrefixUpper.length);
            const firstSeg = rem.split("-")[0] || "";
            const num = parseInt(firstSeg.replace(/\D/g, ""), 10);
            if (Number.isFinite(num) && num > maxCatSeq) maxCatSeq = num;
          }
        }
        let nextCatSeq = maxCatSeq + 1;
        let newCategoryId = `${parentPrefix}-${String(nextCatSeq).padStart(padLen, "0")}`;
        while (cache.catByUpper.has(newCategoryId.toUpperCase())) {
          nextCatSeq += 1;
          newCategoryId = `${parentPrefix}-${String(nextCatSeq).padStart(padLen, "0")}`;
        }

        const nextD5 = isE12Style ? categoryTitle : tplCat.depth5;
        const nextD6 = isE12Style ? "" : overrideDepth6 || tplCat.depth6;
        const nextD7 = isE12Style ? "" : categoryTitle;
        const fullPathParts = [
          tplCat.curriculum_version,
          tplCat.depth1,
          tplCat.depth2,
          tplCat.depth3,
          tplCat.depth4,
          nextD5,
          nextD6,
          nextD7,
        ].filter(Boolean);

        const newCatDbRow: Record<string, any> = {
          category_id: newCategoryId,
          depth1: tplCat.depth1,
          depth2: tplCat.depth2,
          depth3: tplCat.depth3,
          depth4: tplCat.depth4,
          depth5: nextD5 || null,
          depth6: nextD6 || null,
          depth7: nextD7 || null,
          full_path: fullPathParts.join(" > "),
        };
        if (cache.hasCurriculumVersionOnCategory) {
          newCatDbRow.curriculum_version = tplCat.curriculum_version || "2022";
        }

        const { error: catInsErr } = await db
          .from("master_category")
          .insert([newCatDbRow]);
        if (catInsErr) {
          return NextResponse.json(
            { success: false, error: `master_category 추가 실패: ${catInsErr.message}` },
            { status: 500 }
          );
        }

        const newItemId = `${newCategoryId}-001`;
        const newItemDbRow: Record<string, any> = {
          item_id: newItemId,
          category_id: newCategoryId,
          depth6: isE12Style ? firstLeafTitle : nextD6 || null,
          depth8: isE12Style ? null : firstLeafTitle,
        };

        const { error: itemInsErr } = await db
          .from("master_item")
          .insert([newItemDbRow]);
        if (itemInsErr) {
          // 롤백 보호: 첫 말단 생성 실패 시 방금 만든 빈 카테고리도 정리
          await db.from("master_category").delete().eq("category_id", newCategoryId);
          return NextResponse.json(
            { success: false, error: `master_item 추가 실패: ${itemInsErr.message}` },
            { status: 500 }
          );
        }

        await syncMathOntologyNodeBestEffort(db, {
          node_id: newCategoryId,
          domain_track: "CURRICULUM",
          depth1: tplCat.depth1,
          depth2: tplCat.depth2,
          title: nextD7 || nextD6 || nextD5 || newCategoryId,
          full_path: [tplCat.depth1, tplCat.depth2, tplCat.depth3, nextD6, nextD7]
            .filter(Boolean)
            .join(" > "),
          min_grade_code: inferGradeCodeFromCurrCode(newCategoryId),
        });

        invalidateAllServerTaxonomyCaches();

        let moveResult: any = null;
        if (assignQuestionIds.length > 0) {
          const refreshedCache = await getOrBuildWorkbenchMasterCache(db, true);
          const mv = await applyTaxonomyMoveBatch({
            actor,
            cache: refreshedCache,
            questionIds: assignQuestionIds,
            axis: "curriculum",
            targetCode: newItemId,
            markCurated: true,
            extraNote: "신규 대표유형·세부유형 신설 후 즉시 배정",
          });
          if (mv.ok) moveResult = mv;
        }

        return NextResponse.json({
          success: true,
          createdKind: "curriculum_category_and_item",
          createdCategoryId: newCategoryId,
          createdCode: newItemId,
          moveResult,
        });
      }

      // 4-C. 사고력(THK) 신규 소분류(depth3) 또는 새 중분류(depth2)+소분류 추가
      if (mode === "thinking_leaf") {
        const depth1 = String(body.depth1 || "").normalize("NFC").trim();
        const depth2 = String(body.depth2 || "").normalize("NFC").trim();
        const depth3 = String(body.depth3 || "").normalize("NFC").trim();

        if (!depth1 || !depth2 || !depth3) {
          return NextResponse.json(
            {
              success: false,
              error: "사고력 대분류(depth1), 중분류(depth2), 소분류(depth3) 이름을 모두 입력해 주세요.",
            },
            { status: 400 }
          );
        }

        const normD1 = normalizeTitleKey(depth1);
        const normD2 = normalizeTitleKey(depth2);
        const normD3 = normalizeTitleKey(depth3);

        const dupThk = cache.thinking.find(
          (t) =>
            normalizeTitleKey(t.depth1) === normD1 &&
            normalizeTitleKey(t.depth2) === normD2 &&
            normalizeTitleKey(t.depth3) === normD3
        );
        if (dupThk) {
          return NextResponse.json(
            {
              success: false,
              error: `이미 동일한 사고력 분류가 존재합니다: [${dupThk.category_id}] ${dupThk.full_path}`,
            },
            { status: 409 }
          );
        }

        // 대분류(THK-XX) 번호 결정
        const sameD1 = cache.thinking.filter((t) => normalizeTitleKey(t.depth1) === normD1);
        let d1Seg = "";
        if (sameD1.length > 0) {
          d1Seg = sameD1[0].category_id.split("-")[1] || "01";
        } else {
          let maxD1 = 0;
          for (const t of cache.thinking) {
            const n = parseInt(t.category_id.split("-")[1] || "0", 10);
            if (Number.isFinite(n) && n > maxD1) maxD1 = n;
          }
          d1Seg = String(maxD1 + 1).padStart(2, "0");
        }

        // 중분류(THK-XX-YY) 번호 결정
        const sameD2 = sameD1.filter((t) => normalizeTitleKey(t.depth2) === normD2);
        let d2Seg = "";
        if (sameD2.length > 0) {
          d2Seg = sameD2[0].category_id.split("-")[2] || "01";
        } else {
          let maxD2 = 0;
          for (const t of cache.thinking) {
            const parts = t.category_id.split("-");
            if (parts[1] === d1Seg) {
              const n = parseInt(parts[2] || "0", 10);
              if (Number.isFinite(n) && n > maxD2) maxD2 = n;
            }
          }
          d2Seg = String(maxD2 + 1).padStart(2, "0");
        }

        // 소분류(THK-XX-YY-ZZ) 번호 결정
        let maxD3 = 0;
        for (const t of cache.thinking) {
          const parts = t.category_id.split("-");
          if (parts[1] === d1Seg && parts[2] === d2Seg) {
            const n = parseInt(parts[3] || "0", 10);
            if (Number.isFinite(n) && n > maxD3) maxD3 = n;
          }
        }
        let nextD3 = maxD3 + 1;
        let newThkId = `THK-${d1Seg}-${d2Seg}-${String(nextD3).padStart(2, "0")}`;
        while (cache.thkByUpper.has(newThkId.toUpperCase())) {
          nextD3 += 1;
          newThkId = `THK-${d1Seg}-${d2Seg}-${String(nextD3).padStart(2, "0")}`;
        }

        // sort_order 산출 (동일 중분류 마지막 행 + 5 또는 전체 마지막 + 10)
        const anchorGroup = sameD2.length > 0 ? sameD2 : sameD1.length > 0 ? sameD1 : cache.thinking;
        const lastSortOrder = anchorGroup.reduce(
          (mx, t) => Math.max(mx, Number(t.sort_order) || 0),
          0
        );
        const nextSortOrder = sameD2.length > 0 ? lastSortOrder + 2 : lastSortOrder + 10;
        const fullPath = `${depth1} > ${depth2} > ${depth3}`;

        const { error: thkErr } = await db.from("thinking_category").insert([
          {
            category_id: newThkId,
            depth1,
            depth2,
            depth3,
            full_path: fullPath,
            sort_order: nextSortOrder,
            is_active: true,
          },
        ]);

        if (thkErr) {
          return NextResponse.json(
            {
              success: false,
              error: `thinking_category 추가 실패: ${thkErr.message} (Supabase에 thinking_category_schema.sql 이 적용되어 있는지 확인해 주세요.)`,
            },
            { status: 500 }
          );
        }

        await syncMathOntologyNodeBestEffort(db, {
          node_id: newThkId,
          domain_track: "THINKING",
          depth1,
          depth2,
          title: depth3,
          full_path: fullPath,
        });

        invalidateAllServerTaxonomyCaches();

        let moveResult: any = null;
        if (assignQuestionIds.length > 0) {
          const refreshedCache = await getOrBuildWorkbenchMasterCache(db, true);
          const mv = await applyTaxonomyMoveBatch({
            actor,
            cache: refreshedCache,
            questionIds: assignQuestionIds,
            axis: "thinking",
            targetCode: newThkId,
            markCurated: true,
            extraNote: "신규 사고력 분류 신설 후 즉시 배정",
          });
          if (mv.ok) moveResult = mv;
        }

        return NextResponse.json({
          success: true,
          createdKind: "thinking_leaf",
          createdCode: newThkId,
          createdThinking: {
            category_id: newThkId,
            depth1,
            depth2,
            depth3,
            full_path: fullPath,
            sort_order: nextSortOrder,
            is_active: true,
          },
          moveResult,
        });
      }

      return NextResponse.json(
        { success: false, error: `알 수 없는 분류 생성 모드입니다: ${mode}` },
        { status: 400 }
      );
    }

    // 5) 분류명 다듬기 (코드 ID 불변 · 소속 문항 taxonomy_name / thk_taxonomy_name 일괄 동기화)
    if (action === "rename_node") {
      const axis = body.axis === "thinking" ? "thinking" : "curriculum";
      const codeUpper = sanitizeCode(body.code);
      const newTitle = String(body.newTitle || "").normalize("NFC").trim();
      if (!codeUpper || !newTitle) {
        return NextResponse.json(
          { success: false, error: "분류 코드와 새 분류 이름을 입력해 주세요." },
          { status: 400 }
        );
      }
      if (newTitle.length > 95) {
        return NextResponse.json(
          { success: false, error: "분류 이름은 95자 이내로 입력해 주세요." },
          { status: 400 }
        );
      }

      const cache = await getOrBuildWorkbenchMasterCache(db, true);

      if (axis === "thinking") {
        const hitThk = cache.thkByUpper.get(codeUpper);
        if (!hitThk) {
          return NextResponse.json(
            { success: false, error: "수정할 사고력 분류를 찾을 수 없습니다." },
            { status: 404 }
          );
        }
        const nextFullPath = `${hitThk.depth1} > ${hitThk.depth2} > ${newTitle}`;
        const { error: updErr } = await db
          .from("thinking_category")
          .update({
            depth3: newTitle,
            full_path: nextFullPath,
            updated_at: new Date().toISOString(),
          })
          .eq("category_id", hitThk.category_id);
        if (updErr) {
          return NextResponse.json(
            { success: false, error: updErr.message },
            { status: 500 }
          );
        }

        await syncMathOntologyNodeBestEffort(db, {
          node_id: hitThk.category_id,
          domain_track: "THINKING",
          depth1: hitThk.depth1,
          depth2: hitThk.depth2,
          title: newTitle,
          full_path: nextFullPath,
        });

        await db
          .from("question_db")
          .update({ thk_taxonomy_name: newTitle })
          .eq("thk_taxonomy_id", hitThk.category_id);
        try {
          await db
            .from("textbook_question")
            .update({ thk_taxonomy_name: newTitle })
            .eq("thk_taxonomy_id", hitThk.category_id);
        } catch {}

        invalidateAllServerTaxonomyCaches();
        return NextResponse.json({
          success: true,
          code: hitThk.category_id,
          newTitle,
        });
      }

      // 교과 말단(master_item) 이름 수정
      const hitItem = cache.itemByUpper.get(codeUpper);
      if (hitItem) {
        const parentCat = cache.catByUpper.get(hitItem.category_id.toUpperCase());
        const isE12Style =
          !parentCat?.depth6 || /^E[12]\d/i.test(hitItem.category_id);
        const itemPatch = isE12Style
          ? { depth6: newTitle }
          : { depth8: newTitle };

        const { error: updErr } = await db
          .from("master_item")
          .update(itemPatch)
          .eq("item_id", hitItem.item_id);
        if (updErr) {
          return NextResponse.json(
            { success: false, error: updErr.message },
            { status: 500 }
          );
        }

        await db
          .from("question_db")
          .update({ taxonomy_name: newTitle })
          .eq("taxonomy_id", hitItem.item_id);
        if (cache.qdbColumns.has("item_id")) {
          await db
            .from("question_db")
            .update({ taxonomy_name: newTitle })
            .eq("item_id", hitItem.item_id);
        }
        try {
          await db
            .from("textbook_question")
            .update({ taxonomy_name: newTitle })
            .eq("taxonomy_id", hitItem.item_id);
        } catch {}

        invalidateAllServerTaxonomyCaches();
        return NextResponse.json({
          success: true,
          code: hitItem.item_id,
          newTitle,
        });
      }

      // 교과 대표유형(master_category) 이름 수정
      const hitCat = cache.catByUpper.get(codeUpper);
      if (hitCat) {
        const isE12Style = !hitCat.depth6 || /^E[12]\d/i.test(hitCat.category_id);
        const nextD5 = isE12Style ? newTitle : hitCat.depth5;
        const nextD7 = isE12Style ? hitCat.depth7 : newTitle;
        const nextFullPath = [
          hitCat.curriculum_version,
          hitCat.depth1,
          hitCat.depth2,
          hitCat.depth3,
          hitCat.depth4,
          nextD5,
          hitCat.depth6,
          nextD7,
        ]
          .filter(Boolean)
          .join(" > ");

        const { error: catErr } = await db
          .from("master_category")
          .update({
            ...(isE12Style ? { depth5: newTitle } : { depth7: newTitle }),
            full_path: nextFullPath,
          })
          .eq("category_id", hitCat.category_id);
        if (catErr) {
          return NextResponse.json(
            { success: false, error: catErr.message },
            { status: 500 }
          );
        }

        await db
          .from("question_db")
          .update({ taxonomy_name: newTitle })
          .eq("taxonomy_id", hitCat.category_id);

        invalidateAllServerTaxonomyCaches();
        return NextResponse.json({
          success: true,
          code: hitCat.category_id,
          newTitle,
        });
      }

      return NextResponse.json(
        { success: false, error: "수정할 분류 코드를 찾을 수 없습니다." },
        { status: 404 }
      );
    }

    // 6) 빈 분류 삭제 (문항이 단 1개라도 참조 중이면 참조 무결성 보호를 위해 차단)
    if (action === "delete_empty_node") {
      const axis = body.axis === "thinking" ? "thinking" : "curriculum";
      const codeUpper = sanitizeCode(body.code);
      if (!codeUpper) {
        return NextResponse.json(
          { success: false, error: "삭제할 분류 코드가 없습니다." },
          { status: 400 }
        );
      }

      const cache = await getOrBuildWorkbenchMasterCache(db, true);

      if (axis === "thinking") {
        const hitThk = cache.thkByUpper.get(codeUpper);
        if (!hitThk) {
          return NextResponse.json(
            { success: false, error: "삭제할 사고력 분류를 찾을 수 없습니다." },
            { status: 404 }
          );
        }
        const { count: qCount } = await db
          .from("question_db")
          .select("question_id", { count: "exact", head: true })
          .eq("thk_taxonomy_id", hitThk.category_id);

        if ((qCount ?? 0) > 0) {
          return NextResponse.json(
            {
              success: false,
              error: `현재 ${qCount}개의 문항이 이 사고력 분류(${hitThk.category_id})를 사용 중이므로 삭제할 수 없습니다. 문항을 먼저 다른 분류로 이동해 주세요.`,
            },
            { status: 409 }
          );
        }

        const { error: delErr } = await db
          .from("thinking_category")
          .delete()
          .eq("category_id", hitThk.category_id);
        if (delErr) {
          return NextResponse.json(
            { success: false, error: delErr.message },
            { status: 500 }
          );
        }
        invalidateAllServerTaxonomyCaches();
        return NextResponse.json({ success: true, deletedCode: hitThk.category_id });
      }

      const hitItem = cache.itemByUpper.get(codeUpper);
      if (!hitItem) {
        return NextResponse.json(
          {
            success: false,
            error: "안전을 위해 교과 분류는 말단 세부유형(소속 문항 0개) 단위로만 삭제할 수 있습니다.",
          },
          { status: 400 }
        );
      }

      const countChecks: Array<PromiseLike<{ count: number | null }>> = [
        db
          .from("question_db")
          .select("question_id", { count: "exact", head: true })
          .eq("taxonomy_id", hitItem.item_id),
        db
          .from("textbook_question")
          .select("tq_id", { count: "exact", head: true })
          .eq("taxonomy_id", hitItem.item_id),
      ];
      if (cache.qdbColumns.has("item_id")) {
        countChecks.push(
          db
            .from("question_db")
            .select("question_id", { count: "exact", head: true })
            .eq("item_id", hitItem.item_id)
        );
      }
      if (cache.qdbColumns.has("sub_taxonomy_id")) {
        countChecks.push(
          db
            .from("question_db")
            .select("question_id", { count: "exact", head: true })
            .eq("sub_taxonomy_id", hitItem.item_id)
        );
      }

      const countRes = await Promise.all(countChecks);
      const maxRefCount = countRes.reduce((mx, r) => Math.max(mx, r.count ?? 0), 0);
      if (maxRefCount > 0) {
        return NextResponse.json(
          {
            success: false,
            error: `현재 ${maxRefCount}건 이상의 문항 데이터가 이 분류(${hitItem.item_id})를 참조 중이므로 삭제할 수 없습니다.`,
          },
          { status: 409 }
        );
      }

      const { error: delErr } = await db
        .from("master_item")
        .delete()
        .eq("item_id", hitItem.item_id);
      if (delErr) {
        return NextResponse.json(
          { success: false, error: delErr.message },
          { status: 500 }
        );
      }

      invalidateAllServerTaxonomyCaches();
      return NextResponse.json({
        success: true,
        deletedCode: hitItem.item_id,
      });
    }

    return NextResponse.json(
      { success: false, error: `지원하지 않는 요청 액션입니다: ${action}` },
      { status: 400 }
    );
  } catch (err: any) {
    console.error("[taxonomy-workbench POST] 오류:", err);
    return NextResponse.json(
      {
        success: false,
        error: err?.message || "분류 작업 처리 중 서버 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
