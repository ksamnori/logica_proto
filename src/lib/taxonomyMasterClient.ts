// src/lib/taxonomyMasterClient.ts
// 브라우저·클라이언트 공용 단일 분류 마스터 로더 (/api/taxonomy-master 연동)
// - 기존 하드코딩 Storage JSON(Master_Category.json / Master_Item.json) 및 페이지별 중복 DB 페이지네이션을 대체합니다.
// - 1단계: 탭 내 메모리 캐시 (3분 이내 0ms 즉시 반환 + 동시 마운트 요청 단일 Promise 합류)
// - 2단계: sessionStorage 버전 해시 검증 (?clientVersion=... -> 변경 없으면 80B 응답으로 즉시 재사용, 변경 시 최신본 자동 교체)
// - 3단계: API 장애 시에만 DB 테이블 직접 조회 폴백 (Storage JSON 의존 0%)

import { supabase } from "@/lib/supabase";
import { normalizeMasterCategories } from "@/lib/normalize";
import { THINKING_CATEGORIES } from "@/app/(dashboard)/pdf-parser/thinkingcategories";
import type {
  UnifiedMasterCategoryRow,
  UnifiedMasterItemRow,
  UnifiedThinkingCategoryRow,
} from "@/lib/taxonomyMasterServer";

export interface ClientTaxonomyMasterData {
  version: string;
  fetchedAt: number;
  categories: UnifiedMasterCategoryRow[];
  items: UnifiedMasterItemRow[];
  thinking: UnifiedThinkingCategoryRow[];
}

const SESSION_STORAGE_KEY = "logica_unified_taxonomy_master_v2";
const LEGACY_SESSION_KEYS = [
  "logica_taxonomy_master_cache_v1",
  "logica_thinking_category_cache_v1",
];
const MEMORY_FRESH_TTL_MS = 3 * 60 * 1000;

let memoryCache: ClientTaxonomyMasterData | null = null;
let inflightLoad: Promise<ClientTaxonomyMasterData> | null = null;
let legacyCleaned = false;

function cleanupLegacyStorageKeys(): void {
  if (legacyCleaned || typeof window === "undefined") return;
  legacyCleaned = true;
  try {
    for (const k of LEGACY_SESSION_KEYS) {
      window.sessionStorage.removeItem(k);
      window.localStorage.removeItem(k);
    }
  } catch {
    // storage 비활성화 환경 무시
  }
}

function readStoredSnapshot(): ClientTaxonomyMasterData | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.version === "string" &&
      parsed.version &&
      Array.isArray(parsed.categories) &&
      parsed.categories.length > 0 &&
      Array.isArray(parsed.items) &&
      Array.isArray(parsed.thinking)
    ) {
      return {
        version: parsed.version,
        fetchedAt: Number(parsed.fetchedAt) || Date.now(),
        categories: parsed.categories,
        items: parsed.items,
        thinking: parsed.thinking,
      };
    }
  } catch {
    // 파싱 실패 무시
  }
  return null;
}

function writeStoredSnapshot(data: ClientTaxonomyMasterData): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // 용량 한도 초과 시 메모리 캐시만 유지
  }
}

export function invalidateClientTaxonomyMasterCache(): void {
  memoryCache = null;
  inflightLoad = null;
  if (typeof window !== "undefined") {
    try {
      window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
      for (const k of LEGACY_SESSION_KEYS) {
        window.sessionStorage.removeItem(k);
      }
    } catch {
      // ignore
    }
  }
}

