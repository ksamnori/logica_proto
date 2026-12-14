// src/app/(dashboard)/taxonomy-editor/taxonomyUtils.ts
import { supabase } from "@/lib/supabase";
import { normalizeMasterCategories } from "@/lib/normalize";

export const taxSort = (a: string, b: string) => {
  const order: Record<string, number> = { '초등학교': 1, '중학교': 2, '고등학교': 3 };
  if (order[a] && order[b] && order[a] !== order[b]) return order[a] - order[b];
  return String(a).localeCompare(String(b), 'ko', { numeric: true });
};

export const generateUUID = () => {
  if (typeof crypto !== 'undefined' && crypto.randomUUID) return crypto.randomUUID();
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function(c) {
    const r = Math.random() * 16 | 0, v = c === 'x' ? r : ((r & 0x3) | 0x8);
    return v.toString(16);
  });
};

export const formatQNum = (qNum: string | number, subNum?: string | number) => {
  let numStr = String(qNum || "").trim().replace(/-0$/, '');
  
  if (subNum !== undefined && subNum !== null && String(subNum).trim() !== "") {
    const cleanSubNum = String(subNum).replace(/[()]/g, '').trim();
    if (cleanSubNum !== "") {
      numStr = `${numStr}-${cleanSubNum}`;
    }
  }
  
  return numStr.replace(/-0$/, '');
};

export const parseNatural = (str: string) => {
  return String(str || "")
    .match(/(\d+)|(\D+)/g)
    ?.map(part => {
      const num = parseInt(part, 10);
      return isNaN(num) ? part : num;
    }) || [];
};

export const compareNatural = (strA: string, strB: string) => {
  const partsA = parseNatural(strA);
  const partsB = parseNatural(strB);
  
  const len = Math.max(partsA.length, partsB.length);
  for (let i = 0; i < len; i++) {
    const partA = partsA[i];
    const partB = partsB[i];
    
    if (partA === undefined) return -1;
    if (partB === undefined) return 1;
    
    if (typeof partA === 'number' && typeof partB === 'number') {
      if (partA !== partB) return partA - partB; 
    } else if (typeof partA === 'string' && typeof partB === 'string') {
      const cmp = String(partA).localeCompare(String(partB));
      if (cmp !== 0) return cmp; 
    } else {
      return typeof partA === 'number' ? -1 : 1;
    }
  }
  return 0;
};

export const sortQuestionsList = (data: any[]) => {
  return [...data].sort((a, b) => {
    const parsePage = (p1: any, p2: any) => {
      const v1 = parseInt(String(p1 ?? "").replace(/\D/g, ""), 10);
      if (!isNaN(v1) && v1 > 0) return v1;
      const v2 = parseInt(String(p2 ?? ""), 10);
      if (!isNaN(v2) && v2 > 0) return v2;
      return 99999;
    };
    const pageA = parsePage(a._tq_page_number ?? a.final_printed_page, a.detected_page_num);
    const pageB = parsePage(b._tq_page_number ?? b.final_printed_page, b.detected_page_num);
    if (pageA !== pageB) return pageA - pageB;

    const soA = Number(a._tq_sort_order ?? a.sort_order ?? 0);
    const soB = Number(b._tq_sort_order ?? b.sort_order ?? 0);
    if (soA > 0 && soB > 0 && soA !== soB) return soA - soB;

    const qA = String(a._tq_question_number ?? a.question_number ?? "").trim().replace(/-0$/, "");
    const qB = String(b._tq_question_number ?? b.question_number ?? "").trim().replace(/-0$/, "");
    const qCmp = compareNatural(qA, qB);
    if (qCmp !== 0) return qCmp;

    const subA = parseInt(String(a._tq_sub_num ?? a.sub_num ?? "0").replace(/\D/g, ""), 10) || 0;
    const subB = parseInt(String(b._tq_sub_num ?? b.sub_num ?? "0").replace(/\D/g, ""), 10) || 0;
    if (subA !== subB) return subA - subB;

    const ssubA = parseInt(String(a._tq_sub_sub_num ?? a.sub_sub_num ?? "0").replace(/\D/g, ""), 10) || 0;
    const ssubB = parseInt(String(b._tq_sub_sub_num ?? b.sub_sub_num ?? "0").replace(/\D/g, ""), 10) || 0;
    return ssubA - ssubB;
  });
};

