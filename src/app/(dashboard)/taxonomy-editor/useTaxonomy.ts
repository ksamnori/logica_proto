// src/app/(dashboard)/taxonomy-editor/useTaxonomy.ts
import { ACADEMY_BANK_BOOK_NAME, assignToAcademyBank } from "@/lib/academyBank";
import React, { useState, useEffect, useRef, useMemo } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { normalizeMasterCategories } from "@/lib/normalize";
import { isConfidentialExamText, isConfidentialQuestionObj } from "@/lib/confidentialExamGuard";
import {
  analyzeBookInternalDuplicates,
  buildWorkbookIndexAndDuplicates,
  type QuestionDuplicateFlag,
  type WorkbookDuplicateSummary,
} from "@/lib/questionDuplicateAnalyzer";
import {
  fetchAllowedDerivedBankQuestionIds,
  fetchSupersededLineageInfo,
  filterLatestQuestionsForBook,
  isDerivedBankBookName,
  isDraftEditionBookName,
  isDraftEditionQuestionRow,
  isPendingBatchDerivedTwinRow,
  POSTGREST_EXCLUDE_PENDING_BATCH_TWIN_OR,
  resolveCanonicalBookBundle,
} from "@/lib/questionLatestVersionFilter";
import { executeInteractiveQuestionDelete } from "@/lib/questionSafeDeleteClient";
import {
  normalizeLogicaSvgTypographyAndStyle,
  renderLogicaSvgToPngData,
  type LogicaImageStyleMode,
} from "@/lib/logicaPublisherImageStyle";
import { taxSort, generateUUID, sortQuestionsList, fetchAllRows, getCleanUrl } from "./taxonomyUtils";
import { hydrateMissingQuestionImages } from "../../exam/step2/examUtils";
import { fetchUnifiedTaxonomyMaster } from "@/lib/taxonomyMasterClient";

async function buildAuthJsonHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  try {
    const { data: sessionData } = await supabase.auth.getSession();
    const token = sessionData?.session?.access_token;
    if (token) headers["Authorization"] = `Bearer ${token}`;
  } catch {}
  return headers;
}

// 🌟 별도 파일 import 없이 기존 /api/gemini-twin (PUT) 엔드포인트를 호출하여 SERVICE_ROLE_KEY로 RLS를 우회하는 내장 헬퍼
async function uploadQuestionImageServerAction(
  imageBase64: string,
  fileName: string,
  contentType: string = "image/png"
): Promise<{ success: boolean; publicUrl?: string; error?: string }> {
  try {
    const headers = await buildAuthJsonHeaders();
    const res = await fetch("/api/gemini-twin", {
      method: "PUT",
      headers,
      body: JSON.stringify({ action: "upload_image", imageBase64, fileName, contentType }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) return { success: false, error: json?.error || `HTTP ${res.status}` };
    return json;
  } catch (e: any) {
    return { success: false, error: e?.message || "서버 업로드 요청 실패" };
  }
}

async function saveTwinsServerAction(
  twinInserts: any[]
): Promise<{ success: boolean; error?: string }> {
  try {
    const headers = await buildAuthJsonHeaders();
    const res = await fetch("/api/gemini-twin", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        action: "save_twins",
        twinInserts,
        sourceScreen: "/taxonomy-editor",
        sourceLabel: "문제 교정 에디터",
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) return { success: false, error: json?.error || `HTTP ${res.status}` };
    return json;
  } catch (e: any) {
    return { success: false, error: e?.message || "서버 저장 요청 실패" };
  }
}

async function syncTextbookRawMetadataImagesClient(
  questionId: string,
  updateData: Record<string, any>,
  textbookUpdateData?: Record<string, any>
) {
  try {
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

    if (!hasImageUpdate) {
      if (textbookUpdateData && Object.keys(textbookUpdateData).length > 0) {
        await supabase.from("textbook_question").update(textbookUpdateData).eq("question_id", questionId);
      }
      return;
    }

    const { data: tqRows } = await supabase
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
        await supabase
          .from("textbook_question")
          .update({
            ...(textbookUpdateData || {}),
            raw_metadata: meta,
          })
          .eq("tq_id", row.tq_id);
      }
    } else if (textbookUpdateData && Object.keys(textbookUpdateData).length > 0) {
      await supabase.from("textbook_question").update(textbookUpdateData).eq("question_id", questionId);
    }
  } catch (e) {
    console.warn("textbook_question raw_metadata 동기화 경고:", e);
  }
}

async function updateQuestionServerAction(
  questionId: string,
  updateData: Record<string, any>,
  textbookUpdateData?: Record<string, any>,
  auditOptions?: { changeKind?: string; actionLabel?: string }
): Promise<{ success: boolean; error?: string }> {
  try {
    const headers = await buildAuthJsonHeaders();
    const res = await fetch("/api/gemini-twin", {
      method: "PUT",
      headers,
      body: JSON.stringify({
        action: "update_question",
        questionId,
        updateData,
        textbookUpdateData,
        sourceScreen: "/taxonomy-editor",
        sourceLabel: "문제 교정 에디터",
        changeKind: auditOptions?.changeKind,
        actionLabel: auditOptions?.actionLabel,
      }),
    });
    const json = await res.json().catch(() => null);
    if (!res.ok) return { success: false, error: json?.error || `HTTP ${res.status}` };
    return json;
  } catch (e: any) {
    return { success: false, error: e?.message || "서버 업데이트 요청 실패" };
  }
}


export const isExcludedDiagnosticBookName = (name?: any): boolean => {
  return isConfidentialExamText(name);
};

