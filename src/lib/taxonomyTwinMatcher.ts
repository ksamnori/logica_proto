// src/lib/taxonomyTwinMatcher.ts
// 순수 분류 깊이(depth8 · depth6) 기반 쌍둥이·유사 매칭 공용 엔진 (서버 API · 클라이언트 공용)
//   • E3 이상 (초3~고3, depth8 체계): depth8 말단 코드 동일 = 무조건 쌍둥이 / depth8 다르고 depth6 이하 동일 = 유사
//   • E1·E2  (초1·초2, depth6 말단): depth6 말단 코드(item_id) 동일 = 무조건 쌍둥이 / depth6 다르고 depth5(category_id) 동일 = 유사

import type { SupabaseClient } from "@supabase/supabase-js";
import { isConfidentialQuestionObj } from "@/lib/confidentialExamGuard";
import {
  fetchSupersededLineageInfo,
  filterLatestQuestionsAcrossPool,
  type SupersededLineageInfo,
} from "@/lib/questionLatestVersionFilter";
import { getServerTaxonomyMaster } from "@/lib/taxonomyMasterServer";
import { fetchUnifiedTaxonomyMaster } from "@/lib/taxonomyMasterClient";

export type TaxonomyRelationKind = "TWIN" | "SIMILAR";

export interface MasterCategoryNode {
  category_id: string;
  depth1: string;
  depth2: string;
  depth3: string;
  depth4: string;
  depth5: string;
  depth6: string;
  depth7: string;
}

export interface MasterItemNode {
  item_id: string;
  category_id: string;
  depth6: string;
  depth8: string;
}

export interface TaxonomyTwinIndex {
  builtAt: number;
  catById: Map<string, MasterCategoryNode>;
  catIdsByD6Group: Map<string, string[]>;
  itemById: Map<string, MasterItemNode>;
  itemIdsByCatId: Map<string, string[]>;
  mainBookTitles: Set<string>;
  mainQuestionIds: Set<string>;
  workbookBookTitles: Set<string>;
  workbookQuestionIds: Set<string>;
}

export interface TaxonomyTwinScope {
  exactTaxId: string;
  catId: string;
  twinCodeSet: Set<string>;
  similarCodeSet: Set<string>;
  similarCatIdSet: Set<string>;
  allD6Codes: string[];
  sqlPrefixes: string[];
  isGrade1Or2: boolean;
  hasExactLeaf: boolean;
  leafTitle: string;
  depth6Title: string;
  thkTaxId: string | null;
  baseGrade?: number | null;
}

const INDEX_TTL_MS = 15 * 60 * 1000;

const NON_MAIN_BOOK_KEYWORDS_RE =
  /(?:추가\s*문제|추가\s*문항|_추가|추가_|추가|쌍둥이|TWIN|유사|SIMILAR|워크북|WORKBOOK|부교재|연산|주간\s*테스트|중간\s*테스트|분기\s*테스트|단원\s*테스트|단원\s*평가|입학\s*테스트|진단\s*평가|테스트|평가|보충|클리닉|프린트|모의고사|기출)/i;
const DERIVATIVE_OR_EXTRA_KEYWORDS_RE = /(?:추가\s*문제|추가\s*문항|_추가|추가_|추가|쌍둥이|TWIN|유사|SIMILAR)/i;
const ASSESSMENT_BOOK_OR_PDF_RE =
  /(?:입학\s*테스트|진단\s*평가|주간\s*테스트|주간\s*평가|중간\s*평가|중간\s*테스트|분기\s*평가|분기\s*테스트|단원\s*평가|단원\s*테스트|월간\s*평가|월간\s*테스트|기말\s*평가|기말\s*테스트|총괄\s*평가|성취도\s*평가|학력\s*평가|형성\s*평가|수행\s*평가|경시\s*대회|초등\s*경시|중등\s*경시|(?:^|[\s_.\-\[(])경시(?:[\s_.\-\])\d]|$)|모의고사|테스트지)/i;
