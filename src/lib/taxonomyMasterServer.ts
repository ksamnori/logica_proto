// src/lib/taxonomyMasterServer.ts
// 분류 마스터(교과 master_category / master_item + 사고력 thinking_category) 단일 정본(DB) 서버 캐시 엔진
// - Supabase Storage 정적 JSON(Master_Category.json / Master_Item.json) 의존을 완전히 제거하고,
//   오직 DB 테이블 3종만을 유일한 정본(Single Source of Truth)으로 조회·정규화하여 캐싱합니다.
// - 결정론적 콘텐츠 버전 해시(version)를 함께 산출하여, 다중 서버리스 인스턴스나 브라우저 캐시에서도
//   분류 신설·이름 변경·삭제 직후 버전 불일치를 즉시 감지해 최신 분류표로 자동 교체할 수 있습니다.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { normalizeMasterCategories } from "@/lib/normalize";
import {
  THINKING_CATEGORIES,
  type ThinkingCategoryItem,
} from "@/app/(dashboard)/pdf-parser/thinkingcategories";

export interface UnifiedMasterCategoryRow {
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
  is_outdated?: boolean;
}

export interface UnifiedMasterItemRow {
  item_id: string;
  category_id: string;
  depth6: string | null;
  depth8: string | null;
  type: string | null;
}

export interface UnifiedThinkingCategoryRow {
  category_id: string;
  depth1: string;
  depth2: string;
  depth3: string;
  full_path: string;
  sort_order: number;
  is_active: boolean;
}

export interface UnifiedTaxonomyMasterSnapshot {
  version: string;
  builtAt: number;
  categories: UnifiedMasterCategoryRow[];
  items: UnifiedMasterItemRow[];
  thinking: UnifiedThinkingCategoryRow[];
  hasTypeColumnOnItem: boolean;
  hasCurriculumVersionOnCategory: boolean;
}

const SERVER_TAXONOMY_TTL_MS = 5 * 60 * 1000;

interface GlobalTaxonomyMasterHolder {
  snapshot: UnifiedTaxonomyMasterSnapshot | null;
  inflight: Promise<UnifiedTaxonomyMasterSnapshot> | null;
}

function getGlobalTaxonomyMasterHolder(): GlobalTaxonomyMasterHolder {
  const g = globalThis as unknown as {
    __logicaUnifiedTaxonomyMasterCache?: GlobalTaxonomyMasterHolder;
  };
  if (!g.__logicaUnifiedTaxonomyMasterCache) {
    g.__logicaUnifiedTaxonomyMasterCache = {
      snapshot: null,
      inflight: null,
    };
  }
  return g.__logicaUnifiedTaxonomyMasterCache;
}

export function invalidateServerTaxonomyMasterCache(): void {
  const holder = getGlobalTaxonomyMasterHolder();
  holder.snapshot = null;
  holder.inflight = null;
}

function resolveDefaultServerDbClient(): SupabaseClient {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    "";
  if (!url || !key) {
    throw new Error(
      "Supabase 서버 연결 환경변수(NEXT_PUBLIC_SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)가 설정되지 않았습니다."
    );
  }
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function fetchAllOrderedTableRows(
  db: SupabaseClient,
  table: string,
  cols: string,
  orderCol: string
): Promise<Record<string, any>[]> {
  const step = 1000;
  const { count, error: countErr } = await db
    .from(table)
    .select("*", { count: "exact", head: true });

  if (!countErr && count !== null) {
    if (count === 0) return [];
    const totalPages = Math.ceil(count / step);
    const chunks: Record<string, any>[][] = new Array(totalPages);
    const concurrency = 6;
    for (let p = 0; p < totalPages; p += concurrency) {
      const wave = Math.min(concurrency, totalPages - p);
      await Promise.all(
        Array.from({ length: wave }, async (_, idx) => {
          const pageIdx = p + idx;
          const start = pageIdx * step;
          const { data, error } = await db
            .from(table)
            .select(cols)
            .order(orderCol, { ascending: true })
            .range(start, start + step - 1);
          if (error) throw new Error(`[${table}] 조회 오류: ${error.message}`);
          chunks[pageIdx] = (data as Record<string, any>[]) || [];
        })
      );
    }
    return chunks.flat();
  }

  const out: Record<string, any>[] = [];
  for (let start = 0; ; start += step) {
    const { data, error } = await db
      .from(table)
      .select(cols)
      .order(orderCol, { ascending: true })
      .range(start, start + step - 1);
    if (error) throw new Error(`[${table}] 조회 오류: ${error.message}`);
    const rows = (data as Record<string, any>[]) || [];
    if (rows.length === 0) break;
    out.push(...rows);
    if (rows.length < step) break;
  }
  return out;
}

function computeTaxonomyVersionHash(
  categories: UnifiedMasterCategoryRow[],
  items: UnifiedMasterItemRow[],
  thinking: UnifiedThinkingCategoryRow[]
): string {
  // Dual 32-bit FNV-1a digest (Node/Edge/Browser 공통 순수 연산, 충돌 확률 극소화)
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;

  const feed = (str: string) => {
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= c + (i & 0xff);
      h2 = Math.imul(h2, 0x85ebca6b);
    }
  };

  for (const c of categories) {
    feed(`${c.category_id}|${c.depth5}|${c.depth6}|${c.depth7}|${c.full_path}\n`);
  }
  for (const it of items) {
    feed(`${it.item_id}|${it.category_id}|${it.depth6 || ""}|${it.depth8 || ""}\n`);
  }
  for (const t of thinking) {
    feed(`${t.category_id}|${t.full_path}|${t.sort_order}\n`);
  }

  const hex1 = (h1 >>> 0).toString(16).padStart(8, "0");
  const hex2 = (h2 >>> 0).toString(16).padStart(8, "0");
  return `v1-${categories.length}-${items.length}-${thinking.length}-${hex1}${hex2}`;
}