// 🌟 [초고속 병렬 로더] HEAD 카운트 후 8개 동시 range 요청으로 직렬 루프 병목 제거 + push() 메모리 최적화
export const fetchAllRows = async (
  tableName: string,
  selectQuery: string = '*',
  filterCol?: string,
  filterVal?: string,
  onProgress?: (loaded: number, total: number) => void
) => {
  const step = 1000;
  const concurrency = 6;

  const applyOrder = (q: any) => {
    if (tableName === 'question_db') {
      return q.order('question_id', { ascending: true });
    }
    if (tableName === 'textbook_question') {
      return q.order('tq_id', { ascending: true });
    }
    if (tableName === 'textbook') {
      return q.order('book_id', { ascending: true });
    }
    if (tableName === 'master_category') {
      return q.order('category_id', { ascending: true });
    }
    if (tableName === 'master_item') {
      return q.order('item_id', { ascending: true });
    }
    if (tableName === 'thinking_category') {
      return q.order('sort_order', { ascending: true }).order('category_id', { ascending: true });
    }
    return q;
  };

  let countQuery = supabase.from(tableName).select('*', { count: 'exact', head: true });
  if (filterCol && filterVal !== undefined) {
    countQuery = countQuery.eq(filterCol, filterVal);
  }
  const { count, error: countErr } = await countQuery;

  const allData: any[] = [];

  if (!countErr && count !== null) {
    if (count === 0) {
      onProgress?.(0, 0);
      return [];
    }
    const totalPages = Math.ceil(count / step);
    const chunks: any[][] = new Array(totalPages);
    let loaded = 0;

    for (let p = 0; p < totalPages; p += concurrency) {
      const wave = Math.min(concurrency, totalPages - p);
      await Promise.all(
        Array.from({ length: wave }, async (_, idx) => {
          const pageIndex = p + idx;
          const start = pageIndex * step;
          let rows: any[] = [];
          for (let attempt = 1; attempt <= 3; attempt++) {
            let q = supabase.from(tableName).select(selectQuery);
            if (filterCol && filterVal !== undefined) {
              q = q.eq(filterCol, filterVal);
            }
            q = applyOrder(q).range(start, start + step - 1);
            const { data, error }: any = await q;
            if (!error && data) {
              rows = data;
              break;
            }
            if (attempt === 3 && error) {
              console.error(`${tableName} 로드 실패 (page ${pageIndex}):`, error);
            } else {
              await new Promise((r) => setTimeout(r, 150 * attempt));
            }
          }
          chunks[pageIndex] = rows;
          loaded += rows.length;
          onProgress?.(Math.min(loaded, count), count);
        })
      );
    }

    for (const c of chunks) {
      if (c && c.length > 0) allData.push(...c);
    }
  } else {
    let start = 0;
    let hasMore = true;
    while (hasMore) {
      let query = supabase.from(tableName).select(selectQuery);
      if (filterCol && filterVal !== undefined) {
        query = query.eq(filterCol, filterVal);
      }
      query = applyOrder(query).range(start, start + step - 1);
      const { data, error } = await query;
      if (error) {
        console.error(`${tableName} 로드 실패:`, error);
        break;
      }
      if (data && data.length > 0) {
        allData.push(...data);
        start += step;
      }
      if (!data || data.length < step) hasMore = false;
    }
  }

  if (tableName === 'master_category') {
    return normalizeMasterCategories(allData);
  }
  return allData;
};

export const getCleanUrl = (url: string) => {
  if (!url || url === 'null' || url === 'undefined') return '';
  let validUrl = String(url).trim();
  
  if (validUrl.startsWith('[')) {
    try {
      const parsed = JSON.parse(validUrl);
      if (Array.isArray(parsed) && parsed.length > 0) {
        validUrl = String(parsed[0]).trim();
      }
    } catch(e) {}
  }
  
  validUrl = validUrl
    .replace(/^["']|["']$/g, '')
    .trim()
    .replace(/\/storage\/v1\/object\/public\/system_images\/questions\//g, '/storage/v1/object/public/question_images/');
  const lowerUrl = validUrl.toLowerCase();
  
  if (validUrl && validUrl !== 'null' && !lowerUrl.startsWith('http') && !lowerUrl.startsWith('data:image') && !lowerUrl.startsWith('blob:')) {
    const cleanPath = validUrl.replace(/^\/+/, '').replace(/^(?:system_images\/questions\/|question_images\/|questions\/)/, '');
    const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://kfwlmbwornivkrvoeqdh.supabase.co";
    validUrl = `${baseUrl}/storage/v1/object/public/question_images/${cleanPath}`;
  }
  
  return validUrl;
};