const EXTRA_BOOK_RE = /(?:추가\s*문제|추가\s*문항|_추가|추가_)/i;
const COMPANION_TWIN_BUNDLE_RE = /\s+(?:쌍둥이|유사|TWIN|SIMILAR)$/i;
const MANUAL_BUCKET_RE = /(?:^|[\s(])(?:수동\s*입력|수동\s*추가|직접\s*입력|문제은행\s*\(수동\))/i;
const DERIVED_BANK_RE = /^문제은행\s*\((?:파생|학원|AI)\)/i;

const BOGUS_EMPTY_CATEGORY_IDS = new Set<string>([
  "E222-03-04",
  "E222-03-09",
  "E223-04-03",
  "E224-05-07",
  "E225-06-04",
  "E226-07-04",
]);
const E222_D4_2 = new Set(["E222-03-05", "E222-03-06", "E222-03-07", "E222-03-08"]);
const E222_D4_3 = new Set(["E222-03-10", "E222-03-11", "E222-03-12"]);
const E223_D4_2 = new Set(["E223-04-04", "E223-04-05", "E223-04-06", "E223-04-07", "E223-04-08", "E223-04-09"]);
const E224_D4_2 = new Set(["E224-05-08", "E224-05-09"]);
const E225_D4_2 = new Set(["E225-06-05", "E225-06-06"]);
const E226_D4_2 = new Set(["E226-07-05", "E226-07-06", "E226-07-07", "E226-07-08"]);

function startsWithAny(cid: string, prefixes: string[]): boolean {
  for (let i = 0; i < prefixes.length; i++) {
    if (cid.startsWith(prefixes[i])) return true;
  }
  return false;
}

function normalizeMasterCategoryRow(raw: Record<string, any>): MasterCategoryNode {
  const cid = String(raw.category_id || "").trim().toUpperCase();
  let d3: string | undefined;
  let d4: string | undefined;
  let d5: string | undefined;

  if (cid === "E114-01-01") {
    d3 = "9까지의 수";
    d4 = "9까지의 수";
    d5 = "수의 크기 비교하기";
  } else if (cid === "E114-01-02") {
    d3 = "9까지의 수";
    d4 = "9까지의 수";
    d5 = "9까지 수의 활용";
  } else if (E222_D4_2.has(cid)) d4 = "곱셈구구(2)";
  else if (E222_D4_3.has(cid)) d4 = "곱셈구구(3)";
  else if (E223_D4_2.has(cid)) d4 = "길이의 합과 차 알아보고 어림하기";
  else if (E224_D4_2.has(cid)) d4 = "하루의 시간과 달력 알아보기";
  else if (E225_D4_2.has(cid)) d4 = "표와 그래프의 내용 알아보고 표와 그래프로 나타내기";
  else if (E226_D4_2.has(cid)) d4 = "덧셈표와 곱셈표, 생활에서 규칙 찾기";
  else if (startsWithAny(cid, ["E312-01-04-", "E312-01-05-", "E312-01-06-", "E312-01-07-"])) d4 = "평면도형";
  else if (cid.startsWith("E313-03-01-")) {
    d4 = "나눗셈의 몫 구하기";
    d5 = "나눗셈의 활용";
  } else if (cid.startsWith("E321-04-01-")) {
    d4 = "곱셈의 활용";
    d5 = "곱셈의 활용";
  } else if (
    startsWithAny(cid, ["E414-01-02-", "E414-01-03-", "E414-01-04-", "E414-01-05-", "E414-01-06-", "E414-01-07-"])
  ) {
    d4 = "평면도형의 이동";
  } else if (startsWithAny(cid, ["E423-01-06-", "E423-01-07-", "E423-01-08-", "E423-01-09-", "E423-01-10-"])) {
    d4 = "소수의 덧셈과 뺄셈";
  } else if (startsWithAny(cid, ["E424-02-03-", "E424-02-04-", "E424-02-05-", "E424-02-06-"])) {
    d4 = "사각형";
  } else if (startsWithAny(cid, ["E522-01-05-", "E522-01-06-", "E522-01-07-"])) {
    d4 = "분수의 곱셈";
  } else if (startsWithAny(cid, ["E524-01-05-", "E524-01-06-", "E524-01-07-", "E524-01-08-"])) {
    d4 = "소수의 곱셈";
  } else if (cid.startsWith("E625-03-01-")) {
    d4 = "원의 넓이";
    d5 = "원의 넓이 구하기";
  } else if (cid.startsWith("E625-03-02-")) {
    d4 = "원의 넓이";
    d5 = "여러 가지 원의 넓이";
  } else if (
    startsWithAny(cid, [
      "M111-01-01-05-",
      "M111-01-01-06-",
      "M111-01-01-07-",
      "M111-01-01-08-",
      "M111-01-01-09-",
      "M111-01-01-10-",
      "M111-01-01-11-",
      "M111-01-01-12-",
    ])
  ) {
    d5 = "소인수분해";
  } else if (startsWithAny(cid, ["M112-01-01-52-", "M112-01-01-53-", "M112-01-01-54-"])) {
    d5 = "정수와 유리수";
  } else if (cid.startsWith("M221-02-01-")) {
    d4 = "삼각형의 성질";
    d5 = "삼각형의 외심과 내심";
  } else if (cid.startsWith("M222-02-01-")) {
    d4 = "도형의 닮음";
    d5 = "닮은 도형";
  } else if (cid.startsWith("M222-02-02-")) {
    d4 = "도형의 닮음";
    d5 = "삼각형의 닮음 조건";
  } else if (cid.startsWith("M222-04-01-")) {
    d4 = "닮은 도형의 성질";
    d5 = "삼각형의 무게중심";
  } else if (cid.startsWith("M222-04-02-")) {
    d4 = "닮은 도형의 넓이와 부피";
    d5 = "닮은 도형의 넓이와 부피";
  }

  return {
    category_id: cid,
    depth1: String(raw.depth1 || "").trim(),
    depth2: String(raw.depth2 || "").trim(),
    depth3: String((d3 ?? raw.depth3) || "").trim(),
    depth4: String((d4 ?? raw.depth4) || "").trim(),
    depth5: String((d5 ?? raw.depth5) || "").trim(),
    depth6: String(raw.depth6 || "").trim(),
    depth7: String(raw.depth7 || "").trim(),
  };
}

export function sanitizeTaxCode(raw: unknown): string {
  if (!raw) return "";
  const s = String(raw).trim();
  if (!s || ["NULL", "UNDEFINED", "NONE", "미분류", "-"].includes(s.toUpperCase())) return "";
  const firstToken = s.split(/[\s:()\[\]]+/)[0]?.trim() || "";
  return firstToken.toUpperCase();
}

function normalizeTextKey(raw: string): string {
  return String(raw || "")
    .normalize("NFC")
    .replace(/\s+/g, "")
    .toLowerCase();
}

function makeD6GroupKey(c: MasterCategoryNode): string {
  return [c.depth1, c.depth2, c.depth3, c.depth4, c.depth5, c.depth6].map(normalizeTextKey).join("|");
}

function compactSqlPrefixes(catIds: string[]): string[] {
  if (catIds.length === 0) return [];
  if (catIds.length <= 5) return Array.from(new Set(catIds));
  const prefixSet = new Set<string>();
  for (const cid of catIds) {
    const parts = cid.split("-");
    if (parts.length >= 4) prefixSet.add(parts.slice(0, 3).join("-"));
    else prefixSet.add(cid);
  }
  return Array.from(prefixSet).slice(0, 6);
}

async function fetchAllKeyset(
  db: SupabaseClient,
  table: string,
  cols: string,
  pk: string,
): Promise<any[]> {
  const out: any[] = [];
  let cursor: any = null;
  for (let guard = 0; guard < 50; guard++) {
    let q = db.from(table).select(cols).order(pk, { ascending: true }).limit(1000);
    if (cursor !== null) q = q.gt(pk, cursor);
    const { data, error } = await q;
    if (error || !data || data.length === 0) break;
    out.push(...data);
    if (data.length < 1000) break;
    const next = (data[data.length - 1] as any)?.[pk];
    if (next === undefined || next === null || next === cursor) break;
    cursor = next;
  }
  return out;
}

type IndexHolder = {
  cache: TaxonomyTwinIndex | null;
  inflight: Promise<TaxonomyTwinIndex> | null;
};

function getHolder(): IndexHolder {
  const g = globalThis as unknown as { __logicaTaxTwinIdx?: IndexHolder };
  if (!g.__logicaTaxTwinIdx) {
    g.__logicaTaxTwinIdx = { cache: null, inflight: null };
  }
  return g.__logicaTaxTwinIdx;
}

export async function getTaxonomyTwinIndex(db: SupabaseClient): Promise<TaxonomyTwinIndex> {
  const holder = getHolder();
  if (holder.cache && Date.now() - holder.cache.builtAt < INDEX_TTL_MS) {
    return holder.cache;
  }
  if (holder.inflight) return holder.inflight;

  holder.inflight = (async () => {
    try {
      // 단일 정본(DB) 공용 로더 사용 — 브라우저에서는 /api/taxonomy-master 공유 캐시, 서버에서는 인프로세스 메모리 캐시 사용
      const loadTaxonomySnapshot = async (): Promise<{
        cats: any[];
        items: any[];
      }> => {
        if (typeof window !== "undefined") {
          const clientSnap = await fetchUnifiedTaxonomyMaster();
          return { cats: clientSnap.categories, items: clientSnap.items };
        }
        const serverSnap = await getServerTaxonomyMaster({ db });
        return { cats: serverSnap.categories, items: serverSnap.items };
      };

      let [{ cats: rawCats, items: rawItems }, tbRows] = await Promise.all([
        loadTaxonomySnapshot().catch(() => ({ cats: [] as any[], items: [] as any[] })),
        fetchAllKeyset(db, "textbook", "book_id, title, book_type", "book_id"),
      ]);

      if (rawCats.length === 0) {
        rawCats = await fetchAllKeyset(
          db,
          "master_category",
          "category_id, depth1, depth2, depth3, depth4, depth5, depth6, depth7",
          "category_id",
        );
      }
      if (rawItems.length === 0) {
        rawItems = await fetchAllKeyset(db, "master_item", "item_id, category_id, depth6, depth8", "item_id");
      }

      const catById = new Map<string, MasterCategoryNode>();
      const catIdsByD6Group = new Map<string, string[]>();
      for (const r of rawCats) {
        const cid = String(r?.category_id || "").trim().toUpperCase();
        if (!cid || BOGUS_EMPTY_CATEGORY_IDS.has(cid)) continue;
        const norm = normalizeMasterCategoryRow(r);
        catById.set(cid, norm);
        if (norm.depth6) {
          const gk = makeD6GroupKey(norm);
          const list = catIdsByD6Group.get(gk) || [];
          list.push(cid);
          catIdsByD6Group.set(gk, list);
        }
      }

      const itemById = new Map<string, MasterItemNode>();
      const itemIdsByCatId = new Map<string, string[]>();
      for (const r of rawItems) {
        const iid = String(r?.item_id || "").trim().toUpperCase();
        const cid = String(r?.category_id || "").trim().toUpperCase();
        if (!iid) continue;
        itemById.set(iid, {
          item_id: iid,
          category_id: cid,
          depth6: String(r?.depth6 || "").trim(),
          depth8: String(r?.depth8 || "").trim(),
        });
        if (cid) {
          const list = itemIdsByCatId.get(cid) || [];
          list.push(iid);
          itemIdsByCatId.set(cid, list);
        }
      }

      const mainBookTitles = new Set<string>();
      const workbookBookTitles = new Set<string>();
      const mainBookIds: string[] = [];
      const workbookBookIds: string[] = [];

      for (const tb of tbRows) {
        const bType = String(tb?.book_type || "").trim();
        const bTitle = String(tb?.title || "").normalize("NFC").trim();
        if (!bTitle) continue;
        if (
          (bType === "워크북" || bType === "과제" || /(?:워크북|WORKBOOK)/i.test(bTitle)) &&
          !DERIVATIVE_OR_EXTRA_KEYWORDS_RE.test(bTitle)
        ) {
          workbookBookTitles.add(bTitle);
          if (tb.book_id) workbookBookIds.push(String(tb.book_id).trim());
          continue;
        }
        if ((bType === "주교재" || bType === "본교재" || !bType) && !NON_MAIN_BOOK_KEYWORDS_RE.test(bTitle)) {
          mainBookTitles.add(bTitle);
          if (tb.book_id) mainBookIds.push(String(tb.book_id).trim());
        }
      }

      const mainQuestionIds = new Set<string>();
      const workbookQuestionIds = new Set<string>();
      const mainBookIdSet = new Set(mainBookIds);
      const wbBookIdSet = new Set(workbookBookIds);
      const allBookIds = Array.from(new Set([...mainBookIds, ...workbookBookIds]));

      if (allBookIds.length > 0) {
        const chunks: string[][] = [];
        for (let i = 0; i < allBookIds.length; i += 15) chunks.push(allBookIds.slice(i, i + 15));
        let cur = 0;
        const workers = Array.from({ length: Math.min(4, chunks.length) }, async () => {
          while (cur < chunks.length) {
            const chunk = chunks[cur++];
            let lastTqId: any = null;
            while (true) {
              let q = db
                .from("textbook_question")
                .select("tq_id, book_id, question_id")
                .in("book_id", chunk)
                .not("question_id", "is", null)
                .order("tq_id", { ascending: true })
                .limit(1000);
              if (lastTqId !== null) q = q.gt("tq_id", lastTqId);
              const { data: tqRows, error } = await q;
              if (error || !tqRows || tqRows.length === 0) break;
              for (const r of tqRows) {
                if (!r.question_id) continue;
                const qid = String(r.question_id).trim();
                const bid = String(r.book_id || "").trim();
                if (wbBookIdSet.has(bid)) workbookQuestionIds.add(qid);
                else if (mainBookIdSet.has(bid)) mainQuestionIds.add(qid);
              }
              if (tqRows.length < 1000) break;
              const next = tqRows[tqRows.length - 1]?.tq_id;
              if (!next || next === lastTqId) break;
              lastTqId = next;
            }
          }
        });
        await Promise.all(workers);
      }

      const built: TaxonomyTwinIndex = {
        builtAt: Date.now(),
        catById,
        catIdsByD6Group,
        itemById,
        itemIdsByCatId,
        mainBookTitles,
        mainQuestionIds,
        workbookBookTitles,
        workbookQuestionIds,
      };
      holder.cache = built;
      return built;
    } finally {
      holder.inflight = null;
    }
  })();

  return holder.inflight;
}

export function resolveCategoryIdForTax(rawTax: unknown, idx: TaxonomyTwinIndex): string {
  const tid = sanitizeTaxCode(rawTax);
  if (!tid) return "";
  const hitItem = idx.itemById.get(tid);
  if (hitItem?.category_id) return hitItem.category_id;
  if (idx.catById.has(tid)) return tid;

  const normalizedDash = tid.replace(/_/g, "-");
  if (idx.catById.has(normalizedDash)) return normalizedDash;
  const parts = normalizedDash.split("-");
  for (let cut = parts.length - 1; cut >= 3; cut--) {
    const cand = parts.slice(0, cut).join("-");
    if (idx.catById.has(cand)) return cand;
  }
  if (parts.length >= 4 && /^\d{2,4}$/.test(parts[parts.length - 1])) {
    return parts.slice(0, -1).join("-");
  }
  return normalizedDash;
}

const DERIVED_TAGS = new Set(["DERIVED", "AI_GENERATED", "파생", "TWIN", "쌍둥이", "유사", "SIMILAR"]);

function parseTagsObject(raw: unknown): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (t.startsWith("{") && t.endsWith("}")) {
      try {
        const p = JSON.parse(t);
        return p && typeof p === "object" && !Array.isArray(p) ? p : {};
      } catch {
        return {};
      }
    }
  }
  return {};
}