// 개정 초안에서 대량 복제한 분기별 묶음('문제은행 (27Q1)' 등)은 에디터 목록·문항·쌍둥이 트리에서 모두 숨긴다
const isDraftCloneBankName = (name?: any): boolean =>
  /^문제은행\s*\(\s*27/.test(String(name ?? "").normalize("NFC").trim());

export const isExcludedEditorBookName = (name?: any, lineage?: any): boolean => {
  return isConfidentialExamText(name) || isDraftCloneBankName(name) || isDraftEditionBookName(name, lineage);
};

export const isExcludedDiagnosticQuestionRow = (q: any, lineage?: any): boolean => {
  if (
    isConfidentialQuestionObj(q) ||
    isDraftCloneBankName(q?.book_name) ||
    isDraftCloneBankName(q?.source_book_name) ||
    isDraftEditionQuestionRow(q, lineage)
  ) {
    return true;
  }
  const bundle = resolveCanonicalBookBundle(q);
  if (
    (isDerivedBankBookName(bundle) ||
      isDerivedBankBookName(q?.book_name) ||
      isDerivedBankBookName(q?.source_book_name)) &&
    isPendingBatchDerivedTwinRow(q, lineage)
  ) {
    return true;
  }
  return false;
};

// 🌟 탭 내 페이지 이동 및 재방문 시 재다운로드(수만 건 풀스캔) 방지를 위한 다계층 캐시
const MASTER_TAXONOMY_TTL_MS = 60 * 60 * 1000;
const WORKBOOKS_CACHE_KEY = "logica_taxonomy_workbooks_v9";
const LEGACY_WORKBOOKS_CACHE_KEYS = [
  "logica_taxonomy_workbooks_v4",
  "logica_taxonomy_workbooks_v5",
  "logica_taxonomy_workbooks_v6",
  "logica_taxonomy_workbooks_v7",
  "logica_taxonomy_workbooks_v8",
];
const PERMS_CACHE_KEY = "logica_taxonomy_perms_v1";
const WORKBOOKS_TTL_MS = 2 * 60 * 60 * 1000; // 2시간 로컬 캐시 (Stale-While-Revalidate)

interface CachedWorkbooksBundle {
  list: string[];
  questionDbBooks: string[];
  metaByBook: Record<string, WorkbookDuplicateSummary>;
  deepScanned?: boolean;
  updatedAt: number;
}

let cachedMasterTaxonomy: { categories: any[]; items: any[]; updatedAt: number } | null = null;
let cachedWorkbooksMemory: CachedWorkbooksBundle | null = null;
let cachedPermsMemory: { key: string; perms: { add: boolean; delete: boolean; edit: boolean; twin: boolean } } | null = null;

function persistWorkbooksCache(payload: CachedWorkbooksBundle) {
  cachedWorkbooksMemory = payload;
  try {
    const serialized = JSON.stringify(payload);
    localStorage.setItem(WORKBOOKS_CACHE_KEY, serialized);
    sessionStorage.setItem(WORKBOOKS_CACHE_KEY, serialized);
  } catch {}
}

function readPersistedWorkbooksCache(): CachedWorkbooksBundle | null {
  if (cachedWorkbooksMemory) return cachedWorkbooksMemory;
  if (typeof window === "undefined") return null;
  try {
    for (const k of LEGACY_WORKBOOKS_CACHE_KEYS) {
      localStorage.removeItem(k);
      sessionStorage.removeItem(k);
    }
  } catch {}
  try {
    const raw =
      localStorage.getItem(WORKBOOKS_CACHE_KEY) ||
      sessionStorage.getItem(WORKBOOKS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (parsed && Array.isArray(parsed.list) && parsed.list.length > 0) {
      const cleanList = parsed.list.filter((b: string) => b && !isExcludedEditorBookName(b));
      const cleanQdb = Array.isArray(parsed.questionDbBooks)
        ? parsed.questionDbBooks.filter((b: string) => b && !isExcludedEditorBookName(b))
        : cleanList;
      const cleanMeta: Record<string, WorkbookDuplicateSummary> = {};
      if (parsed.metaByBook && typeof parsed.metaByBook === "object") {
        for (const k of Object.keys(parsed.metaByBook)) {
          if (!isExcludedEditorBookName(k)) {
            cleanMeta[k] = parsed.metaByBook[k];
          }
        }
      }
      const bundle: CachedWorkbooksBundle = {
        list: cleanList,
        questionDbBooks: cleanQdb,
        metaByBook: cleanMeta,
        deepScanned: Boolean(parsed.deepScanned),
        updatedAt: Number(parsed.updatedAt) || 0,
      };
      cachedWorkbooksMemory = bundle;
      return bundle;
    }
  } catch {}
  return null;
}

export function useTaxonomy() {
  const router = useRouter();

  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [perms, setPerms] = useState({ add: false, delete: false, edit: false, twin: false });

  const [categories, setCategories] = useState<any[]>(() => cachedMasterTaxonomy?.categories || []);
  const [items, setItems] = useState<any[]>(() => cachedMasterTaxonomy?.items || []);
  const [isTaxonomyLoading, setIsTaxonomyLoading] = useState<boolean>(() => !cachedMasterTaxonomy);

  const [workbooks, setWorkbooks] = useState<string[]>(() => cachedWorkbooksMemory?.list || []);
  const [questionDbBooks, setQuestionDbBooks] = useState<string[]>(
    () => cachedWorkbooksMemory?.questionDbBooks || []
  );
  const [workbookMetaMap, setWorkbookMetaMap] = useState<Record<string, WorkbookDuplicateSummary>>(
    () => cachedWorkbooksMemory?.metaByBook || {}
  );
  const [isDeepDupScanned, setIsDeepDupScanned] = useState<boolean>(
    () => Boolean(cachedWorkbooksMemory?.deepScanned)
  );
  const [isScanningDuplicates, setIsScanningDuplicates] = useState<boolean>(false);
  const [isWorkbooksLoading, setIsWorkbooksLoading] = useState<boolean>(() => !cachedWorkbooksMemory);
  const [workbookScanProgress, setWorkbookScanProgress] = useState<number>(0);
  const fetchSeqRef = useRef<number>(0);

  const [selectedBook, setSelectedBook] = useState<string>("");
  const [rawQuestions, setQuestions] = useState<any[]>([]);
  const [showLegacyDuplicates, setShowLegacyDuplicates] = useState<boolean>(false);
  const [bookVersionContext, setBookVersionContext] = useState<{
    targetBook: string;
    placedQids: Set<string>;
    isManagedDraft: boolean;
    supersededIds: Set<string>;
  }>({
    targetBook: "",
    placedQids: new Set(),
    isManagedDraft: false,
    supersededIds: new Set(),
  });
  const [selectedQuestion, setSelectedQuestion] = useState<any | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [isFetchingQuestions, setIsFetchingQuestions] = useState(false);
  const [fetchStepMessage, setFetchStepMessage] = useState<string>("");

  const [isEditingContent, setIsEditingContent] = useState(false);
  
  // 🌟 [핵심 변경] 폼 상태에 박스(배율) 속성들을 기본값으로 추가합니다.
  const [editForm, setEditForm] = useState({ 
    page_number: '', question_number: '', sub_num: '',
    difficulty: '미지정', solving_probability: '',
    question: '', question_2: '', answer: '', 
    image_url: '', image_2_url: '', 
    answer_image_url: '', answer_image_2_url: '',
    image_box: '', image_2_box: '', answer_image_box: '',
    step_1_concept: '', step_2_approach: '', step_3_process: '', step_4_conclusion: ''
  });

  const [cropImageSrc, setCropImageSrc] = useState<string | null>(null);
  const [cropTargetField, setCropTargetField] = useState<string | null>(null);
  const [hasCropArea, setHasCropArea] = useState(false);
  
  const imgRef = useRef<HTMLImageElement>(null);
  const selectionBoxRef = useRef<HTMLDivElement>(null);
  const isCroppingRef = useRef(false);
  const cropStartRef = useRef<{x: number, y: number} | null>(null);
  const cropRectRef = useRef<{x: number, y: number, w: number, h: number} | null>(null);

  const [selD1, setSelD1] = useState(""); const [selD2, setSelD2] = useState("");
  const [selD3, setSelD3] = useState(""); const [selD4, setSelD4] = useState("");
  const [selD5, setSelD5] = useState(""); const [selD6, setSelD6] = useState("");
  const [selD7, setSelD7] = useState(""); const [selD8, setSelD8] = useState("");

  const mathJaxRef = useRef<boolean>(false);

  const [isGeneratingTwins, setIsGeneratingTwins] = useState(false);
  const [generatedTwins, setGeneratedTwins] = useState<any[]>([]);
  const [isTwinModalOpen, setIsTwinModalOpen] = useState(false);
  const [twinAiModel, setTwinAiModel] = useState<"gemini-3.8-flash" | "gemini-4-neon" | "gemini-4-carbon">("gemini-3.8-flash");
  const [twinImageStyleMode, setTwinImageStyleMode] = useState<LogicaImageStyleMode>("auto");
  const [regeneratingIllustIdx, setRegeneratingIllustIdx] = useState<number | null>(null);

  const [isCloneModalOpen, setIsCloneModalOpen] = useState(false);
  const [cloneForm, setCloneForm] = useState({ targetBookName: '', pageNumber: '', questionNumber: '', subNumber: '' });

  const [twinTargetBook, setTwinTargetBook] = useState<string>('');
  const [similarTargetBook, setSimilarTargetBook] = useState<string>('');

  const [isFixingLatex, setIsFixingLatex] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const checkAccessAndPreload = async () => {
      const role = localStorage.getItem("logica_instructor_role") || "";
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const tId = localStorage.getItem("logica_tenant_id") || "";
      
      if (!role || !tId) { 
        alert("로그인 정보가 없습니다."); 
        router.replace("/home"); 
        return; 
      }

      loadMathJax();

      const isStrictSA =
        role !== "TEACHER" &&
        (role === "SUPER_ADMIN" || pos.includes("최고관리자") || pos.includes("대장"));

      if (isStrictSA) { 
        setPerms({ add: true, delete: true, edit: true, twin: true });
        setIsAuthorized(true); 
        loadMasterTaxonomy();
        loadWorkbooks();
        return; 
      }

      if (role === "GUEST") {
        setPerms({ add: false, delete: false, edit: false, twin: false });
        setIsAuthorized(true);
        loadMasterTaxonomy();
        loadWorkbooks();
        return;
      }

      // 권한 관리(/permission) 변경 사항이 즉시 반영되도록 매 진입 시 최신 DB 권한을 병렬 조회
      const preloadTaxPromise = loadMasterTaxonomy();
      const preloadWbPromise = loadWorkbooks();

      const { data, error } = await supabase
        .from('tenant_role_permissions')
        .select('allowed_menus')
        .eq('tenant_id', tId)
        .eq('role_name', role)
        .maybeSingle();
      
      if (cancelled) return;

      const menus: string[] = Array.isArray(data?.allowed_menus) ? data!.allowed_menus : [];
      if (!error && (menus.includes("ALL") || menus.includes("/taxonomy-editor"))) {
        const hasAll = menus.includes("ALL");
        const resolvedPerms = {
          add: hasAll || menus.includes("action_add_question"),
          delete: hasAll || menus.includes("action_delete_question"),
          edit: hasAll || menus.includes("action_edit_question"),
          twin: hasAll || menus.includes("action_generate_twins"),
        };
        const permKey = `${tId}::${role}`;
        const permEntry = { key: permKey, perms: resolvedPerms };
        cachedPermsMemory = permEntry;
        try {
          sessionStorage.setItem(PERMS_CACHE_KEY, JSON.stringify(permEntry));
        } catch {}
        setPerms(resolvedPerms);
        setIsAuthorized(true);
        await Promise.allSettled([preloadTaxPromise, preloadWbPromise]);
      } else { 
        alert("⛔ 문제 교정 페이지(/taxonomy-editor) 접근 권한이 없습니다. 권한 관리 페이지에서 허용해 주세요."); 
        router.replace("/home"); 
      }
    };
    checkAccessAndPreload();
    return () => {
      cancelled = true;
    };
  }, [router]);

  useEffect(() => {
    const renderMath = () => {
      const mj = (window as any).MathJax;
      if (mj && mj.typesetPromise) {
        const targets = [
          document.getElementById("taxonomy-question-viewer"),
          document.getElementById("taxonomy-twin-modal"),
        ].filter(Boolean);
        if (targets.length > 0) {
          mj.typesetPromise(targets).catch((err: any) => console.log("MathJax 에러:", err));
        }
      }
    };
    const timer = setTimeout(renderMath, 80);
    return () => clearTimeout(timer);
  }, [selectedQuestion, isEditingContent, generatedTwins, isTwinModalOpen]);

  const loadMathJax = () => {
    if (!document.getElementById("MathJax-script") && !mathJaxRef.current) {
      mathJaxRef.current = true;
      (window as any).MathJax = { tex: { inlineMath: [["$", "$"], ["\\(", "\\)"]], displayMath: [["$$", "$$"], ["\\[", "\\]"]] }, startup: { typeset: false } };
      const script = document.createElement("script"); script.id = "MathJax-script"; script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-chtml.js"; script.async = true;
      document.head.appendChild(script);
    }
  };

  const loadMasterTaxonomy = async (forceRefresh: boolean = false) => {
    setIsTaxonomyLoading(true);
    try {
      // DB 단일 정본 기반 공용 로더(/api/taxonomy-master · 버전 해시 검증 캐시 내장)
      const unified = await fetchUnifiedTaxonomyMaster({ forceRefresh });
      let safeCats: any[] = Array.isArray(unified.categories) ? unified.categories : [];
      let safeItems: any[] = Array.isArray(unified.items) ? unified.items : [];

      if (safeCats.length === 0 || safeItems.length === 0) {
        const [catData, itemData] = await Promise.all([
          fetchAllRows(
            'master_category',
            'category_id, curriculum_version, depth1, depth2, depth3, depth4, depth5, depth6, depth7, full_path'
          ),
          fetchAllRows(
            'master_item',
            'item_id, category_id, depth6, depth8, type'
          ),
        ]);
        safeCats = normalizeMasterCategories(catData || []);
        safeItems = itemData || [];
      }

      if (safeCats.length > 0 && safeItems.length > 0) {
        cachedMasterTaxonomy = {
          categories: safeCats,
          items: safeItems,
          updatedAt: Date.now(),
        };
      }
      setCategories(safeCats);
      setItems(safeItems);
    } catch (e) {
      console.error("Taxonomy 로드 실패", e);
    } finally {
      setIsTaxonomyLoading(false);
    }
  };

  const appendWorkbooksToCache = (newNames: string[], inQdb: boolean = true) => {
    const cleanNew = (newNames || [])
      .map((b) => String(b || "").normalize("NFC").trim())
      .filter((b) => b && !isExcludedEditorBookName(b));
    if (cleanNew.length === 0) return;

    setWorkbooks((prev) => {
      const merged = Array.from(new Set([...prev, ...cleanNew]))
        .filter((b) => b && !isExcludedEditorBookName(b))
        .sort(taxSort);
      const nextQdb = inQdb
        ? Array.from(new Set([...(cachedWorkbooksMemory?.questionDbBooks || []), ...cleanNew]))
            .filter((b) => b && !isExcludedEditorBookName(b))
            .sort(taxSort)
        : cachedWorkbooksMemory?.questionDbBooks || [];
      const nextMeta: Record<string, WorkbookDuplicateSummary> = {
        ...(cachedWorkbooksMemory?.metaByBook || {}),
      };
      cleanNew.forEach((n) => {
        if (!nextMeta[n]) {
          nextMeta[n] = {
            count: 1,
            inQuestionDb: inQdb,
            internalDupCount: 0,
            internalDupGroups: 0,
          };
        } else if (inQdb) {
          nextMeta[n] = { ...nextMeta[n], inQuestionDb: true };
        }
      });

      setQuestionDbBooks(nextQdb);
      setWorkbookMetaMap(nextMeta);
      persistWorkbooksCache({
        list: merged,
        questionDbBooks: nextQdb,
        metaByBook: nextMeta,
        updatedAt: Date.now(),
      });
      return merged;
    });
  };

  const loadWorkbooks = async (forceRefresh: boolean = false, deep: boolean = false) => {
    if (deep) setIsScanningDuplicates(true);
    try {
      // 업로드 페이지(/qdb-upload, /book-upload)에서 방금 추가된 교재명이 있으면 캐시에 즉시 병합
      let pendingUploadedBooks: string[] = [];
      try {
        const pendingRaw = sessionStorage.getItem("logica_pending_new_workbooks");
        if (pendingRaw) {
          const parsedPending = JSON.parse(pendingRaw);
          if (Array.isArray(parsedPending)) {
            pendingUploadedBooks = parsedPending
              .map((b: any) => String(b || "").normalize("NFC").trim())
              .filter((b: string) => b && !isExcludedEditorBookName(b));
          }
          sessionStorage.removeItem("logica_pending_new_workbooks");
        }
      } catch {}

      const persisted = readPersistedWorkbooksCache();
      let silentBackground = false;
      if (persisted && persisted.list.length > 0) {
        const mergedList =
          pendingUploadedBooks.length > 0
            ? Array.from(new Set([...persisted.list, ...pendingUploadedBooks]))
                .filter((b) => b && !isExcludedEditorBookName(b))
                .sort(taxSort)
            : persisted.list;
        const mergedQdb =
          pendingUploadedBooks.length > 0
            ? Array.from(new Set([...persisted.questionDbBooks, ...pendingUploadedBooks]))
                .filter((b) => b && !isExcludedEditorBookName(b))
                .sort(taxSort)
            : persisted.questionDbBooks;

        setWorkbooks(mergedList);
        setQuestionDbBooks(mergedQdb);
        setWorkbookMetaMap(persisted.metaByBook || {});
        setIsDeepDupScanned(Boolean(persisted.deepScanned));

        if (pendingUploadedBooks.length > 0) {
          forceRefresh = true;
          silentBackground = true;
          setIsWorkbooksLoading(false);
        } else if (!forceRefresh && (!deep || persisted.deepScanned)) {
          setIsWorkbooksLoading(false);
          if (Date.now() - persisted.updatedAt < WORKBOOKS_TTL_MS) {
            return;
          }
          // 캐시 만료 시에도 스피너 없이 백그라운드에서만 조용히 최신화(Stale-While-Revalidate)
          silentBackground = true;
        }
      }

      if (!silentBackground && !deep) {
        setIsWorkbooksLoading(true);
        setWorkbookScanProgress(15);
        // 캐시가 전혀 없는 첫 방문 시에도 textbook 제목(수백 건, ~40ms)을 먼저 띄워 즉시 선택 가능하게 함
        supabase
          .from("textbook")
          .select("title, edition_status")
          .limit(1000)
          .then(({ data }) => {
            if (!data || data.length === 0) return;
            const fastTitles = data
              .filter((t: any) => String(t?.edition_status || "").toUpperCase() !== "DRAFT")
              .map((t: any) => String(t?.title || "").normalize("NFC").trim())
              .filter((t: string) => t && !isExcludedEditorBookName(t));
            if (fastTitles.length > 0) {
              setWorkbooks((prev) =>
                prev.length > 0
                  ? prev
                  : Array.from(new Set([...fastTitles, ...pendingUploadedBooks])).sort(taxSort)
              );
            }
          });
      }

      // 🌟 1순위: 서버 8-샤드 PK Keyset 인덱스 캐시 API(/api/gemini-twin PUT list_workbooks)
      try {
        const srvRes = await fetch("/api/gemini-twin", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "list_workbooks", forceRefresh, deep }),
        });
        if (srvRes.ok) {
          const srvJson = await srvRes.json();
          if (srvJson?.success && Array.isArray(srvJson.workbooks)) {
            const srvList = Array.from(
              new Set([
                ...srvJson.workbooks,
                ...pendingUploadedBooks,
              ])
            )
              .map((b: any) => String(b || "").normalize("NFC").trim())
              .filter((b: string) => b && !isExcludedEditorBookName(b))
              .sort(taxSort);

            const srvQdb = Array.from(
              new Set([
                ...(Array.isArray(srvJson.questionDbBooks) ? srvJson.questionDbBooks : srvJson.workbooks),
                ...pendingUploadedBooks,
              ])
            )
              .map((b: any) => String(b || "").normalize("NFC").trim())
              .filter((b: string) => b && !isExcludedEditorBookName(b))
              .sort(taxSort);

            const srvMeta: Record<string, WorkbookDuplicateSummary> = {};
            if (srvJson.metaByBook && typeof srvJson.metaByBook === "object") {
              for (const k of Object.keys(srvJson.metaByBook)) {
                if (!isExcludedEditorBookName(k)) {
                  srvMeta[k] = srvJson.metaByBook[k];
                }
              }
            }

            const nextDeep = Boolean(srvJson.deepScanned);
            setWorkbooks(srvList);
            setQuestionDbBooks(srvQdb);
            setWorkbookMetaMap(srvMeta);
            setIsDeepDupScanned(nextDeep);
            setWorkbookScanProgress(100);
            persistWorkbooksCache({
              list: srvList,
              questionDbBooks: srvQdb,
              metaByBook: srvMeta,
              deepScanned: nextDeep,
              updatedAt: Date.now(),
            });
            return;
          }
        }
      } catch {
        // 서버 요청 예외 시 아래 클라이언트 8-샤드 Keyset 폴백 실행
      }

      // 2순위 폴백: OFFSET 없이 클라이언트 8-샤드 PK Keyset 스캔
      const clientShards: Array<[string | null, string | null]> = [
        [null, "20000000-0000-0000-0000-000000000000"],
        ["20000000-0000-0000-0000-000000000000", "40000000-0000-0000-0000-000000000000"],
        ["40000000-0000-0000-0000-000000000000", "60000000-0000-0000-0000-000000000000"],
        ["60000000-0000-0000-0000-000000000000", "80000000-0000-0000-0000-000000000000"],
        ["80000000-0000-0000-0000-000000000000", "a0000000-0000-0000-0000-000000000000"],
        ["a0000000-0000-0000-0000-000000000000", "c0000000-0000-0000-0000-000000000000"],
        ["c0000000-0000-0000-0000-000000000000", "e0000000-0000-0000-0000-000000000000"],
        ["e0000000-0000-0000-0000-000000000000", null],
      ];
      const cols: string = deep
        ? "question_id, origin_question_id, source_book_name, book_name, pdf_source, final_printed_page, detected_page_num, question_number, sub_num, sub_sub_num, question, question_2, answer, image_url, taxonomy_id, derivation_type, parent_question_id, created_at, is_hidden"
        : "question_id, source_book_name, book_name, pdf_source, is_hidden";

      let doneShards = 0;
      const [{ data: tbData }, shardArrays, allowedDerivedIds] = await Promise.all([
        supabase.from("textbook").select("book_id, title, edition_status").limit(2000),
        Promise.all(
          clientShards.map(async ([lo, hi]) => {
            const arr: any[] = [];
            let cursor: string | null = null;
            while (true) {
              let q = supabase
                .from("question_db")
                .select(cols)
                .order("question_id", { ascending: true })
                .limit(1000);
              if (cursor !== null) q = q.gt("question_id", cursor);
              else if (lo !== null) q = q.gte("question_id", lo);
              if (hi !== null) q = q.lt("question_id", hi);
              const { data, error } = await q;
              const pageRows = data as any[] | null;
              if (error || !pageRows || pageRows.length === 0) break;
              arr.push(...pageRows);
              if (pageRows.length < 1000) break;
              cursor = String(pageRows[pageRows.length - 1]?.question_id || "");
              if (!cursor) break;
            }
            doneShards++;
            setWorkbookScanProgress(Math.min(98, 20 + Math.round((doneShards / 8) * 78)));
            return arr;
          })
        ),
        fetchAllowedDerivedBankQuestionIds(supabase),
      ]);

      const rawQbRows = shardArrays.flat().filter((q: any) => !isExcludedEditorBookName(q?.book_name));
      const qbRows = allowedDerivedIds
        ? rawQbRows.filter((q: any) => {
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
          })
        : rawQbRows;
      const built = buildWorkbookIndexAndDuplicates(
        qbRows,
        [...(tbData || []), ...pendingUploadedBooks],
        [],
        { skipDeepFingerprints: !deep }
      );

      setWorkbooks(built.workbooks);
      setQuestionDbBooks(built.questionDbBooks);
      setWorkbookMetaMap(built.metaByBook);
      setIsDeepDupScanned(deep);
      setWorkbookScanProgress(100);
      persistWorkbooksCache({
        list: built.workbooks,
        questionDbBooks: built.questionDbBooks,
        metaByBook: built.metaByBook,
        deepScanned: deep,
        updatedAt: Date.now(),
      });
    } catch (e) {
      console.error(e);
    } finally {
      setIsWorkbooksLoading(false);
      if (deep) setIsScanningDuplicates(false);
    }
  };

  const handleRenameBook = async () => {
    if (!perms.edit) return alert("⛔ 문항 & 해설 & 이미지 수정 권한이 없습니다.");
    if (!selectedBook) return alert("이름을 변경할 교재(문제지 덩어리)를 먼저 선택해주세요.");
    
    const newName = prompt(`현재 이름: ${selectedBook}\n새로운 덩어리 이름을 입력하세요:`, selectedBook);
    const trimmedNew = newName ? newName.trim() : "";
    if (!trimmedNew || trimmedNew === selectedBook) return;
    if (isExcludedDiagnosticBookName(trimmedNew)) {
      return alert("⛔ '진단평가' 및 '입학테스트' 명칭은 대외비 보호를 위해 사용할 수 없습니다.");
    }

    setIsLoading(true);
    try {
      const oldName = selectedBook;
      const headers = await buildAuthJsonHeaders();
      const res = await fetch("/api/gemini-twin", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          action: "rename_book",
          oldName,
          newName: trimmedNew,
          sourceScreen: "/taxonomy-editor",
          sourceLabel: "문제 교정 에디터",
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }

      fetch("/api/gemini-twin", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "invalidate_workbooks_cache" }),
      }).catch(() => {});

      // 3) 메모리·로컬 캐시 및 최근 선택 교재 목록에서 예전 이름을 제거하고 새 이름으로 즉시 갱신
      setWorkbooks((prev) => {
        const next = prev.map((b) => (b === oldName ? trimmedNew : b));
        if (!next.includes(trimmedNew)) next.push(trimmedNew);
        const deduped = Array.from(new Set(next)).filter((b) => b && !isExcludedDiagnosticBookName(b)).sort(taxSort);
        const nextQdb = Array.from(
          new Set(
            [...(cachedWorkbooksMemory?.questionDbBooks || []).map((b) => (b === oldName ? trimmedNew : b)), trimmedNew]
          )
        )
          .filter((b) => b && !isExcludedDiagnosticBookName(b))
          .sort(taxSort);
        const nextMeta: Record<string, WorkbookDuplicateSummary> = {
          ...(cachedWorkbooksMemory?.metaByBook || {}),
        };
        if (nextMeta[oldName]) {
          nextMeta[trimmedNew] = nextMeta[oldName];
          delete nextMeta[oldName];
        }
        setQuestionDbBooks(nextQdb);
        setWorkbookMetaMap(nextMeta);
        persistWorkbooksCache({
          list: deduped,
          questionDbBooks: nextQdb,
          metaByBook: nextMeta,
          updatedAt: Date.now(),
        });
        return deduped;
      });

      try {
        const savedRecent = JSON.parse(localStorage.getItem("logica_taxonomy_recent_books") || "[]");
        if (Array.isArray(savedRecent)) {
          const nextRecent = Array.from(new Set(savedRecent.map((b: string) => (b === oldName ? trimmedNew : b))));
          localStorage.setItem("logica_taxonomy_recent_books", JSON.stringify(nextRecent));
        }
      } catch (e) {}

      setSelectedBook(trimmedNew);
      setQuestions((prev) =>
        prev.map((q) => ({
          ...q,
          source_book_name: q.source_book_name === oldName || !q.source_book_name ? trimmedNew : q.source_book_name,
          book_name: q.book_name === oldName || !q.book_name ? trimmedNew : q.book_name,
        }))
      );

      alert(`✅ '${trimmedNew}'(으)로 교재 이름(source_book_name 및 book_name)이 통째로 변경되었습니다!`);
      await fetchQuestions(trimmedNew);
    } catch (err: any) {
      alert("이름 변경 실패: " + err.message);
    } finally {
      setIsLoading(false);
    }
  };

  const fetchQuestions = async (bookOverride?: any) => {
    const targetBook = typeof bookOverride === "string" ? bookOverride : selectedBook;
    if (!targetBook) return;
    if (isExcludedEditorBookName(targetBook)) {
      setQuestions([]);
      setSelectedQuestion(null);
      return;
    }
    if (typeof bookOverride === "string" && bookOverride !== selectedBook) {
      setSelectedBook(bookOverride);
    }

    const mySeq = ++fetchSeqRef.current;
    const normTarget = String(targetBook).normalize("NFC").trim();
    const knownMeta = workbookMetaMap[normTarget];

    setIsLoading(true);
    setIsFetchingQuestions(true);
    setFetchStepMessage(`'${targetBook}' 교재 문항을 조회하고 있습니다...`);

    try {
      // 🌟 1단계: idx_question_db_book_name B-Tree 인덱스를 우선 활용하여 풀테이블 스캔 방지 (~20ms)
      const isDerivedBankTarget = isDerivedBankBookName(normTarget);
      const fetchDirectQuestions = async () => {
        const byId = new Map<string, any>();

        const fetchByColumn = async (
          col: "book_name" | "source_book_name",
          skipHidden: boolean
        ) => {
          let useDerivedPreFilter = isDerivedBankTarget;
          let fromIdx = 0;
          while (true) {
            let query = supabase
              .from("question_db")
              .select("*")
              .eq(col, targetBook);
            if (useDerivedPreFilter) {
              query = query
                .or(POSTGREST_EXCLUDE_PENDING_BATCH_TWIN_OR)
                .order("question_id", { ascending: true });
            }
            const { data, error } = await query.range(fromIdx, fromIdx + 999);
            if (error && useDerivedPreFilter) {
              useDerivedPreFilter = false;
              fromIdx = 0;
              continue;
            }
            if (data && data.length > 0) {
              for (const d of data) {
                if (
                  (!skipHidden || !d?.is_hidden) &&
                  !isExcludedDiagnosticQuestionRow(d) &&
                  d?.question_id
                ) {
                  byId.set(String(d.question_id).trim(), d);
                }
              }
            }
            if (!data || data.length < 1000) break;
            fromIdx += 1000;
          }
        };

        await fetchByColumn("book_name", true);

        // book_name 과 source_book_name 이 다른 행이 있거나 book_name 조회 결과가 0건인 경우에만 source_book_name 추가 조회
        const needSourceScan =
          byId.size === 0 ||
          !knownMeta ||
          Boolean(knownMeta.hasSourceOnlyRows) ||
          isDerivedBankTarget;
        if (needSourceScan) {
          await fetchByColumn("source_book_name", false);
        }

        return Array.from(byId.values());
      };

      const fetchTextbookPlacements = async () => {
        const placementsByQid = new Map<string, any>();
        const { data: tbRows } = await supabase
          .from("textbook")
          .select("book_id, edition_status")
          .eq("title", targetBook);
        const nonDraftBooks = (tbRows || []).filter(
          (t: any) => String(t?.edition_status || "").toUpperCase() !== "DRAFT"
        );
        const isOnlyDraftBook = Boolean((tbRows || []).length > 0 && nonDraftBooks.length === 0);
        const bookIds = nonDraftBooks.map((t: any) => t?.book_id).filter(Boolean);
        if (bookIds.length > 0) {
          let from2 = 0;
          while (true) {
            const { data } = await supabase
              .from("textbook_question")
              .select("question_id, page_number, question_number, sub_num, sub_sub_num, sort_order, corner_name, raw_metadata")
              .in("book_id", bookIds)
              .range(from2, from2 + 999);
            if (data) {
              for (const d of data) {
                if (d.question_id) {
                  placementsByQid.set(String(d.question_id).trim().toLowerCase(), d);
                }
              }
            }
            if (!data || data.length < 1000) break;
            from2 += 1000;
          }
        }
        return {
          placementsByQid,
          isManagedDraft: false,
          isOnlyDraftBook,
        };
      };

      const [rawDirectRows, placementBundle, lineageInfo] = await Promise.all([
        fetchDirectQuestions(),
        fetchTextbookPlacements(),
        fetchSupersededLineageInfo(supabase),
      ]);
      const { placementsByQid, isManagedDraft, isOnlyDraftBook } = placementBundle;
      if (fetchSeqRef.current !== mySeq) return;

      // 개정 초안(DRAFT) 교재는 정식 출간 전까지 /taxonomy-editor 에서 불러오지 않도록 차단
      if (isOnlyDraftBook || isDraftEditionBookName(normTarget, lineageInfo)) {
        setQuestions([]);
        setSelectedQuestion(null);
        return;
      }

      const directRows = rawDirectRows.filter(
        (r: any) => !isExcludedDiagnosticQuestionRow(r, lineageInfo)
      );

      const applyPlacementMeta = (q: any) => {
        if (!q?.question_id) return;
        const pl = placementsByQid.get(String(q.question_id).trim().toLowerCase());
        if (!pl) return;
        if (Number(pl.sort_order) > 0) q._tq_sort_order = Number(pl.sort_order);
        if (Number(pl.page_number) > 0) q._tq_page_number = Number(pl.page_number);
        if (pl.question_number != null) q._tq_question_number = pl.question_number;
        if (pl.sub_num != null) q._tq_sub_num = pl.sub_num;
        if (pl.sub_sub_num != null) q._tq_sub_sub_num = pl.sub_sub_num;
        // 타 교재에서 기존 문항 연결(LINK_EXISTING)로 수록된 문항은 현재 선택 교재의 쪽·번호 기준으로 표시
        if (q.book_name && String(q.book_name).normalize("NFC").trim() !== normTarget) {
          if (Number(pl.page_number) > 0) q.final_printed_page = String(pl.page_number);
          if (pl.question_number != null) q.question_number = String(pl.question_number);
          if (pl.sub_num != null) q.sub_num = Number(pl.sub_num) || 0;
          if (pl.sub_sub_num != null) q.sub_sub_num = Number(pl.sub_sub_num) || 0;
        }
        // 새로 크롭된 300dpi 원고 이미지(ingest/*)가 수록 메타데이터에 있으면 구버전 저해상도 이미지보다 우선 표시
        const rm = pl.raw_metadata && typeof pl.raw_metadata === "object" ? pl.raw_metadata : null;
        if (
          rm &&
          !rm._dropped_images &&
          !rm.image_deleted &&
          typeof rm.image_url === "string" &&
          rm.image_url.trim().includes("ingest/") &&
          !String(q.image_url || "").includes("ingest/")
        ) {
          q.image_url = rm.image_url.trim();
          q.image_2_url =
            !rm.image_2_deleted && typeof rm.image_2_url === "string" && rm.image_2_url.trim()
              ? rm.image_2_url.trim()
              : null;
          if (rm.image_box) q.image_box = rm.image_box;
          if (rm.image_2_box) q.image_2_box = rm.image_2_box;
        }
      };

      directRows.forEach((r: any) => {
        if (r) {
          r._linkedToSelectedBook = true;
          applyPlacementMeta(r);
        }
      });

      const fetchedQuestions: any[] = [...directRows];
      const currentQids = new Set(fetchedQuestions.map(q => String(q.question_id).trim().toLowerCase()));

      // URL 길이 한도(16KB)를 넘지 않도록 120개 단위 청크 조회
      const ID_CHUNK_SIZE = 120;
      const extraTbIds = Array.from(placementsByQid.values())
        .map((pl: any) => String(pl.question_id || "").trim())
        .filter((id) => id && !currentQids.has(id.toLowerCase()));
      if (extraTbIds.length > 0) {
        const extraPromises: PromiseLike<any>[] = [];
        for (let i = 0; i < extraTbIds.length; i += ID_CHUNK_SIZE) {
          const chunk = extraTbIds.slice(i, i + ID_CHUNK_SIZE);
          extraPromises.push(supabase.from("question_db").select("*").in("question_id", chunk));
        }
        const extraResults = await Promise.all(extraPromises);
        extraResults.forEach(({ data }: any) => {
          (data || []).forEach((q: any) => {
            if (q?.is_hidden || isExcludedDiagnosticQuestionRow(q, lineageInfo)) return;
            q._linkedToSelectedBook = true;
            applyPlacementMeta(q);
            const k = String(q.question_id).trim().toLowerCase();
            if (!currentQids.has(k)) {
              currentQids.add(k);
              fetchedQuestions.push(q);
            }
          });
        });
      }
      if (fetchSeqRef.current !== mySeq) return;

      // 🌟 2단계: 최신 버전 문항만 선별하여 이미지를 복원하고 즉시 화면에 렌더링
      const placedQidsSet = new Set<string>(Array.from(placementsByQid.keys()));
      const stage2Filtered = filterLatestQuestionsForBook(fetchedQuestions, {
        targetBook: normTarget,
        placedQidSet: placedQidsSet,
        isManagedDraft,
        supersededIds: lineageInfo.publishedSupersededIds,
      });

      await hydrateMissingQuestionImages(supabase, stage2Filtered.latestRows);
      if (fetchSeqRef.current !== mySeq) return;

      const ownActiveCount = stage2Filtered.latestRows.length;
      const remainInternalDups = analyzeBookInternalDuplicates(
        stage2Filtered.latestRows,
        normTarget
      ).size;

      setWorkbookMetaMap((prev) => {
        const prevEntry = prev[normTarget];
        if (
          prevEntry &&
          prevEntry.count === ownActiveCount &&
          prevEntry.hiddenLegacyCount === stage2Filtered.hiddenCount &&
          prevEntry.internalDupCount === remainInternalDups
        ) {
          return prev;
        }
        const updated: Record<string, WorkbookDuplicateSummary> = {
          ...prev,
          [normTarget]: {
            count: ownActiveCount,
            inQuestionDb: prevEntry?.inQuestionDb ?? directRows.length > 0,
            hasSourceOnlyRows: prevEntry?.hasSourceOnlyRows,
            hiddenLegacyCount: stage2Filtered.hiddenCount,
            internalDupCount: remainInternalDups,
            internalDupGroups: remainInternalDups > 0 ? Math.ceil(remainInternalDups / 2) : 0,
            ...(prevEntry?.aliasBook ? { aliasBook: prevEntry.aliasBook, aliasSharedPct: prevEntry.aliasSharedPct } : {}),
            ...(prevEntry?.crossDupBook ? { crossDupBook: prevEntry.crossDupBook, crossDupPct: prevEntry.crossDupPct } : {}),
          },
        };
        if (cachedWorkbooksMemory) {
          persistWorkbooksCache({
            ...cachedWorkbooksMemory,
            metaByBook: updated,
          });
        }
        return updated;
      });

      setShowLegacyDuplicates(false);
      setBookVersionContext({
        targetBook: normTarget,
        placedQids: placedQidsSet,
        isManagedDraft,
        supersededIds: lineageInfo.publishedSupersededIds,
      });
      setQuestions(sortQuestionsList(fetchedQuestions));
      setSelectedQuestion(null);
      setIsEditingContent(false);
      setIsFetchingQuestions(false);
      setFetchStepMessage("");
      setIsLoading(false);

      // 🌟 3단계: 최신 버전 문항들에 연결된 부모·쌍둥이/유사 파생 트리는 UI 블로킹 없이 백그라운드에서 보강
      void (async () => {
        try {
          const allTreeItems = [...stage2Filtered.latestRows];
          const externalItems: any[] = [];
          const activeCurrentQids = new Set(
            stage2Filtered.latestRows.map((q) => String(q.question_id).trim().toLowerCase())
          );
          let addedExternal = false;

          while (fetchSeqRef.current === mySeq) {
            const pids = allTreeItems
              .map((q) => q.parent_question_id)
              .filter((id) => id && String(id).trim().toLowerCase() !== "null");
            const uniqueCleanPids = Array.from(new Set(pids.map((id) => String(id).trim())));
            const missingPids = uniqueCleanPids.filter(
              (pid) => !activeCurrentQids.has(pid.toLowerCase()) && !currentQids.has(pid.toLowerCase())
            );

            if (missingPids.length === 0) break;
            missingPids.forEach((pid) => {
              activeCurrentQids.add(pid.toLowerCase());
              currentQids.add(pid.toLowerCase());
            });

            const parentPromises: PromiseLike<any>[] = [];
            for (let i = 0; i < missingPids.length; i += ID_CHUNK_SIZE) {
              const chunk = missingPids.slice(i, i + ID_CHUNK_SIZE);
              parentPromises.push(supabase.from("question_db").select("*").in("question_id", chunk));
            }
            const parentResults = await Promise.all(parentPromises);
            if (fetchSeqRef.current !== mySeq) return;
            parentResults.forEach(({ data }: any) => {
              (data || []).forEach((p: any) => {
                if (!isExcludedDiagnosticQuestionRow(p, lineageInfo)) {
                  allTreeItems.push(p);
                  externalItems.push(p);
                  addedExternal = true;
                }
              });
            });
          }

          const searchedParentIds = new Set<string>();
          while (fetchSeqRef.current === mySeq) {
            const qidsToSearch = allTreeItems
              .map((q) => String(q.question_id).trim())
              .filter((id) => id && !searchedParentIds.has(id.toLowerCase()));
            if (qidsToSearch.length === 0) break;
            qidsToSearch.forEach((id) => searchedParentIds.add(id.toLowerCase()));

            const childPromises: PromiseLike<any>[] = [];
            for (let i = 0; i < qidsToSearch.length; i += ID_CHUNK_SIZE) {
              const chunk = qidsToSearch.slice(i, i + ID_CHUNK_SIZE);
              childPromises.push(supabase.from("question_db").select("*").in("parent_question_id", chunk));
            }
            const childResults = await Promise.all(childPromises);
            if (fetchSeqRef.current !== mySeq) return;
            let addedInWave = false;
            childResults.forEach(({ data }: any) => {
              (data || []).forEach((c: any) => {
                if (isExcludedDiagnosticQuestionRow(c, lineageInfo)) return;
                const k = String(c.question_id).trim().toLowerCase();
                if (!activeCurrentQids.has(k) && !currentQids.has(k)) {
                  activeCurrentQids.add(k);
                  currentQids.add(k);
                  allTreeItems.push(c);
                  externalItems.push(c);
                  addedInWave = true;
                  addedExternal = true;
                }
              });
            });
            if (!addedInWave) break;
          }

          if (addedExternal && fetchSeqRef.current === mySeq) {
            await hydrateMissingQuestionImages(supabase, externalItems);
            const finalMap = new Map<string, any>();
            [...fetchedQuestions, ...externalItems].forEach((q: any) => {
              if (!isExcludedDiagnosticQuestionRow(q, lineageInfo) && q?.question_id) {
                finalMap.set(q.question_id, q);
              }
            });
            const mergedList = Array.from(finalMap.values());
            if (fetchSeqRef.current === mySeq) {
              setQuestions(sortQuestionsList(mergedList));
            }
          }
        } catch (bgErr) {
          console.warn("연결 문항 백그라운드 로드 경고:", bgErr);
        }
      })();
    } catch (e) {
      console.error(e);
    } finally {
      if (fetchSeqRef.current === mySeq) {
        setIsFetchingQuestions(false);
        setFetchStepMessage("");
        setIsLoading(false);
      }
    }
  };

  // 🌟 O(1) 해시맵 인덱싱: 수만 개 master_item / master_category 배열 선형 탐색(.find) 제거
  const categoryByIdMap = useMemo(() => {
    const map = new Map<string, any>();
    for (let i = 0; i < categories.length; i++) {
      const c = categories[i];
      if (c?.category_id) map.set(c.category_id, c);
    }
    return map;
  }, [categories]);

  const itemByIdMap = useMemo(() => {
    const map = new Map<string, any>();
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (it?.item_id) map.set(it.item_id, it);
    }
    return map;
  }, [items]);

  const getKoreanPath = (taxId: string, fallbackName?: string) => {
    if (!taxId || taxId === '미분류') return '분류 정보 없음';
    const matchedItem = itemByIdMap.get(taxId);
    if (matchedItem) {
      const cat = categoryByIdMap.get(matchedItem.category_id);
      const leafName = matchedItem.depth8 || matchedItem.depth7 || matchedItem.depth6 || '기본 유형';
      if (cat) return [cat.depth1, cat.depth2, cat.depth3, cat.depth4, cat.depth5, cat.depth6, cat.depth7, leafName].filter(Boolean).join(' > ');
      return leafName;
    }
    const cat = categoryByIdMap.get(taxId);
    if (cat) return [cat.depth1, cat.depth2, cat.depth3, cat.depth4, cat.depth5, cat.depth6, cat.depth7].filter(Boolean).join(' > ');
    if (fallbackName) return fallbackName;
    return isTaxonomyLoading ? '분류 데이터 로딩 중...' : '알 수 없는 분류 (DB에 없음)';
  };

  const handleAutoFillTaxonomy = (overrideTaxId?: string) => {
    const taxId = typeof overrideTaxId === 'string' && overrideTaxId ? overrideTaxId : selectedQuestion?.taxonomy_id;
    if (!taxId || taxId === '미분류') return;
    const matchedItem = itemByIdMap.get(taxId);
    const catId = matchedItem ? matchedItem.category_id : taxId;
    const cat = categoryByIdMap.get(catId);
    if (cat) {
      setSelD1(cat.depth1 || ""); setSelD2(cat.depth2 || ""); setSelD3(cat.depth3 || ""); setSelD4(cat.depth4 || "");
      setSelD5(cat.depth5 || ""); setSelD6(cat.depth6 || ""); setSelD7(cat.depth7 || ""); setSelD8(matchedItem ? matchedItem.item_id : "");
    }
  };

  const d1Options = useMemo(() => Array.from(new Set(categories.map(c => c.depth1))).filter(Boolean).sort(taxSort), [categories]);
  const d2Options = useMemo(() => Array.from(new Set(categories.filter(c => c.depth1 === selD1).map(c => c.depth2))).filter(Boolean).sort(taxSort), [categories, selD1]);
  const d3Options = useMemo(() => Array.from(new Set(categories.filter(c => c.depth1 === selD1 && c.depth2 === selD2).map(c => c.depth3))).filter(Boolean).sort(taxSort), [categories, selD1, selD2]);
  const d4Options = useMemo(() => Array.from(new Set(categories.filter(c => c.depth1 === selD1 && c.depth2 === selD2 && c.depth3 === selD3).map(c => c.depth4))).filter(Boolean).sort(taxSort), [categories, selD1, selD2, selD3]);
  const d5Options = useMemo(() => Array.from(new Set(categories.filter(c => c.depth1 === selD1 && c.depth2 === selD2 && c.depth3 === selD3 && c.depth4 === selD4).map(c => c.depth5))).filter(Boolean).sort(taxSort), [categories, selD1, selD2, selD3, selD4]);
  const d6Options = useMemo(() => Array.from(new Set(categories.filter(c => c.depth1 === selD1 && c.depth2 === selD2 && c.depth3 === selD3 && c.depth4 === selD4 && c.depth5 === selD5).map(c => c.depth6))).filter(Boolean).sort(taxSort), [categories, selD1, selD2, selD3, selD4, selD5]);
  const d7Options = useMemo(() => Array.from(new Set(categories.filter(c => c.depth1 === selD1 && c.depth2 === selD2 && c.depth3 === selD3 && c.depth4 === selD4 && c.depth5 === selD5 && c.depth6 === selD6).map(c => c.depth7))).filter(Boolean).sort(taxSort), [categories, selD1, selD2, selD3, selD4, selD5, selD6]);

  const currentMatchedCat = useMemo(() => {
    if (!selD1) return null;
    return categories.find(c =>
      c.depth1 === selD1 && (selD2 ? c.depth2 === selD2 : (!c.depth2 || c.depth2 === '')) &&
      (selD3 ? c.depth3 === selD3 : (!c.depth3 || c.depth3 === '')) && (selD4 ? c.depth4 === selD4 : (!c.depth4 || c.depth4 === '')) &&
      (selD5 ? c.depth5 === selD5 : (!c.depth5 || c.depth5 === '')) && (selD6 ? c.depth6 === selD6 : (!c.depth6 || c.depth6 === '')) &&
      (selD7 ? c.depth7 === selD7 : (!c.depth7 || c.depth7 === ''))
    );
  }, [categories, selD1, selD2, selD3, selD4, selD5, selD6, selD7]);

  const d8Options = useMemo(() => {
    if (!currentMatchedCat) return [];
    return items.filter(item => item.category_id === currentMatchedCat.category_id).sort((a,b) => 
      taxSort(a.depth8 || a.depth7 || a.depth6 || '', b.depth8 || b.depth7 || b.depth6 || '')
    );
  }, [items, currentMatchedCat]);

  const finalCalculatedTaxId = selD8 || currentMatchedCat?.category_id;

  const handleD1Change = (val: string) => { setSelD1(val); setSelD2(""); setSelD3(""); setSelD4(""); setSelD5(""); setSelD6(""); setSelD7(""); setSelD8(""); };
  const handleD2Change = (val: string) => { setSelD2(val); setSelD3(""); setSelD4(""); setSelD5(""); setSelD6(""); setSelD7(""); setSelD8(""); };
  const handleD3Change = (val: string) => { setSelD3(val); setSelD4(""); setSelD5(""); setSelD6(""); setSelD7(""); setSelD8(""); };
  const handleD4Change = (val: string) => { setSelD4(val); setSelD5(""); setSelD6(""); setSelD7(""); setSelD8(""); };
  const handleD5Change = (val: string) => { setSelD5(val); setSelD6(""); setSelD7(""); setSelD8(""); };
  const handleD6Change = (val: string) => { setSelD6(val); setSelD7(""); setSelD8(""); };
  const handleD7Change = (val: string) => { setSelD7(val); setSelD8(""); };

  // 🌟 [핵심 변경] 문항 클릭 시, DB에서 박스(비율) 설정들을 찾아 문자열 포맷(JSON)으로 폼에 올립니다.
  const handleQuestionClick = (q: any) => {
    setSelectedQuestion(q); setIsEditingContent(false); setTwinAiModel('gemini-3.8-flash'); 
    setEditForm({ 
      page_number: String(q.final_printed_page || q.detected_page_num || ''), question_number: String(q.question_number || ''),
      sub_num: String(q.sub_num || ''), difficulty: q.difficulty || '미지정',
      solving_probability: q.solving_probability !== null && q.solving_probability !== undefined ? String(q.solving_probability) : '',
      question: q.question || '', question_2: q.question_2 || '', answer: q.answer || '', 
      image_url: q.image_url || '', image_2_url: q.image_2_url || '',
      answer_image_url: q.answer_image_url || '', answer_image_2_url: q.answer_image_2_url || '',
      image_box: typeof q.image_box === 'object' && q.image_box !== null ? JSON.stringify(q.image_box) : (q.image_box || ''),
      image_2_box: typeof q.image_2_box === 'object' && q.image_2_box !== null ? JSON.stringify(q.image_2_box) : (q.image_2_box || ''),
      answer_image_box: typeof q.answer_image_box === 'object' && q.answer_image_box !== null ? JSON.stringify(q.answer_image_box) : (q.answer_image_box || ''),
      step_1_concept: q.step_1_concept || '', step_2_approach: q.step_2_approach || '',
      step_3_process: q.step_3_process || '', step_4_conclusion: q.step_4_conclusion || ''
    });
  };

  const saveTaxonomy = async () => {
    if (!perms.edit) return alert("⛔ 문항 & 해설 & 이미지 수정 권한이 없습니다.");
    if (!selectedQuestion) return alert("수정할 문제를 먼저 선택해주세요.");
    if (!finalCalculatedTaxId) return alert("분류를 올바르게 선택해주세요.");
    setIsLoading(true);
    try {
      const srvTax = await updateQuestionServerAction(
        selectedQuestion.question_id,
        { taxonomy_id: finalCalculatedTaxId },
        { taxonomy_id: finalCalculatedTaxId },
        { changeKind: "TAXONOMY_EDIT", actionLabel: "분류체계(Taxonomy) 지정" }
      );
      if (!srvTax.success) {
        throw new Error(srvTax.error || "분류체계 저장에 실패했습니다.");
      }
      setQuestions(prev => prev.map(q => q.question_id === selectedQuestion.question_id ? { ...q, taxonomy_id: finalCalculatedTaxId } : q));
      setSelectedQuestion({ ...selectedQuestion, taxonomy_id: finalCalculatedTaxId });
      const currentIndex = questions.findIndex(q => q.question_id === selectedQuestion.question_id);
      if (currentIndex >= 0 && currentIndex < questions.length - 1) handleQuestionClick(questions[currentIndex + 1]);
      else alert("✅ 해당 교재의 마지막 문제입니다. Taxonomy ID가 저장되었습니다.");
    } catch (err: any) { alert("업데이트 실패: " + err.message); } finally { setIsLoading(false); }
  };

  const createNewQuestion = async () => {
    if (!perms.add) return alert("⛔ 새 문항 추가 권한이 없습니다.");
    if (!selectedBook) return alert("문항을 추가할 교재를 왼쪽 위에서 먼저 선택(조회)해주세요.");
    if (!confirm(`'${selectedBook}' 교재에 새로운 빈 문항을 강제로 추가하시겠습니까?`)) return;
    setIsLoading(true);
    try {
      const newQuestionId = generateUUID();
      const newDbData = { 
        question_id: newQuestionId, source_book_name: selectedBook, book_name: selectedBook, question_number: 'NEW', 
        question: '새로운 문항입니다. 우측 상단의 수정 버튼을 눌러 내용을 입력해주세요.', 
        taxonomy_id: '미분류', difficulty: null 
      };

      const headers = await buildAuthJsonHeaders();
      const res = await fetch("/api/gemini-twin", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          action: "create_question",
          newDbData,
          selectedBook,
          sourceScreen: "/taxonomy-editor",
          sourceLabel: "문제 교정 에디터",
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.question) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }
      const newQ = json.question;
      
      setQuestions(prev => sortQuestionsList([...prev, newQ])); setSelectedQuestion(newQ);
      setEditForm({ 
        page_number: '999', question_number: 'NEW', sub_num: '0', difficulty: '미지정', solving_probability: '', question: newQ.question, question_2: '', answer: '', 
        image_url: '', image_2_url: '', answer_image_url: '', answer_image_2_url: '', 
        image_box: '', image_2_box: '', answer_image_box: '',
        step_1_concept: '', step_2_approach: '', step_3_process: '', step_4_conclusion: '' 
      });
      setIsEditingContent(true);
      setTimeout(() => { const el = document.getElementById(`q-list-${newQ.question_id}`); if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 100);
    } catch (e: any) { alert("추가 실패: " + e.message); } finally { setIsLoading(false); }
  };

  const deleteQuestion = async () => {
    if (!perms.delete) return alert("⛔ 문항 완전 삭제 권한이 없습니다.");
    if (!selectedQuestion) return;
    const targetId = String(selectedQuestion.question_id || "").trim();
    if (!targetId) return;

    setIsLoading(true);
    try {
      const res = await executeInteractiveQuestionDelete({
        questionId: targetId,
        supabaseClient: supabase,
        sourceScreen: "/taxonomy-editor",
        sourceLabel: "문제 교정 에디터",
      });

      if (res.outcome === "CANCELLED") return;

      if (res.outcome === "ERROR") {
        alert("삭제 실패: " + res.error);
        return;
      }

      if (res.outcome === "HIDDEN") {
        setQuestions((prev) =>
          prev.map((q) =>
            q.question_id === targetId ? { ...q, is_hidden: true } : q
          )
        );
        if (showLegacyDuplicates) {
          setSelectedQuestion((prev: any) =>
            prev && prev.question_id === targetId
              ? { ...prev, is_hidden: true }
              : prev
          );
        } else {
          setSelectedQuestion(null);
          setIsEditingContent(false);
        }
        alert(
          "📦 학생 오답·성적 이력을 보존한 채 시험지 출제 숨김(보관) 처리되었습니다."
        );
        return;
      }

      // res.outcome === "DELETED"
      setQuestions((prev) =>
        prev
          .filter((q) => q.question_id !== targetId)
          .map((q) =>
            q.parent_question_id === targetId
              ? { ...q, parent_question_id: null }
              : q
          )
      );
      setSelectedQuestion(null);
      setIsEditingContent(false);
      alert("✅ 문항이 안전하게 삭제되었습니다.");
    } catch (e: any) {
      alert("삭제 실패: " + (e?.message || String(e)));
    } finally {
      setIsLoading(false);
    }
  };

  const executeClone = async () => {
    if (!perms.add) return alert("⛔ 새 문항 추가 권한이 없습니다.");
    if (!selectedQuestion) return;
    const trimmedTargetBook = cloneForm.targetBookName.trim();
    if (!trimmedTargetBook) return alert("대상 교재 이름을 입력하세요.");
    if (isExcludedDiagnosticBookName(trimmedTargetBook)) {
      return alert("⛔ '진단평가' 및 '입학테스트' 명칭은 대외비 보호를 위해 사용할 수 없습니다.");
    }

    setIsLoading(true);
    try {
      const newUuid = generateUUID();
      const parsedSubNum = cloneForm.subNumber ? parseInt(cloneForm.subNumber) : 0;
      
      const rootCloneSourceId =
        String(selectedQuestion.source_question_id || selectedQuestion.question_id || '')
          .trim()
          .replace(/_added_\d+$/i, '') || null;

      const qDbInsert = {
        ...selectedQuestion,
        question_id: newUuid,
        origin_question_id: null,
        source_question_id: rootCloneSourceId,
        source_book_name: trimmedTargetBook,
        book_name: trimmedTargetBook,
        final_printed_page: cloneForm.pageNumber && cloneForm.pageNumber.trim() ? String(parseInt(cloneForm.pageNumber) || cloneForm.pageNumber.trim()) : null,
        question_number: cloneForm.questionNumber || 'NEW',
        sub_num: parsedSubNum,
        parent_question_id: null,
        derivation_type: '복제',
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString()
      };

      const headers = await buildAuthJsonHeaders();
      const res = await fetch("/api/gemini-twin", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          action: "clone_question",
          cloneData: qDbInsert,
          originQuestionId: selectedQuestion.question_id,
          targetBookName: trimmedTargetBook,
          sourceScreen: "/taxonomy-editor",
          sourceLabel: "문제 교정 에디터",
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `HTTP ${res.status}`);
      }

      fetch("/api/gemini-twin", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "invalidate_workbooks_cache" }),
      }).catch(() => {});

      const savedBook = String(json.savedBookName || trimmedTargetBook);
      alert(`✅ [${savedBook}]에 문항이 복제되었습니다!`);
      setIsCloneModalOpen(false);
      
      if (savedBook === selectedBook) fetchQuestions(); 
      else appendWorkbooksToCache([savedBook], true); 
    } catch (e: any) { alert("복제 실패: " + e.message); } finally { setIsLoading(false); }
  };

  const handleImageInput = (file: File, fieldKey: string) => {
    if (file && file.type.startsWith("image/")) { const url = URL.createObjectURL(file); setCropImageSrc(url); setCropTargetField(fieldKey); setHasCropArea(false); if (selectionBoxRef.current) selectionBoxRef.current.style.display = 'none'; }
  };

  const handlePaste = (e: React.ClipboardEvent, fieldKey: string) => {
    const items = e.clipboardData.items;
    for (let i = 0; i < items.length; i++) { if (items[i].type.indexOf("image") !== -1) { e.preventDefault(); handleImageInput(items[i].getAsFile() as File, fieldKey); break; } }
  };

  const handleDrop = (e: React.DragEvent, fieldKey: string) => {
    e.preventDefault(); 
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleImageInput(e.dataTransfer.files[0], fieldKey);
    }
  };

  const handleCropExisting = async (existingUrl: string, fieldKey: string) => {
    if (!existingUrl) return;
    setIsLoading(true);
    try {
      const cleanUrl = getCleanUrl(existingUrl);
      const response = await fetch(cleanUrl);
      const blob = await response.blob();
      const localUrl = URL.createObjectURL(blob);
      
      setCropImageSrc(localUrl);
      setCropTargetField(fieldKey);
      setHasCropArea(false);
      if (selectionBoxRef.current) selectionBoxRef.current.style.display = 'none';
    } catch (e: any) {
      alert("이미지를 불러오는데 실패했습니다: " + e.message);
    } finally {
      setIsLoading(false);
    }
  };

  const handleCropMouseDown = (e: React.MouseEvent<HTMLImageElement>) => {
    e.preventDefault(); 
    if (!imgRef.current) return;
    isCroppingRef.current = true;
    
    const rect = imgRef.current.getBoundingClientRect();
    const x = e.clientX - rect.left;
    const y = e.clientY - rect.top;
    
    cropStartRef.current = { x, y };
    cropRectRef.current = { x, y, w: 0, h: 0 };
    setHasCropArea(false); 
    if (selectionBoxRef.current) selectionBoxRef.current.style.display = 'none';
  };

  const handleCropMouseMove = (e: MouseEvent | React.MouseEvent) => {
    if (!isCroppingRef.current || !cropStartRef.current || !imgRef.current) return;
    
    const rect = imgRef.current.getBoundingClientRect();
    let currentX = e.clientX - rect.left;
    let currentY = e.clientY - rect.top;
    
    currentX = Math.max(0, Math.min(currentX, rect.width));
    currentY = Math.max(0, Math.min(currentY, rect.height));

    const newRect = { 
      x: Math.min(cropStartRef.current.x, currentX), 
      y: Math.min(cropStartRef.current.y, currentY), 
      w: Math.abs(currentX - cropStartRef.current.x), 
      h: Math.abs(currentY - cropStartRef.current.y) 
    };
    
    cropRectRef.current = newRect;
    if (selectionBoxRef.current) { 
      selectionBoxRef.current.style.display = 'block'; 
      selectionBoxRef.current.style.left = `${newRect.x}px`; 
      selectionBoxRef.current.style.top = `${newRect.y}px`; 
      selectionBoxRef.current.style.width = `${newRect.w}px`; 
      selectionBoxRef.current.style.height = `${newRect.h}px`; 
    }
  };

  const handleCropMouseUp = () => { 
    isCroppingRef.current = false; 
    if (cropRectRef.current && cropRectRef.current.w > 0) setHasCropArea(true); 
  };

  const handleCropUpload = async (useOriginal: boolean) => {
    if (!imgRef.current || !cropImageSrc || !cropTargetField) return;
    setIsLoading(true);
    try {
      let blobToUpload: Blob | null = null;
      if (useOriginal || !cropRectRef.current || cropRectRef.current.w === 0) {
        const response = await fetch(cropImageSrc); blobToUpload = await response.blob();
      } else {
        const canvas = document.createElement('canvas');
        const img = imgRef.current;
        const rect = img.getBoundingClientRect();
        
        const renderRatio = Math.min(rect.width / img.naturalWidth, rect.height / img.naturalHeight);
        const renderWidth = img.naturalWidth * renderRatio;
        const renderHeight = img.naturalHeight * renderRatio;
        const offsetX = (rect.width - renderWidth) / 2;
        const offsetY = (rect.height - renderHeight) / 2;

        const safeCropX = Math.max(0, cropRectRef.current.x - offsetX);
        const safeCropY = Math.max(0, cropRectRef.current.y - offsetY);
        const safeCropEndX = Math.min(renderWidth, cropRectRef.current.x + cropRectRef.current.w - offsetX);
        const safeCropEndY = Math.min(renderHeight, cropRectRef.current.y + cropRectRef.current.h - offsetY);
        const safeCropW = safeCropEndX - safeCropX;
        const safeCropH = safeCropEndY - safeCropY;

        if (safeCropW <= 0 || safeCropH <= 0) throw new Error("이미지 영역을 정확히 드래그해주세요.");

        const sourceX = safeCropX / renderRatio;
        const sourceY = safeCropY / renderRatio;
        const sourceW = safeCropW / renderRatio;
        const sourceH = safeCropH / renderRatio;

        canvas.width = sourceW;
        canvas.height = sourceH;
        const ctx = canvas.getContext('2d'); 
        if (!ctx) throw new Error("Canvas 생성 실패");
        
        ctx.drawImage(img, sourceX, sourceY, sourceW, sourceH, 0, 0, sourceW, sourceH);
        blobToUpload = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
      }
      
      if (!blobToUpload) throw new Error("이미지 변환 실패");
      
      const fileName = `crop_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.png`;
      const base64DataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ""));
        reader.onerror = reject;
        reader.readAsDataURL(blobToUpload!);
      });

      const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://kfwlmbwornivkrvoeqdh.supabase.co";
      let finalUploadUrl = `${baseUrl}/storage/v1/object/public/question_images/${fileName}`;

      const serverUpload = await uploadQuestionImageServerAction(base64DataUrl, fileName, "image/png");
      if (serverUpload.success && serverUpload.publicUrl) {
        finalUploadUrl = serverUpload.publicUrl;
      } else {
        const { error } = await supabase.storage.from('question_images').upload(fileName, blobToUpload, { contentType: 'image/png' });
        if (error) throw new Error(serverUpload.error || error.message);
      }
      
      setEditForm(prev => ({ ...prev, [cropTargetField as string]: finalUploadUrl })); 

      if (selectedQuestion) {
        const updRes = await updateQuestionServerAction(
          selectedQuestion.question_id,
          { [cropTargetField]: finalUploadUrl },
          undefined,
          { changeKind: "IMAGE_EDIT", actionLabel: "문항 이미지 크롭 업로드" }
        );
        if (!updRes.success) {
          throw new Error(updRes.error || "이미지 정보 저장에 실패했습니다.");
        }
        
        const updatedQuestion = { ...selectedQuestion, [cropTargetField]: finalUploadUrl };
        setSelectedQuestion(updatedQuestion);
        setQuestions(prev => prev.map(q => q.question_id === selectedQuestion.question_id ? updatedQuestion : q));
      }
      
      setCropImageSrc(null); setCropTargetField(null); 
      alert("✅ 이미지가 성공적으로 잘라내어 저장(업서트)되었습니다!");
    } catch (err: any) { alert("이미지 업로드 실패: " + err.message); } finally { setIsLoading(false); }
  };

  // 🌟 이미지 삭제 버튼 클릭 시: 폼 상태에서 제거함과 동시에 DB(question_db 및 textbook_question.raw_metadata)에서도 해당 문항의 이미지 정보를 즉시 비웁니다.
  const handleDeleteImage = async (fieldKey: string, boxFieldKey?: string) => {
    const resolvedBoxKey =
      boxFieldKey ||
      (fieldKey === "image_url"
        ? "image_box"
        : fieldKey === "image_2_url"
        ? "image_2_box"
        : fieldKey === "answer_image_url"
        ? "answer_image_box"
        : undefined);

    setEditForm((prev) => ({
      ...prev,
      [fieldKey]: "",
      ...(resolvedBoxKey ? { [resolvedBoxKey]: "" } : {}),
    }));

    if (!selectedQuestion) return;

    const dbPatch: Record<string, any> = {
      [fieldKey]: null,
      ...(resolvedBoxKey ? { [resolvedBoxKey]: null } : {}),
    };

    try {
      if (!perms.edit) throw new Error("⛔ 문항 & 해설 & 이미지 수정 권한이 없습니다.");
      const srvRes = await updateQuestionServerAction(
        selectedQuestion.question_id,
        dbPatch,
        undefined,
        { changeKind: "IMAGE_EDIT", actionLabel: "문항 이미지 삭제" }
      );
      if (!srvRes.success) {
        throw new Error(srvRes.error || "이미지 정보 삭제에 실패했습니다.");
      }

      const nextRawMeta =
        selectedQuestion.raw_metadata && typeof selectedQuestion.raw_metadata === "object"
          ? {
              ...selectedQuestion.raw_metadata,
              [fieldKey]: null,
              ...(fieldKey === "image_url" ? { imageUrl: null, image_deleted: true } : {}),
              ...(fieldKey === "image_2_url" ? { image2Url: null, image_2_deleted: true } : {}),
              ...(fieldKey === "answer_image_url" ? { answerImageUrl: null, answer_image_deleted: true } : {}),
              ...(fieldKey === "answer_image_2_url" ? { answerImage2Url: null, answer_image_2_deleted: true } : {}),
              ...(resolvedBoxKey ? { [resolvedBoxKey]: null } : {}),
            }
          : selectedQuestion.raw_metadata;

      const updatedQuestion = {
        ...selectedQuestion,
        ...dbPatch,
        ...(nextRawMeta !== undefined ? { raw_metadata: nextRawMeta } : {}),
      };
      setSelectedQuestion(updatedQuestion);
      setQuestions((prev) =>
        prev.map((q) => (q.question_id === selectedQuestion.question_id ? updatedQuestion : q))
      );
    } catch (err: any) {
      alert("이미지 정보 삭제 실패: " + err.message);
    }
  };

  // 🌟 [핵심 변경] 저장 버튼 클릭 시, 폼에 들고 있는 문자열 박스(비율)들을 객체로 파싱해서 DB에 정확하게 저장!
  const saveQuestionContent = async () => {
    if (!perms.edit) return alert("⛔ 문항 & 해설 & 이미지 수정 권한이 없습니다.");
    if (!selectedQuestion) return;
    setIsLoading(true);
    try {
      const parsedPage = parseInt(editForm.page_number) || null;
      const parsedSubNum = parseInt(editForm.sub_num) || 0;
      const rawProbStr = String(editForm.solving_probability ?? '').trim();
      const rawProbNum = rawProbStr === '' ? null : Number(rawProbStr);
      const parsedProbability = rawProbNum !== null && Number.isFinite(rawProbNum) ? Math.round(rawProbNum) : null;

      const normalizeBoxForDb = (raw: any) => {
        if (!raw || raw === 'null' || raw === 'undefined') return null;
        let parsed = raw;
        for (let i = 0; i < 4; i++) {
          if (typeof parsed === 'string') {
            try { parsed = JSON.parse(parsed); } catch(e) { break; }
          } else { break; }
        }
        if (Array.isArray(parsed)) return { bbox: parsed };
        if (parsed && typeof parsed === 'object' && Object.keys(parsed).length > 0) return parsed;
        return null;
      };

      const cleanImageUrl = editForm.image_url?.trim() || null;
      const cleanImage2Url = editForm.image_2_url?.trim() || null;
      const cleanAnswerImageUrl = editForm.answer_image_url?.trim() || null;
      const cleanAnswerImage2Url = editForm.answer_image_2_url?.trim() || null;

      const parsedImgBox = cleanImageUrl ? normalizeBoxForDb(editForm.image_box) : null;
      const parsedImg2Box = cleanImage2Url ? normalizeBoxForDb(editForm.image_2_box) : null;
      const parsedAnsImgBox = cleanAnswerImageUrl ? normalizeBoxForDb(editForm.answer_image_box) : null;

      const finalPrintedPageStr =
        parsedPage !== null
          ? String(parsedPage)
          : editForm.page_number && String(editForm.page_number).trim()
            ? String(editForm.page_number).trim()
            : null;

      const updateData = {
        final_printed_page: finalPrintedPageStr, question_number: editForm.question_number, sub_num: parsedSubNum,
        difficulty: editForm.difficulty === '미지정' ? null : editForm.difficulty, solving_probability: parsedProbability,
        question: editForm.question, question_2: editForm.question_2 || null, answer: editForm.answer,
        
        image_url: cleanImageUrl, 
        image_2_url: cleanImage2Url, 
        answer_image_url: cleanAnswerImageUrl, 
        answer_image_2_url: cleanAnswerImage2Url,
        
        // 🌟 박스(배율) JSON 데이터 저장 (이미지가 삭제된 경우 박스 데이터도 함께 null로 정리)
        image_box: parsedImgBox, 
        image_2_box: parsedImg2Box ? JSON.stringify(parsedImg2Box) : null, 
        answer_image_box: parsedAnsImgBox,

        step_1_concept: editForm.step_1_concept, step_2_approach: editForm.step_2_approach, step_3_process: editForm.step_3_process, step_4_conclusion: editForm.step_4_conclusion
      };

      const tqUpdate = { page_number: parsedPage || 0, question_number: updateData.question_number, question: updateData.question, answer: updateData.answer };
      const srvUpdate = await updateQuestionServerAction(
        selectedQuestion.question_id,
        updateData,
        tqUpdate,
        { changeKind: "QUESTION_EDIT", actionLabel: "문항 & 해설 & 이미지 수정" }
      );
      if (!srvUpdate.success) {
        throw new Error(srvUpdate.error || "문항 수정 저장에 실패했습니다.");
      }

      const nextRawMeta =
        selectedQuestion.raw_metadata && typeof selectedQuestion.raw_metadata === "object"
          ? {
              ...selectedQuestion.raw_metadata,
              image_url: cleanImageUrl,
              imageUrl: cleanImageUrl,
              image_deleted: !cleanImageUrl,
              image_2_url: cleanImage2Url,
              image2Url: cleanImage2Url,
              image_2_deleted: !cleanImage2Url,
              answer_image_url: cleanAnswerImageUrl,
              answerImageUrl: cleanAnswerImageUrl,
              answer_image_deleted: !cleanAnswerImageUrl,
              answer_image_2_url: cleanAnswerImage2Url,
              answerImage2Url: cleanAnswerImage2Url,
              answer_image_2_deleted: !cleanAnswerImage2Url,
              image_box: parsedImgBox,
              image_2_box: parsedImg2Box ? JSON.stringify(parsedImg2Box) : null,
              answer_image_box: parsedAnsImgBox,
            }
          : selectedQuestion.raw_metadata;

      const updatedQuestion = {
        ...selectedQuestion,
        ...updateData,
        ...(nextRawMeta !== undefined ? { raw_metadata: nextRawMeta } : {}),
      };
      setQuestions(prev => sortQuestionsList(prev.map(q => q.question_id === selectedQuestion.question_id ? updatedQuestion : q)));
      setSelectedQuestion(updatedQuestion); setIsEditingContent(false);
      
      alert("✅ 모든 정보(이미지 2개 배율 포함)가 성공적으로 저장되었습니다!");
    } catch (err: any) { alert("수정 실패: " + err.message); } finally { setIsLoading(false); }
  };

  // 🌟 나눔스퀘어(NanumSquare) 웹폰트 Base64 인라인 임베딩 + 로지카 본교재 스타일 정규화 후 고해상도 이미지로 변환·업로드하는 헬퍼
  const uploadSvgAsPngToStorage = async (
    svgRaw: string,
    prefix: string
  ): Promise<{ url: string | null; error?: string }> => {
    if (!svgRaw || typeof svgRaw !== "string" || !svgRaw.includes("<svg")) {
      return { url: null, error: "유효한 SVG 코드가 아닙니다." };
    }
    try {
      const rendered = await renderLogicaSvgToPngData(svgRaw, 3);
      if (!rendered || (!rendered.dataUrl && !rendered.blob)) {
        return { url: null, error: "SVG 이미지를 PNG/WebP로 변환하지 못했습니다." };
      }

      const contentType = rendered.contentType || "image/png";
      const ext = contentType === "image/webp" ? "webp" : contentType === "image/jpeg" ? "jpg" : "png";
      const fileName = `${prefix}_${Date.now()}_${Math.random().toString(36).substring(2, 7)}.${ext}`;
      const baseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || "https://kfwlmbwornivkrvoeqdh.supabase.co";

      let lastErr = "";
      // 1차: 서버 액션(SERVICE_ROLE_KEY)을 통해 RLS 정책과 무관하게 안전 업로드
      if (rendered.dataUrl) {
        const serverRes = await uploadQuestionImageServerAction(rendered.dataUrl, fileName, contentType);
        if (serverRes.success && serverRes.publicUrl) {
          return { url: serverRes.publicUrl };
        }
        lastErr = serverRes.error || "서버 이미지 업로드 실패";
        console.warn("SVG->이미지 서버 업로드 경고:", lastErr);
      }

      // 2차 폴백: 클라이언트 직접 업로드 시 upsert:true를 제거하여 RLS UPDATE 정책 위반 방지
      if (rendered.blob) {
        const { error } = await supabase.storage
          .from("question_images")
          .upload(fileName, rendered.blob, { contentType });
        if (!error) {
          return { url: `${baseUrl}/storage/v1/object/public/question_images/${fileName}` };
        }
        lastErr = lastErr ? `${lastErr} / ${error.message}` : error.message;
        console.warn("SVG->이미지 스토리지 업로드 경고:", error.message);
      }
      return { url: null, error: lastErr || "스토리지 업로드 실패" };
    } catch (e: any) {
      console.error("SVG 렌더링/업로드 오류:", e);
      return { url: null, error: e?.message || "SVG 렌더링/업로드 중 예외 발생" };
    }
  };

  const openTwinGeneratorModal = () => {
    if (!perms.twin) return alert("⛔ 팩토리 전용 쌍둥이/유사 문제 생성 권한이 없습니다.");
    if (!selectedQuestion) return alert("원본 문항을 먼저 왼쪽 리스트에서 선택해주세요.");

    const taxStr = getKoreanPath(selectedQuestion.taxonomy_id);
    if (!taxStr || taxStr === "분류 정보 없음" || taxStr === "미분류") {
      if (
        !confirm(
          "현재 문항의 분류(Taxonomy)가 지정되지 않았습니다.\nAI가 문항의 핵심 개념을 파악하기 어려울 수 있습니다. 그래도 계속하시겠습니까?"
        )
      ) {
        return;
      }
    }

    setIsGeneratingTwins(false);
    setGeneratedTwins([]);
    setTwinTargetBook(ACADEMY_BANK_BOOK_NAME);
    setSimilarTargetBook(ACADEMY_BANK_BOOK_NAME);
    setIsTwinModalOpen(true);
  };

  const handleGenerateTwins = async (
    modelOverride?: any,
    styleModeOverride?: LogicaImageStyleMode
  ) => {
    if (!perms.twin) return alert("⛔ 팩토리 전용 쌍둥이/유사 문제 생성 권한이 없습니다.");
    if (!selectedQuestion) return alert("원본 문항을 먼저 왼쪽 리스트에서 선택해주세요.");

    const allowedTwinModels = ["gemini-3.8-flash", "gemini-4-neon", "gemini-4-carbon"] as const;
    const targetModel: (typeof allowedTwinModels)[number] =
      allowedTwinModels.includes(modelOverride)
        ? modelOverride
        : twinAiModel || "gemini-3.8-flash";

    const activeStyleMode: LogicaImageStyleMode =
      styleModeOverride || twinImageStyleMode || "auto";
    if (styleModeOverride) {
      setTwinImageStyleMode(styleModeOverride);
    }

    setTwinAiModel(targetModel);

    const taxStr = getKoreanPath(selectedQuestion.taxonomy_id);
    setIsGeneratingTwins(true);
    setGeneratedTwins([]);

    if (!isTwinModalOpen) {
      setTwinTargetBook(ACADEMY_BANK_BOOK_NAME);
      setSimilarTargetBook(ACADEMY_BANK_BOOK_NAME);
      setIsTwinModalOpen(true);
    }

    try {
      const { data: { session } } = await supabase.auth.getSession();

      const res = await fetch('/api/gemini-twin', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token}`
        },
        body: JSON.stringify({ 
          questionId: selectedQuestion.question_id,
          originalQuestion: selectedQuestion.question,
          originalQuestion2: selectedQuestion.question_2 || '',
          originalAnswer: selectedQuestion.answer, 
          visualDesc: selectedQuestion.visual_desc || '',
          taxonomyStr: taxStr,
          step1Concept: selectedQuestion.step_1_concept || '',
          step2Approach: selectedQuestion.step_2_approach || '',
          step3Process: selectedQuestion.step_3_process || '',
          step4Conclusion: selectedQuestion.step_4_conclusion || '',
          imageUrl: selectedQuestion.image_url ? getCleanUrl(selectedQuestion.image_url) : '',
          image2Url: selectedQuestion.image_2_url ? getCleanUrl(selectedQuestion.image_2_url) : '',
          answerImageUrl: selectedQuestion.answer_image_url ? getCleanUrl(selectedQuestion.answer_image_url) : '',
          modelName: targetModel,
          imageStyleMode: activeStyleMode,
        })
      });

      const contentType = res.headers.get("content-type");
      if (!res.ok || !contentType?.includes("application/json")) throw new Error(`AI 서버 연결 오류 (${res.status})`);

      const data = await res.json();
      if (!data.success) throw new Error(data.error);

      const cleanedTwins = data.data.map((twin: any, idx: number) => ({
        ...twin,
        question: twin.question?.replace(/\\\\(?=[a-zA-Z])/g, '\\'),
        question_2: twin.question_2?.replace(/\\\\(?=[a-zA-Z])/g, '\\') || '',
        answer: twin.answer?.replace(/\\\\(?=[a-zA-Z])/g, '\\'),
        step_1_concept: twin.step_1_concept?.replace(/\\\\(?=[a-zA-Z])/g, '\\'),
        step_2_approach: twin.step_2_approach?.replace(/\\\\(?=[a-zA-Z])/g, '\\'),
        step_3_process: twin.step_3_process?.replace(/\\\\(?=[a-zA-Z])/g, '\\'),
        step_4_conclusion: twin.step_4_conclusion?.replace(/\\\\(?=[a-zA-Z])/g, '\\'),
        svg_code: twin.svg_code ? normalizeLogicaSvgTypographyAndStyle(twin.svg_code) : '',
        base_overlay_svg: twin.base_overlay_svg || twin.svg_code || '',
        answer_svg_code: twin.answer_svg_code ? normalizeLogicaSvgTypographyAndStyle(twin.answer_svg_code) : '',
        illustration_prompt: twin.illustration_prompt || '',
        illustration_layout: twin.illustration_layout || 'center',
        has_hybrid_illustration: Boolean(twin.has_hybrid_illustration),
        isSelected: true,
        isPreviewMode: true,
        question_type: twin.question_type || (idx === 0 ? '쌍둥이' : '유사')
      }));

      setGeneratedTwins(cleanedTwins);
    } catch (e: any) { alert("쌍둥이 생성 중 오류 발생: " + e.message); } finally { setIsGeneratingTwins(false); }
  };

  const handleRegenerateTwinIllustration = async (idx: number) => {
    const targetTwin = generatedTwins[idx];
    if (!targetTwin || !selectedQuestion) return;
    setRegeneratingIllustIdx(idx);
    try {
      const { data: { session } } = await supabase.auth.getSession();
      const res = await fetch('/api/gemini-twin', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token}`,
        },
        body: JSON.stringify({
          action: 'regenerate_illustration',
          sourceScreen: '/taxonomy-editor',
          twinQuestion: `${targetTwin.question || ''} ${targetTwin.question_2 || ''}`.trim(),
          visualDesc: selectedQuestion.visual_desc || '',
          illustrationPrompt: targetTwin.illustration_prompt || '',
          illustrationLayout: targetTwin.illustration_layout || 'center',
          baseOverlaySvg: targetTwin.base_overlay_svg || targetTwin.svg_code || '',
          referenceImageUrl: selectedQuestion.image_url
            ? getCleanUrl(selectedQuestion.image_url)
            : selectedQuestion.image_2_url
            ? getCleanUrl(selectedQuestion.image_2_url)
            : '',
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `삽화 생성 실패 (HTTP ${res.status})`);
      }
      setGeneratedTwins((prev) =>
        prev.map((item, i) =>
          i === idx
            ? {
                ...item,
                svg_code: json.svg_code,
                illustration_prompt: json.illustration_prompt || item.illustration_prompt,
                has_hybrid_illustration: true,
                visual_mode: 'hybrid_illustration',
              }
            : item
        )
      );
    } catch (e: any) {
      alert("출판사 화풍 삽화 생성 실패: " + (e?.message || String(e)));
    } finally {
      setRegeneratingIllustIdx(null);
    }
  };

  const handleFixLatex = async () => {
    if (!perms.edit) return alert("⛔ 문항 & 해설 & 이미지 수정 권한이 없습니다.");
    if (!selectedQuestion) return alert("원본 문항을 먼저 선택해주세요.");
    if (!confirm("AI를 사용하여 깨진 수식을 완벽한 LaTeX 형태로 자동 교정하시겠습니까?\n\n수정된 내용은 즉시 저장됩니다.")) return;

    setIsFixingLatex(true);
    try {
      const payload = {
        question: selectedQuestion.question || "",
        answer: selectedQuestion.answer || "",
        step_1_concept: selectedQuestion.step_1_concept || "",
        step_2_approach: selectedQuestion.step_2_approach || "",
        step_3_process: selectedQuestion.step_3_process || "",
        step_4_conclusion: selectedQuestion.step_4_conclusion || ""
      };

      const { data: { session } } = await supabase.auth.getSession();

      const res = await fetch('/api/gemini-fix-latex', {
        method: 'POST',
        headers: { 
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${session?.access_token}`
        },
        body: JSON.stringify(payload)
      });

      if (!res.ok) throw new Error(`서버 연결 오류 (${res.status})`);
      const data = await res.json();
      if (!data.success) throw new Error(data.error);

      const updatedQuestion = { ...selectedQuestion, ...data.data };
      
      setEditForm(prev => ({
        ...prev,
        question: data.data.question || prev.question,
        answer: data.data.answer || prev.answer,
        step_1_concept: data.data.step_1_concept || prev.step_1_concept,
        step_2_approach: data.data.step_2_approach || prev.step_2_approach,
        step_3_process: data.data.step_3_process || prev.step_3_process,
        step_4_conclusion: data.data.step_4_conclusion || prev.step_4_conclusion,
      }));
      
      setSelectedQuestion(updatedQuestion);
      setQuestions(prev => prev.map(q => q.question_id === updatedQuestion.question_id ? updatedQuestion : q));

      const latexUpdatePayload = {
        question: data.data.question,
        answer: data.data.answer,
        step_1_concept: data.data.step_1_concept,
        step_2_approach: data.data.step_2_approach,
        step_3_process: data.data.step_3_process,
        step_4_conclusion: data.data.step_4_conclusion,
      };
      const srvLatex = await updateQuestionServerAction(
        selectedQuestion.question_id,
        latexUpdatePayload,
        { question: data.data.question, answer: data.data.answer },
        { changeKind: "LATEX_AI_FIX", actionLabel: "AI LaTeX 수식 자동 교정" }
      );
      if (!srvLatex.success) {
        throw new Error(srvLatex.error || "AI 수식 교정 결과 저장에 실패했습니다.");
      }

      alert("✅ AI 수식 교정이 완벽하게 적용되어 저장되었습니다!");

    } catch (e: any) {
      alert("수식 교정 중 오류 발생: " + e.message);
    } finally {
      setIsFixingLatex(false);
    }
  };

  const saveTwinsToDB = async () => {
    const selectedTwinsToSave = generatedTwins.filter(t => t.isSelected !== false);
    if (selectedTwinsToSave.length === 0) return alert("저장할 문항을 하나 이상 체크박스에서 선택해주세요.");
    
    const twinCount = selectedTwinsToSave.filter(t => t.question_type !== '유사').length;
    const similarCount = selectedTwinsToSave.filter(t => t.question_type === '유사').length;

    if (
      (twinCount > 0 && isExcludedDiagnosticBookName(twinTargetBook)) ||
      (similarCount > 0 && isExcludedDiagnosticBookName(similarTargetBook))
    ) {
      return alert("⛔ '진단평가' 및 '입학테스트' 명칭은 대외비 보호를 위해 사용할 수 없습니다.");
    }

    let confirmMsg = `선택된 ${selectedTwinsToSave.length}개의 문항을 저장하시겠습니까?`;
    if (twinCount > 0 && similarCount > 0) {
      confirmMsg = `쌍둥이 ${twinCount}개 ➔ [${twinTargetBook}]\n유사 ${similarCount}개 ➔ [${similarTargetBook}]\n위 설정대로 마스터 DB에 저장하시겠습니까?`;
    } else if (twinCount > 0) {
      confirmMsg = `쌍둥이 ${twinCount}개 ➔ [${twinTargetBook}] 교재로 저장하시겠습니까?`;
    } else if (similarCount > 0) {
      confirmMsg = `유사 ${similarCount}개 ➔ [${similarTargetBook}] 교재로 저장하시겠습니까?`;
    }

    if (!confirm(confirmMsg)) return;

    setIsLoading(true);
    try {
      const baseQNum = String(selectedQuestion.question_number || 'NEW').replace(/-(?:TWIN|SIMILAR|T|S)\d+$/i, '');
      const origBookName = String(selectedQuestion.source_book_name || selectedQuestion.book_name || selectedBook || '').trim();
      const origPage = selectedQuestion.final_printed_page ?? selectedQuestion.detected_page_num ?? null;
      const taxCode = selectedQuestion.taxonomy_id ? String(selectedQuestion.taxonomy_id).trim().toUpperCase() : null;
      const syncedItemId = selectedQuestion.item_id || (taxCode && /-\d{3}$/.test(taxCode) ? taxCode : null);
      const rootSourceQuestionId =
        String(selectedQuestion.source_question_id || selectedQuestion.question_id || '')
          .trim()
          .replace(/_added_\d+$/i, '') || null;

      const twinInserts: any[] = [];
      for (const twin of selectedTwinsToSave) {
        const rawTargetBook = twin.question_type === '유사' ? similarTargetBook : twinTargetBook;
        const targetBook = String(rawTargetBook || ACADEMY_BANK_BOOK_NAME)
          .replace(/\s*(?:쌍둥이|유사|TWIN|SIMILAR)\s*$/i, '')
          .trim() || ACADEMY_BANK_BOOK_NAME;
        const newQId = generateUUID();

        // 🌟 새로 생성된 SVG 도형/그래프/삽화 코드가 있으면 고해상도 이미지로 렌더링 후 Supabase Storage에 자동 업로드!
        // (업로드 실패 시 원본 이미지가 변형 문제에 잘못 저장되지 않도록 즉시 오류를 발생시켜 차단)
        let finalImg1Url = selectedQuestion.image_url || null;
        let finalImg2Url = selectedQuestion.image_2_url || null;
        let finalAnsImgUrl = selectedQuestion.answer_image_url || null;

        if (twin.svg_code && String(twin.svg_code).includes("<svg")) {
          const uploadRes = await uploadSvgAsPngToStorage(twin.svg_code, `twin_${newQId}_core`);
          if (!uploadRes.url) {
            throw new Error(
              `[${twin.question_type || "쌍둥이"}] 변형된 그림 이미지 업로드에 실패하여 저장을 중단했습니다. (사유: ${uploadRes.error || "알 수 없음"})\n잠시 후 다시 시도해 주세요.`
            );
          }
          if (!selectedQuestion.image_url && selectedQuestion.image_2_url) {
            finalImg2Url = uploadRes.url;
          } else {
            finalImg1Url = uploadRes.url;
            finalImg2Url = null;
          }
        }

        if (twin.answer_svg_code && String(twin.answer_svg_code).includes("<svg")) {
          const uploadAnsRes = await uploadSvgAsPngToStorage(twin.answer_svg_code, `twin_${newQId}_sol`);
          if (!uploadAnsRes.url) {
            throw new Error(
              `[${twin.question_type || "쌍둥이"}] 변형된 해설 이미지 업로드에 실패하여 저장을 중단했습니다. (사유: ${uploadAnsRes.error || "알 수 없음"})`
            );
          }
          finalAnsImgUrl = uploadAnsRes.url;
        }

        twinInserts.push({
          question_id: newQId,
          parent_question_id: null,
          source_question_id: rootSourceQuestionId,
          source_book_name: targetBook,
          book_name: targetBook,
          detected_page_num: selectedQuestion.detected_page_num || 0,
          final_printed_page: selectedQuestion.final_printed_page,
          question_number: baseQNum,
          question: twin.question,
          question_2: twin.question_2 !== undefined && twin.question_2 !== '' ? twin.question_2 : (selectedQuestion.question_2 || null),
          answer: twin.answer,
          step_1_concept: twin.step_1_concept,
          step_2_approach: twin.step_2_approach,
          step_3_process: twin.step_3_process,
          step_4_conclusion: twin.step_4_conclusion,
          item_id: syncedItemId,
          taxonomy_id: taxCode,
          taxonomy_name: selectedQuestion.taxonomy_name || null,
          sub_taxonomy_id: selectedQuestion.sub_taxonomy_id || null,
          sub_taxonomy_name: selectedQuestion.sub_taxonomy_name || null,
          thk_taxonomy_id: selectedQuestion.thk_taxonomy_id || null,
          thk_taxonomy_name: selectedQuestion.thk_taxonomy_name || null,
          difficulty: selectedQuestion.difficulty || '중',
          is_human_verified: true,
          problem_type: selectedQuestion.problem_type || null,
          derivation_type: 'DERIVED',
          raw_source_tags: {
            generated_from: {
              question_id: rootSourceQuestionId || selectedQuestion.question_id,
              book_name: origBookName || null,
              page: origPage,
              question_number: baseQNum,
            },
            generated_by: 'AI',
            twin_type: twin.question_type === '유사' ? '유사' : '쌍둥이',
          },

          // 🌟 새로 렌더링된 이미지 URL(또는 기존 이미지 URL) 및 배율 박스 속성 저장
          image_url: finalImg1Url,
          image_2_url: finalImg2Url,
          answer_image_url: finalAnsImgUrl,
          answer_image_2_url: selectedQuestion.answer_image_2_url || null,
          image_box: selectedQuestion.image_box,
          image_2_box: selectedQuestion.image_2_box,
          answer_image_box: selectedQuestion.answer_image_box,

          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString()
        });
      }

      // 서버 액션(SERVICE_ROLE_KEY + 권한 검증 + 감사 이력 기록)으로 question_db 및 textbook_question 일괄 저장
      const srvSave = await saveTwinsServerAction(twinInserts);
      const savedTwins = twinInserts.map((q) => assignToAcademyBank(q, q.book_name));
      const uniqueBooks = [ACADEMY_BANK_BOOK_NAME];
      if (!srvSave.success) {
        throw new Error(srvSave.error || "쌍둥이/유사 문항 저장에 실패했습니다.");
      }

      // 🌟 저장 즉시 좌측 트리(부모의 자식/형제 목록)에 새로 생성된 문항들이 바로 반영되도록 상태 업데이트
      setQuestions(prev => sortQuestionsList([...prev, ...savedTwins]));

      alert(`✅ 선택된 ${selectedTwinsToSave.length}개의 문항이 성공적으로 저장되었습니다!`);
      setIsTwinModalOpen(false);
      setTwinAiModel('gemini-3.8-flash');
      
      appendWorkbooksToCache(uniqueBooks); 

    } catch (e: any) { alert("쌍둥이 저장 실패: " + e.message); } finally { setIsLoading(false); }
  };

  const handleTwinChange = (index: number, field: string, value: any) => {
    const updated = [...generatedTwins];
    updated[index][field] = value;
    setGeneratedTwins(updated);
  };

  const latestFilterOutcome = useMemo(
    () =>
      filterLatestQuestionsForBook(rawQuestions, {
        targetBook: bookVersionContext.targetBook || selectedBook,
        placedQidSet: bookVersionContext.placedQids,
        isManagedDraft: bookVersionContext.isManagedDraft,
        supersededIds: bookVersionContext.supersededIds,
      }),
    [rawQuestions, bookVersionContext, selectedBook]
  );

  const questions = useMemo(
    () => (showLegacyDuplicates ? rawQuestions : latestFilterOutcome.latestRows),
    [showLegacyDuplicates, rawQuestions, latestFilterOutcome]
  );

  const hiddenLegacyCount = latestFilterOutcome.hiddenCount;

  useEffect(() => {
    if (!showLegacyDuplicates && selectedQuestion?.question_id) {
      const activeSet = new Set(
        latestFilterOutcome.latestRows.map((q) => String(q.question_id).trim())
      );
      if (!activeSet.has(String(selectedQuestion.question_id).trim())) {
        setSelectedQuestion(null);
        setIsEditingContent(false);
      }
    }
  }, [showLegacyDuplicates, latestFilterOutcome, selectedQuestion]);

  const allQMap = useMemo(() => new Map(questions.map(q => [String(q.question_id).trim().toLowerCase(), q])), [questions]);

  const activeParentQuestion = useMemo(() => {
    if (!selectedQuestion?.parent_question_id) return null;
    let currPid = String(selectedQuestion.parent_question_id).trim();
    if (!currPid || currPid.toLowerCase() === 'null') return null;
    let foundParent: any = null;
    const visited = new Set<string>();
    while (currPid && !visited.has(currPid.toLowerCase())) {
      visited.add(currPid.toLowerCase());
      const pObj = allQMap.get(currPid.toLowerCase());
      if (pObj) {
        foundParent = pObj;
        const nextPid = pObj.parent_question_id ? String(pObj.parent_question_id).trim() : '';
        if (nextPid && nextPid.toLowerCase() !== 'null') {
          currPid = nextPid;
        } else {
          break;
        }
      } else {
        break;
      }
    }
    return foundParent;
  }, [selectedQuestion, allQMap]);

  const normalRoots = useMemo(() => questions.filter(q => {
      const pid = q.parent_question_id;
      return !pid || String(pid).trim().toLowerCase() === 'null' || String(pid).trim() === '';
  }), [questions]);

  const trueOrphans = useMemo(() => questions.filter(q => {
      const pid = q.parent_question_id;
      return pid && String(pid).trim().toLowerCase() !== 'null' && String(pid).trim() !== '' && !allQMap.has(String(pid).trim().toLowerCase());
  }), [questions, allQMap]);

  const childrenMap = useMemo(() => {
    const map = new Map<string, any[]>();
    questions.forEach(q => {
      const pid = q.parent_question_id;
      if (pid && String(pid).trim().toLowerCase() !== 'null' && String(pid).trim() !== '') {
        const key = String(pid).trim().toLowerCase();
        if (!map.has(key)) map.set(key, []);
        map.get(key)!.push(q);
      }
    });
    return map;
  }, [questions]);

  const getDescendants = (parentId: string, visited = new Set<string>()): any[] => {
    if (visited.has(parentId)) return [];
    visited.add(parentId);
    const children = childrenMap.get(parentId.toLowerCase()) || [];
    let result = [...children];
    children.forEach(c => { result = [...result, ...getDescendants(String(c.question_id).trim().toLowerCase(), visited)]; });
    return result;
  };

  const questionDbBookSet = useMemo(() => new Set<string>(questionDbBooks), [questionDbBooks]);

  const duplicateQuestionMap = useMemo<Map<string, QuestionDuplicateFlag>>(
    () => analyzeBookInternalDuplicates(questions, selectedBook),
    [questions, selectedBook]
  );

  return {
    isAuthorized, perms, isTaxonomyLoading, isWorkbooksLoading, workbookScanProgress,
    isDeepDupScanned, isScanningDuplicates,
    isFetchingQuestions, fetchStepMessage, loadWorkbooks,
    workbooks, questionDbBookSet, workbookMetaMap, duplicateQuestionMap,
    selectedBook, questions, selectedQuestion, isLoading,
    showLegacyDuplicates, setShowLegacyDuplicates, hiddenLegacyCount,
    isEditingContent, editForm, cropImageSrc, cropTargetField, hasCropArea, imgRef, selectionBoxRef,
    selD1, selD2, selD3, selD4, selD5, selD6, selD7, selD8,
    isGeneratingTwins, generatedTwins, isTwinModalOpen, isCloneModalOpen, cloneForm,
    twinTargetBook, similarTargetBook, isFixingLatex, twinAiModel, setTwinAiModel,
    twinImageStyleMode, setTwinImageStyleMode, regeneratingIllustIdx, handleRegenerateTwinIllustration,
    d1Options, d2Options, d3Options, d4Options, d5Options, d6Options, d7Options, d8Options, finalCalculatedTaxId,
    normalRoots, trueOrphans, getDescendants, activeParentQuestion,
    setSelectedBook, setEditForm, setIsEditingContent, setCropImageSrc, setCropTargetField, setHasCropArea,
    setSelD8, setIsTwinModalOpen, setGeneratedTwins, setIsCloneModalOpen, setCloneForm, setTwinTargetBook, setSimilarTargetBook,
    handleRenameBook, fetchQuestions, getKoreanPath, handleAutoFillTaxonomy, handleD1Change, handleD2Change, handleD3Change, handleD4Change, handleD5Change, handleD6Change, handleD7Change,
    handleQuestionClick, saveTaxonomy, createNewQuestion, deleteQuestion, executeClone, handleImageInput, handlePaste, handleDrop, handleCropMouseDown, handleCropMouseMove, handleCropMouseUp, handleCropUpload,
    handleCropExisting, handleDeleteImage,
    saveQuestionContent, openTwinGeneratorModal, handleGenerateTwins, saveTwinsToDB, handleTwinChange, handleFixLatex
  };
}