async function fallbackFetchDirectFromDb(): Promise<ClientTaxonomyMasterData> {
  const fetchPaged = async (table: string, cols: string, orderCol: string) => {
    const out: any[] = [];
    const step = 1000;
    for (let from = 0; ; from += step) {
      const { data, error } = await supabase
        .from(table)
        .select(cols)
        .order(orderCol, { ascending: true })
        .range(from, from + step - 1);
      if (error) throw error;
      if (!data || data.length === 0) break;
      out.push(...data);
      if (data.length < step) break;
    }
    return out;
  };

  const [rawCats, rawItems, rawThk] = await Promise.all([
    fetchPaged(
      "master_category",
      "category_id, curriculum_version, depth1, depth2, depth3, depth4, depth5, depth6, depth7, full_path",
      "category_id"
    ),
    fetchPaged(
      "master_item",
      "item_id, category_id, depth6, depth8, type",
      "item_id"
    ),
    supabase
      .from("thinking_category")
      .select("category_id, depth1, depth2, depth3, full_path, sort_order, is_active")
      .order("sort_order", { ascending: true })
      .order("category_id", { ascending: true })
      .then(
        (res) => (res.error ? [] : res.data || []),
        () => []
      ),
  ]);

  const categories = normalizeMasterCategories(rawCats) as UnifiedMasterCategoryRow[];
  const items: UnifiedMasterItemRow[] = (rawItems || []).map((r: any) => ({
    item_id: String(r.item_id || "").trim(),
    category_id: String(r.category_id || "").trim(),
    depth6: r.depth6 ? String(r.depth6).trim() : null,
    depth8: r.depth8 ? String(r.depth8).trim() : null,
    type: r.type ? String(r.type).trim() : null,
  }));
  const thkSrc =
    Array.isArray(rawThk) && rawThk.length > 0
      ? rawThk.filter((t: any) => t.is_active !== false)
      : THINKING_CATEGORIES;
  const thinking: UnifiedThinkingCategoryRow[] = thkSrc.map((t: any, idx: number) => ({
    category_id: String(t.category_id || "").trim(),
    depth1: String(t.depth1 || "").trim(),
    depth2: String(t.depth2 || "").trim(),
    depth3: String(t.depth3 || "").trim(),
    full_path:
      String(t.full_path || "").trim() ||
      [t.depth1, t.depth2, t.depth3].filter(Boolean).join(" > "),
    sort_order: typeof t.sort_order === "number" ? t.sort_order : (idx + 1) * 10,
    is_active: t.is_active !== false,
  }));

  return {
    version: `fallback-${categories.length}-${items.length}-${thinking.length}`,
    fetchedAt: Date.now(),
    categories,
    items,
    thinking,
  };
}

export async function fetchUnifiedTaxonomyMaster(options?: {
  forceRefresh?: boolean;
}): Promise<ClientTaxonomyMasterData> {
  cleanupLegacyStorageKeys();
  const forceRefresh = Boolean(options?.forceRefresh);

  if (
    !forceRefresh &&
    memoryCache &&
    Date.now() - memoryCache.fetchedAt < MEMORY_FRESH_TTL_MS
  ) {
    return memoryCache;
  }

  if (!forceRefresh && inflightLoad) {
    return inflightLoad;
  }

  inflightLoad = (async () => {
    try {
      const stored = !forceRefresh ? readStoredSnapshot() : null;
      const qs = new URLSearchParams();
      if (forceRefresh) {
        qs.set("refresh", "1");
      } else if (stored?.version) {
        qs.set("clientVersion", stored.version);
      }

      const url = `/api/taxonomy-master${qs.toString() ? `?${qs.toString()}` : ""}`;
      const res = await fetch(url, { cache: "no-store" });
      const json = await res.json().catch(() => null);

      if (res.ok && json?.success) {
        if (json.unchanged && stored) {
          const refreshedStored: ClientTaxonomyMasterData = {
            ...stored,
            version: String(json.version || stored.version),
            fetchedAt: Date.now(),
          };
          memoryCache = refreshedStored;
          return refreshedStored;
        }

        if (Array.isArray(json.categories) && Array.isArray(json.items)) {
          const fresh: ClientTaxonomyMasterData = {
            version: String(json.version || `v1-${Date.now()}`),
            fetchedAt: Date.now(),
            categories: json.categories,
            items: json.items,
            thinking: Array.isArray(json.thinking) ? json.thinking : [],
          };
          memoryCache = fresh;
          writeStoredSnapshot(fresh);
          return fresh;
        }
      }

      if (stored) {
        memoryCache = stored;
        return stored;
      }

      const fallback = await fallbackFetchDirectFromDb();
      memoryCache = fallback;
      return fallback;
    } catch {
      const stored = readStoredSnapshot();
      if (stored) {
        memoryCache = stored;
        return stored;
      }
      const fallback = await fallbackFetchDirectFromDb();
      memoryCache = fallback;
      return fallback;
    } finally {
      inflightLoad = null;
    }
  })();

  return inflightLoad;
}