export function isAssessmentRow(q: any): boolean {
  if (!q) return false;
  if (isConfidentialQuestionObj(q)) return true;
  const bn = String(q.book_name || "").normalize("NFC").trim();
  const sbn = String(q.source_book_name || "").normalize("NFC").trim();
  const pdf = String(q.pdf_source || "").normalize("NFC").trim();
  if (ASSESSMENT_BOOK_OR_PDF_RE.test(`${bn} ${sbn} ${pdf}`)) return true;
  const tags = parseTagsObject(q.raw_source_tags);
  const gfBook = String(tags?.generated_from?.book_name || "").normalize("NFC").trim();
  if (gfBook && ASSESSMENT_BOOK_OR_PDF_RE.test(gfBook)) return true;
  return false;
}

export function isWorkbookRow(q: any, idx: TaxonomyTwinIndex): boolean {
  if (!q) return false;
  const realQid = String(q.question_id || "").trim().replace(/_added_\d+$/, "");
  if (realQid && idx.workbookQuestionIds.has(realQid)) return true;

  const bn = String(q.book_name || "").normalize("NFC").trim();
  const sbn = String(q.source_book_name || "").normalize("NFC").trim();
  const effBook = bn || sbn;
  if (EXTRA_BOOK_RE.test(effBook) || COMPANION_TWIN_BUNDLE_RE.test(effBook) || DERIVED_BANK_RE.test(effBook)) {
    return false;
  }
  if (effBook && idx.workbookBookTitles.has(effBook)) return true;
  if (/(?:워크북|WORKBOOK)/i.test(`${bn} ${sbn}`)) return true;
  return false;
}

export function isMainTextbookRow(q: any, idx: TaxonomyTwinIndex): boolean {
  if (!q) return false;
  if (isWorkbookRow(q, idx) || isAssessmentRow(q)) return false;

  const realQid = String(q.question_id || "").trim().replace(/_added_\d+$/, "");
  if (realQid && idx.mainQuestionIds.has(realQid)) return true;

  const bn = String(q.book_name || "").normalize("NFC").trim();
  const sbn = String(q.source_book_name || "").normalize("NFC").trim();
  const pdf = String(q.pdf_source || "").normalize("NFC").trim();
  const effBook = bn || sbn;
  if (EXTRA_BOOK_RE.test(effBook) || COMPANION_TWIN_BUNDLE_RE.test(effBook) || DERIVED_BANK_RE.test(effBook)) {
    return false;
  }
  if (effBook && idx.mainBookTitles.has(effBook)) return true;

  const combined = `${bn} ${sbn} ${pdf}`.trim();
  if (NON_MAIN_BOOK_KEYWORDS_RE.test(combined)) return false;
  if (/(?:로지카|LOGICA|본교재|주교재|문제해결사|풀업|pull\s*up|블랙라벨|최상위|원리셈|교과셈)/i.test(combined)) return true;
  return false;
}

/**
 * 본교재·워크북·평가문제를 전면 차단하고,
 * [추가문제 + 최근 6배수 문제 + 학원 AI생성 문제 + 수동 입력 문제] 4대 출처만 허용하는 엄격 필터
 */
export function isAllowedTwinCandidatePoolRow(q: any, idx: TaxonomyTwinIndex): boolean {
  if (!q) return false;
  if (isAssessmentRow(q) || isWorkbookRow(q, idx) || isMainTextbookRow(q, idx)) return false;

  const bn = String(q.book_name || "").normalize("NFC").trim();
  const sbn = String(q.source_book_name || "").normalize("NFC").trim();
  const pdf = String(q.pdf_source || "").normalize("NFC").trim();
  const effBook = bn || sbn;
  const dt = String(q.derivation_type || "").trim().toUpperCase();
  const qnum = String(q.question_number || "").trim();
  const tags = parseTagsObject(q.raw_source_tags);
  const genBy = String(tags.generated_by || tags.origin_method || "").trim().toUpperCase();
  const genVia = String(tags.generated_via || "").trim().toUpperCase();

  if (genVia === "ANTIGRAVITY_AGENT_QUOTA" || (typeof tags.variant_slot === "number" && Boolean(tags.difficulty_shift))) {
    return true;
  }
  if (
    genBy === "MANUAL_ADD" ||
    genBy === "MANUAL_CROP" ||
    genBy === "HUMAN_CROP" ||
    genBy === "MANUAL" ||
    genBy === "HUMAN" ||
    Boolean(tags.added_from_screen) ||
    MANUAL_BUCKET_RE.test(effBook) ||
    (!effBook && !pdf && qnum.toUpperCase() === "NEW")
  ) {
    return true;
  }
  if (genBy === "AI" || dt === "AI_GENERATED" || DERIVED_BANK_RE.test(effBook)) {
    return true;
  }
  if (EXTRA_BOOK_RE.test(effBook)) {
    return true;
  }
  if (
    COMPANION_TWIN_BUNDLE_RE.test(effBook) &&
    (DERIVED_TAGS.has(dt) || /-(?:TWIN|SIMILAR|T|S)\d+$/i.test(qnum))
  ) {
    return true;
  }
  return false;
}