export async function getServerTaxonomyMaster(options?: {
  db?: SupabaseClient;
  forceRefresh?: boolean;
}): Promise<UnifiedTaxonomyMasterSnapshot> {
  const forceRefresh = Boolean(options?.forceRefresh);
  const holder = getGlobalTaxonomyMasterHolder();

  if (
    !forceRefresh &&
    holder.snapshot &&
    Date.now() - holder.snapshot.builtAt < SERVER_TAXONOMY_TTL_MS
  ) {
    return holder.snapshot;
  }
  if (!forceRefresh && holder.inflight) {
    return holder.inflight;
  }

  const db = options?.db || resolveDefaultServerDbClient();

  holder.inflight = (async () => {
    try {
      const [rawCats, rawItems, rawThk] = await Promise.all([
        fetchAllOrderedTableRows(db, "master_category", "*", "category_id"),
        fetchAllOrderedTableRows(db, "master_item", "*", "item_id"),
        fetchAllOrderedTableRows(db, "thinking_category", "*", "category_id").catch(
          () => [] as Record<string, any>[]
        ),
      ]);

      const hasCurriculumVersionOnCategory =
        rawCats.length > 0 && "curriculum_version" in (rawCats[0] || {});
      const hasTypeColumnOnItem =
        rawItems.length > 0 && "type" in (rawItems[0] || {});

      const normalizedCats = normalizeMasterCategories(rawCats);
      const categories: UnifiedMasterCategoryRow[] = [];
      const seenCatUpper = new Set<string>();

      for (const r of normalizedCats) {
        const cid = String(r?.category_id || "").trim();
        if (!cid) continue;
        const upper = cid.toUpperCase();
        if (seenCatUpper.has(upper)) continue;
        seenCatUpper.add(upper);

        const cv = String(r.curriculum_version || "2022").trim();
        const d1 = String(r.depth1 || "").trim();
        const d2 = String(r.depth2 || "").trim();
        const d3 = String(r.depth3 || "").trim();
        const d4 = String(r.depth4 || "").trim();
        const d5 = String(r.depth5 || "").trim();
        const d6 = String(r.depth6 || "").trim();
        const d7 = String(r.depth7 || "").trim();

        categories.push({
          category_id: cid,
          curriculum_version: cv,
          depth1: d1,
          depth2: d2,
          depth3: d3,
          depth4: d4,
          depth5: d5,
          depth6: d6,
          depth7: d7,
          full_path:
            String(r.full_path || "").trim() ||
            [cv, d1, d2, d3, d4, d5, d6, d7].filter(Boolean).join(" > "),
          ...(typeof r.is_outdated === "boolean" ? { is_outdated: r.is_outdated } : {}),
        });
      }

      const items: UnifiedMasterItemRow[] = [];
      const seenItemUpper = new Set<string>();
      for (const r of rawItems) {
        const iid = String(r?.item_id || "").trim();
        const cid = String(r?.category_id || "").trim();
        if (!iid || !cid) continue;
        const upper = iid.toUpperCase();
        if (seenItemUpper.has(upper)) continue;
        seenItemUpper.add(upper);

        items.push({
          item_id: iid,
          category_id: cid,
          depth6: r.depth6 ? String(r.depth6).trim() : null,
          depth8: r.depth8 ? String(r.depth8).trim() : null,
          type: r.type ? String(r.type).trim() : null,
        });
      }

      const thkSource: Array<Record<string, any> | ThinkingCategoryItem> =
        rawThk.length > 0
          ? rawThk.filter((t) => t.is_active !== false)
          : (THINKING_CATEGORIES as unknown as Record<string, any>[]);

      const thinking: UnifiedThinkingCategoryRow[] = [];
      const seenThkUpper = new Set<string>();
      thkSource.forEach((t: any, idx: number) => {
        const cid = String(t?.category_id || "").trim();
        if (!cid) return;
        const upper = cid.toUpperCase();
        if (seenThkUpper.has(upper)) return;
        seenThkUpper.add(upper);

        const d1 = String(t.depth1 || "").trim();
        const d2 = String(t.depth2 || "").trim();
        const d3 = String(t.depth3 || "").trim();
        if (!d1) return;

        thinking.push({
          category_id: cid,
          depth1: d1,
          depth2: d2,
          depth3: d3,
          full_path:
            String(t.full_path || "").trim() ||
            [d1, d2, d3].filter(Boolean).join(" > "),
          sort_order:
            typeof t.sort_order === "number" ? t.sort_order : (idx + 1) * 10,
          is_active: t.is_active !== false,
        });
      });

      thinking.sort(
        (a, b) =>
          a.sort_order - b.sort_order ||
          a.category_id.localeCompare(b.category_id)
      );

      const version = computeTaxonomyVersionHash(categories, items, thinking);
      const snapshot: UnifiedTaxonomyMasterSnapshot = {
        version,
        builtAt: Date.now(),
        categories,
        items,
        thinking,
        hasTypeColumnOnItem,
        hasCurriculumVersionOnCategory,
      };

      holder.snapshot = snapshot;
      return snapshot;
    } finally {
      holder.inflight = null;
    }
  })();

  return holder.inflight;
}