function isDirectSourceOfTarget(cand: Record<string, any>, sourceIdSetLower: Set<string>): boolean {
  if (sourceIdSetLower.size === 0) return false;
  const srcCol = String(cand?.source_question_id || "").trim().replace(/_added_\d+$/i, "").toLowerCase();
  if (srcCol && sourceIdSetLower.has(srcCol)) return true;
  const parCol = String(cand?.parent_question_id || "").trim().replace(/_added_\d+$/i, "").toLowerCase();
  if (parCol && sourceIdSetLower.has(parCol)) return true;
  const tags = parseTagsObject(cand?.raw_source_tags);
  const gfId = String(tags?.generated_from?.question_id || "").trim().replace(/_added_\d+$/i, "").toLowerCase();
  if (gfId && sourceIdSetLower.has(gfId)) return true;
  return false;
}

function inferDirectSourceVariantKind(cand: Record<string, any>): TaxonomyRelationKind {
  const tags = parseTagsObject(cand?.raw_source_tags);
  const rawTwinType = String(tags.twin_type || "").trim().toUpperCase();
  if (rawTwinType === "유사" || rawTwinType === "SIMILAR") return "SIMILAR";
  if (rawTwinType === "쌍둥이" || rawTwinType === "TWIN") return "TWIN";
  const slot = Number(tags.variant_slot);
  if (Number.isFinite(slot) && slot >= 4) return "SIMILAR";
  if (Number.isFinite(slot) && slot >= 1 && slot <= 3) return "TWIN";
  const dt = String(cand?.derivation_type || "").trim().toUpperCase();
  if (dt === "유사" || dt === "SIMILAR") return "SIMILAR";
  const qnum = String(cand?.question_number || "").trim();
  if (/-(?:SIMILAR|S)\d+$/i.test(qnum)) return "SIMILAR";
  return "TWIN";
}

function inferGradeNumFromRow(row: Record<string, any> | null | undefined): number | null {
  if (!row) return null;
  for (const raw of [row.taxonomy_id, row.item_id, row.sub_taxonomy_id]) {
    const c = sanitizeTaxCode(raw);
    if (!c || c.startsWith("THK-")) continue;
    const em = c.match(/^E([1-6])\d/i);
    if (em) return Number(em[1]);
    const mm = c.match(/^M([1-3])\d/i);
    if (mm) return 6 + Number(mm[1]);
    const hm = c.match(/^H([1-3])\d/i);
    if (hm) return 9 + Number(hm[1]);
    if (/^H[0A-Z]/i.test(c)) return 10;
  }
  const tg = String(row.target_grade_code || "").trim().toUpperCase();
  if (tg) {
    const eTg = tg.match(/^E([1-6])$/) || tg.match(/초\s*([1-6])/);
    if (eTg) return Number(eTg[1]);
    const mTg = tg.match(/^M([1-3])$/) || tg.match(/중\s*([1-3])/);
    if (mTg) return 6 + Number(mTg[1]);
    const hTg = tg.match(/^H([1-3])$/) || tg.match(/고\s*([1-3])/);
    if (hTg) return 9 + Number(hTg[1]);
  }
  const text = `${row.book_name || ""} ${row.source_book_name || ""} ${row.pdf_source || ""}`.normalize("NFC");
  const highM = text.match(/고(?:등|교)\s*([1-3])/);
  if (highM) return 9 + Number(highM[1]);
  const midLvM = text.match(/(?:중등|중학|MAKE\s*UP)\s*.*?([789])\s*-\s*[1-4]/i);
  if (midLvM) return Number(midLvM[1]);
  const midM = text.match(/(?:중등|중학|중)\s*([1-3])(?:\s*-\s*[1-4]|학년|\s|$)/);
  if (midM) return 6 + Number(midM[1]);
  const elemM = text.match(/(?:초등|초)\s*([1-6])(?:\s*-\s*[1-4]|학년|\s|$)/);
  if (elemM) return Number(elemM[1]);
  const logicaElemM = text.match(/(?:로지카|LOGICA)\s*(?:PRO|MAX|코어|CORE)?\s*([1-6])\s*-\s*[1-4]/i);
  if (logicaElemM) return Number(logicaElemM[1]);
  return null;
}

function isThkGradeCompatible(baseGrade: number | null | undefined, candRow: Record<string, any>): boolean {
  if (baseGrade === null || baseGrade === undefined) return true;
  const candGrade = inferGradeNumFromRow(candRow);
  const bookText = `${candRow.book_name || ""} ${candRow.source_book_name || ""} ${candRow.pdf_source || ""}`.normalize("NFC");
  if (baseGrade <= 6) {
    if (candGrade !== null && candGrade >= 7) return false;
    if (/(?:중등|중학|고등|고교)/.test(bookText)) return false;
  } else if (baseGrade <= 9) {
    if (candGrade !== null && (candGrade >= 10 || candGrade <= 4)) return false;
    if (/(?:고등|고교)/.test(bookText)) return false;
  } else if (candGrade !== null && candGrade <= 6) {
    return false;
  }
  if (candGrade === null) return true;
  return Math.abs(candGrade - baseGrade) <= 1;
}

function getThkD2Prefix(thkCode: string | null | undefined): string | null {
  if (!thkCode) return null;
  const parts = thkCode.split("-");
  if (parts.length >= 3) return parts.slice(0, 3).join("-");
  if (parts.length >= 2) return parts.slice(0, 2).join("-");
  return thkCode;
}

export function resolveTaxonomyTwinScope(
  q: Record<string, any>,
  idx: TaxonomyTwinIndex,
): TaxonomyTwinScope | null {
  const thkTaxId = sanitizeTaxCode(q?.thk_taxonomy_id) || null;
  const baseGrade = inferGradeNumFromRow(q);
  const withBaseGrade = (sc: TaxonomyTwinScope): TaxonomyTwinScope => ({ ...sc, baseGrade });
  const rawCodes = [q?.taxonomy_id, q?.item_id, q?.sub_taxonomy_id]
    .map(sanitizeTaxCode)
    .filter((c) => c && !c.startsWith("THK-"));

  for (const code of rawCodes) {
    const catId = resolveCategoryIdForTax(code, idx);
    const cat = idx.catById.get(catId);
    if (!cat) continue;

    const matchedItem = idx.itemById.get(code);
    const isGrade1Or2 = !cat.depth6 || !cat.depth7 || /^E[12]\d/.test(cat.category_id);

    if (!cat.depth6) {
      const sibItems = idx.itemIdsByCatId.get(cat.category_id) || [];
      const hasExactLeaf = Boolean(matchedItem) || (Boolean(code) && code !== cat.category_id);

      if (hasExactLeaf) {
        const sameLeaf = matchedItem?.depth6
          ? sibItems.filter((sid) => idx.itemById.get(sid)?.depth6 === matchedItem.depth6)
          : [];
        const twinCodes = Array.from(
          new Set([code, matchedItem?.item_id || "", ...sameLeaf].map((c) => c.trim().toUpperCase()).filter(Boolean)),
        );
        const twinCodeSet = new Set(twinCodes);
        const simCodes = sibItems.filter((sid) => !twinCodeSet.has(sid));
        if (!twinCodeSet.has(cat.category_id)) simCodes.push(cat.category_id);

        return withBaseGrade({
          exactTaxId: code,
          catId: cat.category_id,
          twinCodeSet,
          similarCodeSet: new Set(simCodes),
          similarCatIdSet: new Set([cat.category_id]),
          allD6Codes: Array.from(new Set([code, cat.category_id, ...sibItems])),
          sqlPrefixes: [cat.category_id],
          isGrade1Or2: true,
          hasExactLeaf: true,
          leafTitle: matchedItem?.depth6 || cat.depth5 || code,
          depth6Title: cat.depth5 || matchedItem?.depth6 || cat.category_id,
          thkTaxId,
        });
      }

      const twinCodes = Array.from(new Set([cat.category_id, ...sibItems]));
      const sameD4Cats: string[] = [];
      const sameD4Items: string[] = [];
      for (const c of idx.catById.values()) {
        if (
          c.category_id !== cat.category_id &&
          c.depth1 === cat.depth1 &&
          c.depth2 === cat.depth2 &&
          c.depth3 === cat.depth3 &&
          c.depth4 === cat.depth4
        ) {
          sameD4Cats.push(c.category_id);
          sameD4Items.push(...(idx.itemIdsByCatId.get(c.category_id) || []));
        }
      }
      const simCodes = sameD4Cats.length > 0 ? [...sameD4Cats, ...sameD4Items] : twinCodes;
      return withBaseGrade({
        exactTaxId: code,
        catId: cat.category_id,
        twinCodeSet: new Set(twinCodes),
        similarCodeSet: new Set(simCodes),
        similarCatIdSet: new Set(sameD4Cats.length > 0 ? sameD4Cats : [cat.category_id]),
        allD6Codes: Array.from(new Set([...twinCodes, ...simCodes])),
        sqlPrefixes: compactSqlPrefixes([cat.category_id, ...sameD4Cats]),
        isGrade1Or2: true,
        hasExactLeaf: false,
        leafTitle: cat.depth5 || cat.category_id,
        depth6Title: cat.depth4 || cat.depth5 || cat.category_id,
        thkTaxId,
      });
    }

    const gk = makeD6GroupKey(cat);
    const groupCatIds = (gk && idx.catIdsByD6Group.get(gk)) || [cat.category_id];
    const d6ItemIds: string[] = [];
    for (const cid of groupCatIds) {
      const items = idx.itemIdsByCatId.get(cid);
      if (items && items.length > 0) d6ItemIds.push(...items);
    }

    const hasExactLeaf =
      Boolean(matchedItem) || (Boolean(code) && code !== cat.category_id && /-\d{3}$/.test(code));

    const twinCodeSet = new Set<string>();
    if (hasExactLeaf) {
      twinCodeSet.add(code);
      if (matchedItem) {
        twinCodeSet.add(matchedItem.item_id);
        if (matchedItem.depth8) {
          for (const sid of idx.itemIdsByCatId.get(cat.category_id) || []) {
            if (idx.itemById.get(sid)?.depth8 === matchedItem.depth8) twinCodeSet.add(sid);
          }
        }
      }
    } else {
      twinCodeSet.add(cat.category_id);
      for (const sid of idx.itemIdsByCatId.get(cat.category_id) || []) twinCodeSet.add(sid);
    }

    const allD6Codes = Array.from(
      new Set([code, ...groupCatIds, ...d6ItemIds].map((c) => c.trim().toUpperCase()).filter(Boolean)),
    );
    const simCodes = allD6Codes.filter((c) => !twinCodeSet.has(c));
    const otherGroupCats = groupCatIds.filter((cid) => hasExactLeaf || cid !== cat.category_id);

    return withBaseGrade({
      exactTaxId: code,
      catId: cat.category_id,
      twinCodeSet,
      similarCodeSet: new Set(simCodes.length > 0 ? simCodes : hasExactLeaf ? [] : Array.from(twinCodeSet)),
      similarCatIdSet: new Set(otherGroupCats.length > 0 ? otherGroupCats : hasExactLeaf ? groupCatIds : [cat.category_id]),
      allD6Codes,
      sqlPrefixes: compactSqlPrefixes(groupCatIds),
      isGrade1Or2,
      hasExactLeaf,
      leafTitle: matchedItem?.depth8 || cat.depth7 || cat.depth6 || cat.category_id,
      depth6Title: cat.depth6 || matchedItem?.depth6 || cat.depth5 || cat.category_id,
      thkTaxId,
    });
  }

  if (rawCodes.length > 0) {
    const exactTaxId = rawCodes[0];
    const catId = resolveCategoryIdForTax(exactTaxId, idx) || exactTaxId;
    const parts = catId.split("-");
    const prefix = parts.length >= 3 ? parts.slice(0, 3).join("-") : catId;
    const allD6Codes = Array.from(new Set([exactTaxId, catId, prefix]));
    return withBaseGrade({
      exactTaxId,
      catId,
      twinCodeSet: new Set([exactTaxId]),
      similarCodeSet: new Set(allD6Codes.filter((c) => c !== exactTaxId)),
      similarCatIdSet: new Set([catId, prefix]),
      allD6Codes,
      sqlPrefixes: [prefix],
      isGrade1Or2: /^E[12]\d/.test(catId) || parts.length <= 3,
      hasExactLeaf: exactTaxId !== catId,
      leafTitle: exactTaxId,
      depth6Title: prefix,
      thkTaxId,
    });
  }

  if (thkTaxId) {
    const parts = thkTaxId.split("-");
    const prefix = parts.length >= 3 ? parts.slice(0, 3).join("-") : parts.slice(0, 2).join("-");
    return withBaseGrade({
      exactTaxId: thkTaxId,
      catId: prefix,
      twinCodeSet: new Set([thkTaxId]),
      similarCodeSet: new Set(prefix !== thkTaxId ? [prefix] : []),
      similarCatIdSet: new Set([prefix]),
      allD6Codes: Array.from(new Set([thkTaxId, prefix])),
      sqlPrefixes: [prefix],
      isGrade1Or2: false,
      hasExactLeaf: parts.length >= 4,
      leafTitle: thkTaxId,
      depth6Title: prefix,
      thkTaxId,
    });
  }

  return null;
}

function classifyCurriculumOnly(
  row: Record<string, any>,
  scope: TaxonomyTwinScope,
  idx: TaxonomyTwinIndex,
): TaxonomyRelationKind | null {
  if (scope.exactTaxId.startsWith("THK-")) return null;
  const candPrimary = sanitizeTaxCode(row?.taxonomy_id) || sanitizeTaxCode(row?.item_id);
  const candItem = sanitizeTaxCode(row?.item_id);
  if (!candPrimary && !candItem) return null;

  if ((candPrimary && scope.twinCodeSet.has(candPrimary)) || (candItem && scope.twinCodeSet.has(candItem))) {
    return "TWIN";
  }

  const codeToCheck = candPrimary || candItem;
  const rCat = resolveCategoryIdForTax(codeToCheck, idx);
  const matchesPrefix = (code: string, pf: string) =>
    code === pf || code.startsWith(`${pf}-`) || code.startsWith(`${pf}_`);

  if (
    scope.similarCodeSet.has(codeToCheck) ||
    (rCat && scope.similarCatIdSet.has(rCat)) ||
    scope.sqlPrefixes.some((pf) => matchesPrefix(codeToCheck, pf))
  ) {
    return "SIMILAR";
  }

  return null;
}

export function classifyCandidateByTaxonomy(
  row: Record<string, any>,
  scope: TaxonomyTwinScope,
  idx: TaxonomyTwinIndex,
): TaxonomyRelationKind | null {
  const currKind = classifyCurriculumOnly(row, scope, idx);
  if (scope.thkTaxId) {
    const candThk = sanitizeTaxCode(row?.thk_taxonomy_id);
    if (candThk) {
      const matchesPrefix = (code: string, pf: string) =>
        code === pf || code.startsWith(`${pf}-`) || code.startsWith(`${pf}_`);
      const isExactThk =
        candThk === scope.thkTaxId ||
        (scope.thkTaxId.split("-").length < 4 && matchesPrefix(candThk, scope.thkTaxId));
      const d2Prefix = getThkD2Prefix(scope.thkTaxId);
      const isSiblingD2 = Boolean(!isExactThk && d2Prefix && matchesPrefix(candThk, d2Prefix));
      const gradeOk = currKind !== null || isThkGradeCompatible(scope.baseGrade, row);

      if (isExactThk && gradeOk) return "TWIN";
      if (isSiblingD2 && currKind !== "TWIN" && gradeOk) return "SIMILAR";
    }
  }
  return currKind;
}

function diffToRank(diffRaw: unknown, solvingProb?: unknown): number {
  const s = String(diffRaw || "").trim();
  if (s === "최하") return 1;
  if (s === "하" || s === "중하") return 2;
  if (s === "중") return 3;
  if (s === "상" || s === "중상") return 4;
  if (s === "최상") return 5;
  const p = Number(solvingProb);
  if (Number.isFinite(p) && p > 0) {
    if (p >= 85) return 1;
    if (p >= 70) return 2;
    if (p >= 50) return 3;
    if (p >= 30) return 4;
    return 5;
  }
  return 3;
}

function shuffleInPlace<T>(arr: T[]): T[] {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = arr[i];
    arr[i] = arr[j];
    arr[j] = tmp;
  }
  return arr;
}

export async function queryTwinAndSimilarCandidates(
  db: SupabaseClient,
  targetRow: Record<string, any>,
  options?: {
    selectCols?: string;
    excludeIds?: Set<string>;
    excludeMain?: boolean;
    excludeWorkbook?: boolean;
    lineage?: SupersededLineageInfo;
    index?: TaxonomyTwinIndex;
  },
): Promise<{
  twins: Record<string, any>[];
  similars: Record<string, any>[];
  scope: TaxonomyTwinScope | null;
}> {
  const idx = options?.index || (await getTaxonomyTwinIndex(db));
  const scope = resolveTaxonomyTwinScope(targetRow, idx);
  const baseQid = String(targetRow?.question_id || "").trim().replace(/_added_\d+$/, "");
  const baseOriginId = String(targetRow?.origin_question_id || "").trim().replace(/_added_\d+$/, "");
  const sourceLookupIds = [baseQid, baseOriginId].filter(
    (id) => id && !["null", "undefined", "fallback"].includes(id.toLowerCase()),
  );
  const sourceIdSetLower = new Set(sourceLookupIds.map((id) => id.toLowerCase()));

  if (!scope && sourceLookupIds.length === 0) return { twins: [], similars: [], scope: null };

  const selectCols = options?.selectCols || "*";
  const excludeIds = options?.excludeIds || new Set<string>();
  const excludeMain = options?.excludeMain ?? true;
  const excludeWorkbook = options?.excludeWorkbook ?? true;

  const queries: Array<PromiseLike<{ data: any[] | null; error?: any }>> = [];
  if (sourceLookupIds.length > 0) {
    queries.push(
      Promise.resolve(
        db.from("question_db").select(selectCols).in("source_question_id", sourceLookupIds).limit(200),
      ).catch(() => ({ data: null, error: true })),
      Promise.resolve(
        db.from("question_db").select(selectCols).in("parent_question_id", sourceLookupIds).limit(200),
      ).catch(() => ({ data: null, error: true })),
    );
  }
  if (scope?.thkTaxId) {
    queries.push(
      db.from("question_db").select(selectCols).eq("thk_taxonomy_id", scope.thkTaxId).limit(500),
    );
    const thkD2 = getThkD2Prefix(scope.thkTaxId);
    if (thkD2) {
      queries.push(
        db.from("question_db").select(selectCols).like("thk_taxonomy_id", `${thkD2}%`).limit(450),
      );
    }
  }
  if (scope && !scope.exactTaxId.startsWith("THK-")) {
    const allTargetCodes = Array.from(
      new Set([...scope.twinCodeSet, ...scope.allD6Codes].map((c) => c.trim().toUpperCase()).filter(Boolean)),
    ).slice(0, 300);

    // taxonomy_id 와 item_id 를 .or(...) 로 묶지 않고 개별 B-Tree IN 쿼리로 분리하여 Seq Scan 방지
    for (let i = 0; i < allTargetCodes.length; i += 150) {
      const chunk = allTargetCodes.slice(i, i + 150);
      queries.push(
        db.from("question_db").select(selectCols).in("taxonomy_id", chunk).limit(750),
        db.from("question_db").select(selectCols).in("item_id", chunk).limit(750),
      );
    }
    if (scope.sqlPrefixes.length > 0 && allTargetCodes.length <= 12) {
      for (const pf of scope.sqlPrefixes.slice(0, 4)) {
        const upperPf = pf.trim().toUpperCase();
        if (upperPf) {
          queries.push(db.from("question_db").select(selectCols).like("taxonomy_id", `${upperPf}%`).limit(450));
        }
      }
    }
  }

  const results = await Promise.all(queries);
  const rawMap = new Map<string, Record<string, any>>();
  for (const res of results) {
    if (res.error) continue;
    for (const r of res.data || []) {
      const qid = String(r?.question_id || "").trim().replace(/_added_\d+$/, "");
      if (!qid || qid === baseQid || excludeIds.has(qid)) continue;
      if (r.is_hidden === true || r.is_hidden === "Y" || r.is_hidden === "true") continue;
      if (isAssessmentRow(r)) continue;
      if (!rawMap.has(qid)) rawMap.set(qid, r);
    }
  }

  const lineage = options?.lineage || (await fetchSupersededLineageInfo(db));
  const latestPool = filterLatestQuestionsAcrossPool(Array.from(rawMap.values()), { lineage });

  const filtered = latestPool.filter((r) => {
    if (isAssessmentRow(r)) return false;
    if (excludeMain && excludeWorkbook) return isAllowedTwinCandidatePoolRow(r, idx);
    if (excludeMain && isMainTextbookRow(r, idx)) return false;
    if (excludeWorkbook && isWorkbookRow(r, idx)) return false;
    return true;
  });

  const thkD2 = getThkD2Prefix(scope?.thkTaxId);
  const scoreTwinPriority = (r: Record<string, any>): number => {
    if (isDirectSourceOfTarget(r, sourceIdSetLower)) return -30;
    if (!scope?.thkTaxId) return 0;
    const ct = sanitizeTaxCode(r?.thk_taxonomy_id);
    const curr = classifyCurriculumOnly(r, scope, idx);
    if (ct && ct === scope.thkTaxId) {
      if (curr === "TWIN") return 0;
      if (curr === "SIMILAR") return 1;
      return 2;
    }
    if (ct && thkD2 && ct.startsWith(thkD2)) return 5;
    return 100;
  };
  const scoreSimPriority = (r: Record<string, any>): number => {
    if (isDirectSourceOfTarget(r, sourceIdSetLower)) return -30;
    if (!scope?.thkTaxId) return 0;
    const ct = sanitizeTaxCode(r?.thk_taxonomy_id);
    const curr = classifyCurriculumOnly(r, scope, idx);
    if (ct && thkD2 && ct !== scope.thkTaxId && ct.startsWith(thkD2)) {
      return curr === "SIMILAR" ? 0 : 1;
    }
    if (ct && ct === scope.thkTaxId) return 3;
    return 100;
  };

  const twins: Record<string, any>[] = [];
  const similars: Record<string, any>[] = [];
  for (const r of filtered) {
    if (isDirectSourceOfTarget(r, sourceIdSetLower)) {
      const dKind = inferDirectSourceVariantKind(r);
      if (dKind === "SIMILAR") similars.push(r);
      else twins.push(r);
      continue;
    }
    if (!scope) continue;
    const kind = classifyCandidateByTaxonomy(r, scope, idx);
    if (kind === "TWIN") {
      twins.push(r);
      if (
        scope.thkTaxId &&
        !scope.exactTaxId.startsWith("THK-") &&
        sanitizeTaxCode(r?.thk_taxonomy_id) === scope.thkTaxId &&
        classifyCurriculumOnly(r, scope, idx) !== "TWIN"
      ) {
        similars.push(r);
      }
    } else if (kind === "SIMILAR") {
      similars.push(r);
    }
  }

  twins.sort((a, b) => scoreTwinPriority(a) - scoreTwinPriority(b));
  similars.sort((a, b) => scoreSimPriority(a) - scoreSimPriority(b));

  return { twins, similars, scope };
}

/**
 * 오답유사 클리닉(반 일괄 생성 / 학생 개별 마법사) 전용 순수 분류 깊이 매칭기
 * - 기존 get_clinic_matches RPC 가 고정 parent_question_id 에 의존하거나 본교재 문항을 섞어 반환하던 문제 해결
 * - 주교재 제외 / 워크북 제외 필터를 문항 개수 추출 전에 먼저 적용
 */
export async function matchClinicQuestionsByTaxonomy(params: {
  supabase: SupabaseClient;
  targetQids: string[];
  twinCount: number;
  simCount: number;
  diffOption: string; // "그대로" | "더 쉽게" | "더 어렵게"
  excludeOriginal: boolean;
  excludeMain: boolean;
  excludeWorkbook: boolean;
  maxTypeLimit: number;
  isLimitActive: boolean;
}): Promise<string[]> {
  const {
    supabase,
    targetQids,
    twinCount,
    simCount,
    diffOption,
    excludeOriginal,
    excludeMain,
    excludeWorkbook,
    maxTypeLimit,
    isLimitActive,
  } = params;

  const cleanTargetIds = Array.from(
    new Set(targetQids.map((id) => String(id || "").trim().replace(/_added_\d+$/, "")).filter(Boolean)),
  );
  if (cleanTargetIds.length === 0) return [];

  const [idx, lineage] = await Promise.all([
    getTaxonomyTwinIndex(supabase),
    fetchSupersededLineageInfo(supabase),
  ]);

  const targetMap = new Map<string, Record<string, any>>();
  for (let i = 0; i < cleanTargetIds.length; i += 200) {
    const chunk = cleanTargetIds.slice(i, i + 200);
    const { data } = await supabase
      .from("question_db")
      .select(
        "question_id, item_id, taxonomy_id, sub_taxonomy_id, thk_taxonomy_id, difficulty, solving_probability, derivation_type, problem_type, question_number, book_name, source_book_name, pdf_source, is_hidden",
      )
      .in("question_id", chunk);
    for (const r of data || []) {
      if (r?.question_id) targetMap.set(String(r.question_id).trim(), r);
    }
  }

  // taxonomy_id 가 비어 있는 원본 문항은 textbook_question 에서 보강
  const missingTaxIds = cleanTargetIds.filter((id) => {
    const r = targetMap.get(id);
    return r && !sanitizeTaxCode(r.taxonomy_id) && !sanitizeTaxCode(r.item_id);
  });
  if (missingTaxIds.length > 0) {
    const { data: tqRows } = await supabase
      .from("textbook_question")
      .select("question_id, taxonomy_id, sub_taxonomy_id, thk_taxonomy_id")
      .in("question_id", missingTaxIds);
    for (const tq of tqRows || []) {
      const target = targetMap.get(String(tq?.question_id || "").trim());
      if (target && !target.taxonomy_id && tq.taxonomy_id) {
        target.taxonomy_id = tq.taxonomy_id;
        target.sub_taxonomy_id = target.sub_taxonomy_id || tq.sub_taxonomy_id;
        target.thk_taxonomy_id = target.thk_taxonomy_id || tq.thk_taxonomy_id;
      }
    }
  }

  const scopesByTarget = new Map<string, TaxonomyTwinScope>();
  const allTwinCodes = new Set<string>();
  const allD6Codes = new Set<string>();
  const allThkExactCodes = new Set<string>();
  const allThkPrefixes = new Set<string>();

  for (const id of cleanTargetIds) {
    const row = targetMap.get(id);
    if (!row) continue;
    const sc = resolveTaxonomyTwinScope(row, idx);
    if (!sc) continue;
    scopesByTarget.set(id, sc);
    if (sc.thkTaxId) {
      if (twinCount > 0 || simCount > 0) allThkExactCodes.add(sc.thkTaxId);
      const d2 = getThkD2Prefix(sc.thkTaxId);
      if (simCount > 0 && d2) allThkPrefixes.add(d2);
    }
    if (sc.exactTaxId.startsWith("THK-")) {
      sc.sqlPrefixes.forEach((p) => allThkPrefixes.add(p));
    } else {
      if (twinCount > 0) sc.twinCodeSet.forEach((c) => allTwinCodes.add(c));
      if (simCount > 0) sc.allD6Codes.forEach((c) => allD6Codes.add(c));
    }
  }

  const lightCols =
    "question_id, origin_question_id, source_question_id, parent_question_id, item_id, taxonomy_id, sub_taxonomy_id, thk_taxonomy_id, difficulty, solving_probability, derivation_type, problem_type, question_number, book_name, source_book_name, pdf_source, raw_source_tags, is_hidden";

  const poolQueries: Array<PromiseLike<{ data: any[] | null; error?: any }>> = [];
  for (let i = 0; i < cleanTargetIds.length; i += 150) {
    const chunk = cleanTargetIds.slice(i, i + 150);
    poolQueries.push(
      Promise.resolve(
        supabase.from("question_db").select(lightCols).in("source_question_id", chunk).limit(600),
      ).catch(() => ({ data: null, error: true })),
    );
  }
  const twinArr = Array.from(allTwinCodes);
  for (let i = 0; i < twinArr.length; i += 150) {
    const chunk = twinArr.slice(i, i + 150);
    poolQueries.push(
      supabase.from("question_db").select(lightCols).in("taxonomy_id", chunk).limit(700),
      supabase.from("question_db").select(lightCols).in("item_id", chunk).limit(700),
    );
  }

  const d6OnlyArr = Array.from(allD6Codes).filter((c) => !allTwinCodes.has(c));
  for (let i = 0; i < d6OnlyArr.length; i += 150) {
    const chunk = d6OnlyArr.slice(i, i + 150);
    poolQueries.push(
      supabase.from("question_db").select(lightCols).in("taxonomy_id", chunk).limit(800),
      supabase.from("question_db").select(lightCols).in("item_id", chunk).limit(800),
    );
  }

  const thkExactArr = Array.from(allThkExactCodes);
  for (let i = 0; i < thkExactArr.length; i += 150) {
    const chunk = thkExactArr.slice(i, i + 150);
    poolQueries.push(
      supabase.from("question_db").select(lightCols).in("thk_taxonomy_id", chunk).limit(700),
    );
  }

  for (const pf of Array.from(allThkPrefixes).slice(0, 12)) {
    const upperPf = pf.trim().toUpperCase();
    if (upperPf) {
      poolQueries.push(
        supabase.from("question_db").select(lightCols).like("thk_taxonomy_id", `${upperPf}%`).limit(450),
      );
    }
  }

  const poolResults = await Promise.all(poolQueries);
  const candMap = new Map<string, Record<string, any>>();
  for (const res of poolResults) {
    if (res.error) continue;
    for (const r of res.data || []) {
      const qid = String(r?.question_id || "").trim();
      if (!qid) continue;
      if (r.is_hidden === true || r.is_hidden === "Y" || r.is_hidden === "true") continue;
      if (isConfidentialQuestionObj(r)) continue;
      if (!candMap.has(qid)) candMap.set(qid, r);
    }
  }

  const latestPool = filterLatestQuestionsAcrossPool(Array.from(candMap.values()), { lineage }).filter((r) => {
    if (isAssessmentRow(r)) return false;
    if (excludeMain && excludeWorkbook) return isAllowedTwinCandidatePoolRow(r, idx);
    if (excludeMain && isMainTextbookRow(r, idx)) return false;
    if (excludeWorkbook && isWorkbookRow(r, idx)) return false;
    return true;
  });

  // 코드별 빠른 후보 버킷 인덱싱 (직접 출처 ID + 교과 코드 + 사고력 thk_taxonomy_id 코드)
  const byDirectSourceLower = new Map<string, Record<string, any>[]>();
  const byPrimaryCode = new Map<string, Record<string, any>[]>();
  const byCatCode = new Map<string, Record<string, any>[]>();
  const byThkCode = new Map<string, Record<string, any>[]>();
  const byThkD2Code = new Map<string, Record<string, any>[]>();
  for (const r of latestPool) {
    const tags = parseTagsObject(r.raw_source_tags);
    const directSrc = String(
      r.source_question_id || tags?.generated_from?.question_id || r.parent_question_id || "",
    )
      .trim()
      .replace(/_added_\d+$/i, "")
      .toLowerCase();
    if (directSrc) {
      const dsList = byDirectSourceLower.get(directSrc) || [];
      dsList.push(r);
      byDirectSourceLower.set(directSrc, dsList);
    }

    const thkCode = sanitizeTaxCode(r.thk_taxonomy_id);
    if (thkCode) {
      const tList = byThkCode.get(thkCode) || [];
      tList.push(r);
      byThkCode.set(thkCode, tList);
      const d2 = getThkD2Prefix(thkCode);
      if (d2) {
        const d2List = byThkD2Code.get(d2) || [];
        d2List.push(r);
        byThkD2Code.set(d2, d2List);
      }
    }

    const pCode = sanitizeTaxCode(r.taxonomy_id) || sanitizeTaxCode(r.item_id) || thkCode;
    if (!pCode) continue;
    const list1 = byPrimaryCode.get(pCode) || [];
    list1.push(r);
    byPrimaryCode.set(pCode, list1);

    const cCode = resolveCategoryIdForTax(pCode, idx);
    if (cCode) {
      const list2 = byCatCode.get(cCode) || [];
      list2.push(r);
      byCatCode.set(cCode, list2);
    }
  }

  const usedQids = new Set<string>(excludeOriginal ? cleanTargetIds : []);
  const typeCounter = new Map<string, number>();
  const outIds: string[] = [];

  const canUseForType = (row: Record<string, any>): boolean => {
    if (!isLimitActive || maxTypeLimit <= 0) return true;
    const taxKey = sanitizeTaxCode(row.taxonomy_id) || sanitizeTaxCode(row.item_id);
    if (!taxKey) return true;
    return (typeCounter.get(taxKey) || 0) < maxTypeLimit;
  };
  const markUsed = (row: Record<string, any>) => {
    const qid = String(row.question_id || "").trim();
    usedQids.add(qid);
    const taxKey = sanitizeTaxCode(row.taxonomy_id) || sanitizeTaxCode(row.item_id);
    if (taxKey) typeCounter.set(taxKey, (typeCounter.get(taxKey) || 0) + 1);
    outIds.push(qid);
  };

  const scoreDiff = (baseRank: number, candRank: number): number => {
    if (diffOption === "더 쉽게") {
      const want = Math.max(1, baseRank - 1);
      return candRank <= baseRank ? Math.abs(candRank - want) : 10 + (candRank - baseRank);
    }
    if (diffOption === "더 어렵게") {
      const want = Math.min(5, baseRank + 1);
      return candRank >= baseRank ? Math.abs(candRank - want) : 10 + (baseRank - candRank);
    }
    return Math.abs(candRank - baseRank);
  };

  for (const targetId of cleanTargetIds) {
    const baseRow = targetMap.get(targetId);
    if (!baseRow) continue;

    if (!excludeOriginal && !usedQids.has(targetId) && !isConfidentialQuestionObj(baseRow)) {
      const blockedOrig =
        (excludeMain && isMainTextbookRow(baseRow, idx)) || (excludeWorkbook && isWorkbookRow(baseRow, idx));
      if (!blockedOrig && canUseForType(baseRow)) {
        markUsed(baseRow);
      }
    }

    const sc = scopesByTarget.get(targetId);
    const targetLower = targetId.toLowerCase();
    const targetIdSetLower = new Set([targetLower]);
    const directList = byDirectSourceLower.get(targetLower) || [];
    if (!sc && directList.length === 0) continue;
    const baseRank = diffToRank(baseRow.difficulty, baseRow.solving_probability);

    // 1) 쌍둥이 추출 (현재 문항 직접 출처 최우선 -> thk_taxonomy_id 일치 -> 동일 depth8 / 초1·2 동일 depth6)
    if (twinCount > 0) {
      const twinSet = new Map<string, Record<string, any>>();
      for (const r of directList) {
        const qid = String(r.question_id || "").trim();
        if (qid && !usedQids.has(qid) && inferDirectSourceVariantKind(r) === "TWIN") {
          twinSet.set(qid, r);
        }
      }
      if (sc?.thkTaxId) {
        for (const r of byThkCode.get(sc.thkTaxId) || []) {
          const qid = String(r.question_id || "").trim();
          if (qid && !usedQids.has(qid) && classifyCandidateByTaxonomy(r, sc, idx) === "TWIN") {
            twinSet.set(qid, r);
          }
        }
      }
      if (sc) {
        for (const tc of sc.twinCodeSet) {
          for (const r of byPrimaryCode.get(tc) || []) {
            const qid = String(r.question_id || "").trim();
            if (qid && !usedQids.has(qid) && classifyCandidateByTaxonomy(r, sc, idx) === "TWIN") {
              twinSet.set(qid, r);
            }
          }
        }
      }
      const twinScore = (r: Record<string, any>) => {
        const diffPart = scoreDiff(baseRank, diffToRank(r.difficulty, r.solving_probability));
        if (isDirectSourceOfTarget(r, targetIdSetLower)) return -100 + diffPart;
        const isThk = Boolean(sc?.thkTaxId && sanitizeTaxCode(r.thk_taxonomy_id) === sc.thkTaxId);
        return (isThk ? 0 : 100) + diffPart;
      };
      const twinCands = shuffleInPlace(Array.from(twinSet.values())).sort(
        (a, b) => twinScore(a) - twinScore(b),
      );
      let picked = 0;
      for (const c of twinCands) {
        if (picked >= twinCount) break;
        if (!canUseForType(c)) continue;
        markUsed(c);
        picked++;
      }
    }

    // 2) 유사 추출 (현재 문항 직접 출처 최우선 -> 사고력 중분류 THK-XX-YY 일치 -> 교과 depth6 / 초1·2 depth5 유사)
    if (simCount > 0) {
      const simSet = new Map<string, Record<string, any>>();
      for (const r of directList) {
        const qid = String(r.question_id || "").trim();
        if (qid && !usedQids.has(qid) && inferDirectSourceVariantKind(r) === "SIMILAR") {
          simSet.set(qid, r);
        }
      }
      const thkD2 = getThkD2Prefix(sc?.thkTaxId);
      if (sc && thkD2) {
        for (const r of byThkD2Code.get(thkD2) || []) {
          const qid = String(r.question_id || "").trim();
          if (!qid || usedQids.has(qid)) continue;
          const kind = classifyCandidateByTaxonomy(r, sc, idx);
          const isThkVariation =
            sc.thkTaxId &&
            sanitizeTaxCode(r.thk_taxonomy_id) === sc.thkTaxId &&
            classifyCurriculumOnly(r, sc, idx) !== "TWIN";
          if (kind === "SIMILAR" || isThkVariation) {
            simSet.set(qid, r);
          }
        }
      }
      if (sc) {
        for (const scCode of sc.similarCodeSet) {
          for (const r of byPrimaryCode.get(scCode) || []) {
            const qid = String(r.question_id || "").trim();
            if (qid && !usedQids.has(qid) && classifyCandidateByTaxonomy(r, sc, idx) === "SIMILAR") {
              simSet.set(qid, r);
            }
          }
        }
        for (const catCode of sc.similarCatIdSet) {
          for (const r of byCatCode.get(catCode) || []) {
            const qid = String(r.question_id || "").trim();
            if (qid && !usedQids.has(qid) && classifyCandidateByTaxonomy(r, sc, idx) === "SIMILAR") {
              simSet.set(qid, r);
            }
          }
        }
      }
      const simScore = (r: Record<string, any>) => {
        const diffPart = scoreDiff(baseRank, diffToRank(r.difficulty, r.solving_probability));
        if (isDirectSourceOfTarget(r, targetIdSetLower)) return -100 + diffPart;
        const candThk = sanitizeTaxCode(r.thk_taxonomy_id);
        const isThkSim = Boolean(thkD2 && candThk && candThk.startsWith(thkD2));
        return (isThkSim ? 0 : 100) + diffPart;
      };
      const simCands = shuffleInPlace(Array.from(simSet.values())).sort(
        (a, b) => simScore(a) - simScore(b),
      );
      let picked = 0;
      for (const c of simCands) {
        if (picked >= simCount) break;
        if (!canUseForType(c)) continue;
        markUsed(c);
        picked++;
      }
    }
  }

  return outIds;
}
