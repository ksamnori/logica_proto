// src/app/(dashboard)/taxonomy-workbench/page.tsx
"use client";

import React, {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { ensureAdminMathJaxLoaded } from "@/lib/mathJaxFontConfig";
import { isConfidentialExamText } from "@/lib/confidentialExamGuard";
import { invalidateClientTaxonomyMasterCache } from "@/lib/taxonomyMasterClient";
import { taxSort } from "@/app/(dashboard)/taxonomy-editor/taxonomyUtils";
import BookQuestionQueuePane from "./_components/BookQuestionQueuePane";
import ActiveProblemFocusPane from "./_components/ActiveProblemFocusPane";
import CategoryMembersGrid from "./_components/CategoryMembersGrid";
import AdjacentCategoryMover from "./_components/AdjacentCategoryMover";
import {
  HOLD_QUEUE_BOOK_KEY,
  detectBookGradeLabel,
  extractHoldMeta,
  isExcludedWorkbenchEvalText,
  isLegacyAcademyMainOrWorkbookBookName,
  isWorkbenchDraftBookName,
  resolveQuestionCurriculumMeta,
  resolveQuestionThinkingMeta,
  type QueueFilterMode,
  type UndoHistoryEntry,
  type WorkbenchAxis,
  type WorkbenchCategory,
  type WorkbenchCountsBundle,
  type WorkbenchItem,
  type WorkbenchThinking,
} from "./workbenchTypes";

const WORKBOOKS_CACHE_KEY = "logica_taxonomy_workbooks_v8";

async function buildAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  try {
    const { data } = await supabase.auth.getSession();
    const tok = data?.session?.access_token;
    if (tok) headers["Authorization"] = `Bearer ${tok}`;
  } catch {}
  return headers;
}

function gradeLabelToCode(label: string): string | null {
  const mE = label.match(/^초([1-6])$/);
  if (mE) return `E${mE[1]}`;
  const mM = label.match(/^중([1-3])$/);
  if (mM) return `M${mM[1]}`;
  if (label === "고등") return "H1";
  return null;
}

function TaxonomyWorkbenchInner() {
  const router = useRouter();
  const searchParams = useSearchParams();

  // 권한 및 마스터 분류 상태
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [isBootstrapping, setIsBootstrapping] = useState(true);

  const [categories, setCategories] = useState<WorkbenchCategory[]>([]);
  const [items, setItems] = useState<WorkbenchItem[]>([]);
  const [thinkingList, setThinkingList] = useState<WorkbenchThinking[]>([]);
  const [counts, setCounts] = useState<WorkbenchCountsBundle>({
    byCurrLeaf: {},
    byCurrCat: {},
    byThk: {},
  });

  // 교재 & 좌측 문항 큐 상태
  const [workbooks, setWorkbooks] = useState<string[]>([]);
  const [orderedDraftBooks, setOrderedDraftBooks] = useState<string[]>([]);
  const [draftBookTitleSet, setDraftBookTitleSet] = useState<Set<string>>(
    () => new Set()
  );
  const [excludedBookTitleSet, setExcludedBookTitleSet] = useState<Set<string>>(
    () => new Set()
  );
  const [isWorkbooksLoading, setIsWorkbooksLoading] = useState(false);
  const [selectedBook, setSelectedBook] = useState("");
  const [previousBookBeforeHold, setPreviousBookBeforeHold] = useState("");
  const [heldQuestionIdSet, setHeldQuestionIdSet] = useState<Set<string>>(
    () => new Set()
  );
  const [bookQuestions, setBookQuestions] = useState<Record<string, any>[]>([]);
  const [isFetchingQuestions, setIsFetchingQuestions] = useState(false);
  const [selectedQuestionId, setSelectedQuestionId] = useState("");
  const [queueFilter, setQueueFilter] = useState<QueueFilterMode>("ALL");

  // 중앙 & 우측 워크벤치 상태
  const [activeAxis, setActiveAxis] = useState<WorkbenchAxis>("curriculum");
  const [includeChildrenForCat, setIncludeChildrenForCat] = useState(true);
  const [members, setMembers] = useState<Record<string, any>[]>([]);
  const [isLoadingMembers, setIsLoadingMembers] = useState(false);
  const [evictSelectedIds, setEvictSelectedIds] = useState<Set<string>>(new Set());
  const [autoAdvanceOnMove, setAutoAdvanceOnMove] = useState(false);

  // 변경·Undo·토스트·모달 상태
  const [isMutating, setIsMutating] = useState(false);
  const [undoStack, setUndoStack] = useState<UndoHistoryEntry[]>([]);
  const [toastMsg, setToastMsg] = useState<{
    tone: "ok" | "err";
    text: string;
  } | null>(null);
  const [zoomImageUrl, setZoomImageUrl] = useState<string | null>(null);
  const [renameModal, setRenameModal] = useState<{
    axis: WorkbenchAxis;
    code: string;
    currentTitle: string;
    nextTitle: string;
  } | null>(null);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const membersCacheRef = useRef<Map<string, Record<string, any>[]>>(new Map());
  const bookFetchSeqRef = useRef(0);
  const memberFetchSeqRef = useRef(0);
  const deepLinkAppliedRef = useRef(false);
  const pendingDeepLinkQidRef = useRef("");

  const showToast = useCallback((text: string, tone: "ok" | "err" = "ok") => {
    setToastMsg({ text, tone });
  }, []);

  useEffect(() => {
    if (!toastMsg) return;
    const t = window.setTimeout(() => setToastMsg(null), 3200);
    return () => window.clearTimeout(t);
  }, [toastMsg]);

  // O(1) 마스터 인덱스 맵
  const catByUpper = useMemo(() => {
    const m = new Map<string, WorkbenchCategory>();
    for (const c of categories) m.set(c.category_id.toUpperCase(), c);
    return m;
  }, [categories]);

  const itemByUpper = useMemo(() => {
    const m = new Map<string, WorkbenchItem>();
    for (const it of items) m.set(it.item_id.toUpperCase(), it);
    return m;
  }, [items]);

  const itemsByCatUpper = useMemo(() => {
    const m = new Map<string, WorkbenchItem[]>();
    for (const it of items) {
      const cUp = it.category_id.toUpperCase();
      const arr = m.get(cUp);
      if (arr) arr.push(it);
      else m.set(cUp, [it]);
    }
    for (const arr of m.values()) {
      arr.sort((a, b) => taxSort(a.item_id, b.item_id));
    }
    return m;
  }, [items]);

  const thkByUpper = useMemo(() => {
    const m = new Map<string, WorkbenchThinking>();
    for (const t of thinkingList) m.set(t.category_id.toUpperCase(), t);
    return m;
  }, [thinkingList]);

  // 부트스트랩 로더
  const loadBootstrap = useCallback(
    async (forceRefresh = false) => {
      setIsBootstrapping(true);
      try {
        const headers = await buildAuthHeaders();
        const res = await fetch(
          `/api/taxonomy-workbench?action=bootstrap${forceRefresh ? "&refresh=1" : ""}`,
          { headers }
        );
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          if (res.status === 401 || res.status === 403) {
            alert(json?.error || "접근 권한이 없습니다.");
            setIsAuthorized(false);
            router.replace("/home");
            return;
          }
          throw new Error(json?.error || `HTTP ${res.status}`);
        }

        setIsAuthorized(true);
        setCanEdit(Boolean(json.actor?.isSuperAdmin));
        setCategories(Array.isArray(json.categories) ? json.categories : []);
        setItems(Array.isArray(json.items) ? json.items : []);
        setThinkingList(Array.isArray(json.thinking) ? json.thinking : []);
        const nextDraftList: string[] = Array.isArray(json.draftBookTitles)
          ? json.draftBookTitles
              .map((t: string) => String(t || "").normalize("NFC").trim())
              .filter(
                (t: string) =>
                  t && !isConfidentialExamText(t) && !isExcludedWorkbenchEvalText(t)
              )
          : [];
        const nextDraftSet = new Set<string>(nextDraftList);
        setOrderedDraftBooks(nextDraftList);
        setDraftBookTitleSet(nextDraftSet);

        const nextExcludedSet = new Set<string>(
          Array.isArray(json.excludedBookTitles)
            ? json.excludedBookTitles.map((t: string) =>
                String(t || "").normalize("NFC").trim()
              )
            : []
        );
        setExcludedBookTitleSet(nextExcludedSet);

        if (Array.isArray(json.workbooks) && json.workbooks.length > 0) {
          const srvBooks = json.workbooks
            .map((b: any) => String(b || "").normalize("NFC").trim())
            .filter(
              (b: string) =>
                b &&
                !isConfidentialExamText(b) &&
                !isExcludedWorkbenchEvalText(b) &&
                (nextDraftSet.has(b) ||
                  isWorkbenchDraftBookName(b, nextDraftSet) ||
                  (!nextExcludedSet.has(b) &&
                    !isLegacyAcademyMainOrWorkbookBookName(b, nextDraftSet)))
            );
          setWorkbooks(srvBooks);
        }
        if (Array.isArray(json.heldIds)) {
          setHeldQuestionIdSet(
            new Set(
              json.heldIds
                .map((id: any) => String(id || "").trim())
                .filter(Boolean)
            )
          );
        }
        if (json.counts) setCounts(json.counts);
      } catch (err: any) {
        showToast(err?.message || "분류표 초기화 실패", "err");
      } finally {
        setIsBootstrapping(false);
        setIsWorkbooksLoading(false);
      }
    },
    [router, showToast]
  );

  // 교재 목록 보조 프리필 (부트스트랩 응답 도착 전 즉시 표시 + 개정초안 보존 병합)
  const loadWorkbookList = useCallback(async () => {
    setIsWorkbooksLoading(true);
    try {
      const { data: tbRows } = await supabase
        .from("textbook")
        .select("title, edition_status, created_at")
        .order("created_at", { ascending: false })
        .limit(1800);
      if (tbRows && tbRows.length > 0) {
        const localDraftSet = new Set<string>();
        for (const t of tbRows) {
          const title = String(t?.title || "").normalize("NFC").trim();
          if (!title || isConfidentialExamText(title) || isExcludedWorkbenchEvalText(title)) {
            continue;
          }
          if (
            String(t?.edition_status || "").toUpperCase() === "DRAFT" ||
            isWorkbenchDraftBookName(title)
          ) {
            localDraftSet.add(title);
          }
        }

        const fast = Array.from(
          new Set(
            tbRows
              .map((t: any) => String(t?.title || "").normalize("NFC").trim())
              .filter(
                (t: string) =>
                  t &&
                  !isConfidentialExamText(t) &&
                  !isExcludedWorkbenchEvalText(t) &&
                  (localDraftSet.has(t) ||
                    !isLegacyAcademyMainOrWorkbookBookName(t, localDraftSet))
              )
          )
        );
        if (fast.length > 0) {
          setWorkbooks((prev) => {
            if (prev.length > 0) {
              return Array.from(new Set([...prev, ...fast]));
            }
            return fast;
          });
          if (localDraftSet.size > 0) {
            setDraftBookTitleSet((prev) => new Set([...Array.from(prev), ...Array.from(localDraftSet)]));
          }
        }
      }
    } catch {
      /* ignore */
    }
  }, []);

  useEffect(() => {
    try {
      const role = (localStorage.getItem("logica_instructor_role") || "")
        .trim()
        .toUpperCase();
      const pos = (localStorage.getItem("logica_instructor_position") || "").trim();
      const isStrictSA =
        role !== "TEACHER" &&
        (role === "SUPER_ADMIN" || pos.includes("최고관리자") || pos.includes("대장"));
      if (!isStrictSA) {
        alert("⛔ 분류 정밀 확정 워크벤치는 최고관리자 전용 도구입니다.");
        setIsAuthorized(false);
        router.replace("/home");
        return;
      }
    } catch {}
    void ensureAdminMathJaxLoaded();
    void loadBootstrap(false);
    void loadWorkbookList();
  }, [loadBootstrap, loadWorkbookList, router]);

  // 교재 문항 로더 (서버 service_role API — 전자칠판 가로 재배치용 개정 초안 DRAFT 교재의 LINK_EXISTING 수록 및 ingest 크롭 이미지 통합 지원)
  const fetchBookQuestions = useCallback(
    async (bookName: string, preferredQid?: string) => {
      const cleanBook = String(bookName || "").normalize("NFC").trim();
      if (!cleanBook || isConfidentialExamText(cleanBook)) return;
      if (isExcludedWorkbenchEvalText(cleanBook)) {
        showToast(
          "⛔ 중간평가 및 분기평가는 분류 정밀 워크벤치에서 노출되지 않습니다.",
          "err"
        );
        return;
      }
      const isDraft = isWorkbenchDraftBookName(cleanBook, draftBookTitleSet);
      if (
        !isDraft &&
        (isLegacyAcademyMainOrWorkbookBookName(cleanBook, draftBookTitleSet) ||
          excludedBookTitleSet.has(cleanBook))
      ) {
        showToast(
          "⛔ 기존 학원의 주교재 및 워크북은 분류 정밀 워크벤치에서 노출되지 않습니다.",
          "err"
        );
        return;
      }

      setSelectedBook(cleanBook);
      if (queueFilter === "HELD") {
        setQueueFilter("ALL");
      }
      setEvictSelectedIds(new Set());
      try {
        const prevRecent = JSON.parse(
          localStorage.getItem("logica_taxonomy_recent_books") || "[]"
        );
        const nextRecent = [
          cleanBook,
          ...(Array.isArray(prevRecent)
            ? prevRecent.filter(
                (b: string) =>
                  b !== cleanBook && !isExcludedWorkbenchEvalText(b)
              )
            : []),
        ].slice(0, 6);
        localStorage.setItem(
          "logica_taxonomy_recent_books",
          JSON.stringify(nextRecent)
        );
      } catch {}

      const seq = ++bookFetchSeqRef.current;
      setIsFetchingQuestions(true);

      try {
        const headers = await buildAuthHeaders();
        const res = await fetch(
          `/api/taxonomy-workbench?action=book_questions&book=${encodeURIComponent(
            cleanBook
          )}`,
          { headers }
        );
        const json = await res.json().catch(() => null);
        if (bookFetchSeqRef.current !== seq) return;
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `HTTP ${res.status}`);
        }

        const sorted: Record<string, any>[] = Array.isArray(json.questions)
          ? json.questions
          : [];
        setBookQuestions(sorted);

        const targetQid = preferredQid || pendingDeepLinkQidRef.current;
        pendingDeepLinkQidRef.current = "";
        const hit = targetQid
          ? sorted.find(
              (q) =>
                String(q.question_id || "").trim().toLowerCase() ===
                targetQid.toLowerCase()
            )
          : null;
        const firstQ = hit || sorted[0] || null;
        setSelectedQuestionId(firstQ ? String(firstQ.question_id) : "");

        if (firstQ) {
          window.setTimeout(() => {
            document
              .getElementById(`wb-q-${firstQ.question_id}`)
              ?.scrollIntoView({ behavior: "smooth", block: "center" });
          }, 120);
        }
      } catch (err: any) {
        showToast(err?.message || "교재 문항 로드 실패", "err");
      } finally {
        if (bookFetchSeqRef.current === seq) {
          setIsFetchingQuestions(false);
        }
      }
    },
    [showToast, excludedBookTitleSet, draftBookTitleSet, queueFilter]
  );

  // 전 교재 재분류 후보 보류함 모아보기 로더
  const fetchHeldQuestionsQueue = useCallback(
    async (preferredQid?: string) => {
      if (selectedBook && selectedBook !== HOLD_QUEUE_BOOK_KEY) {
        setPreviousBookBeforeHold(selectedBook);
      }
      setSelectedBook(HOLD_QUEUE_BOOK_KEY);
      setQueueFilter("ALL");
      setEvictSelectedIds(new Set());

      const seq = ++bookFetchSeqRef.current;
      setIsFetchingQuestions(true);

      try {
        const headers = await buildAuthHeaders();
        const res = await fetch(`/api/taxonomy-workbench?action=held_questions`, {
          headers,
        });
        const json = await res.json().catch(() => null);
        if (bookFetchSeqRef.current !== seq) return;
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `HTTP ${res.status}`);
        }

        const heldList: Record<string, any>[] = Array.isArray(json.questions)
          ? json.questions
          : [];
        setBookQuestions(heldList);
        setHeldQuestionIdSet(
          new Set(
            heldList
              .map((q) => String(q?.question_id || "").trim())
              .filter(Boolean)
          )
        );

        const hit = preferredQid
          ? heldList.find(
              (q) =>
                String(q.question_id || "").trim().toLowerCase() ===
                preferredQid.toLowerCase()
            )
          : null;
        const firstQ = hit || heldList[0] || null;
        setSelectedQuestionId(firstQ ? String(firstQ.question_id) : "");

        if (firstQ) {
          window.setTimeout(() => {
            document
              .getElementById(`wb-q-${firstQ.question_id}`)
              ?.scrollIntoView({ behavior: "smooth", block: "center" });
          }, 120);
        }
      } catch (err: any) {
        showToast(err?.message || "재분류 보류함 로드 실패", "err");
      } finally {
        if (bookFetchSeqRef.current === seq) {
          setIsFetchingQuestions(false);
        }
      }
    },
    [selectedBook, showToast]
  );

  const handleExitHoldQueue = useCallback(() => {
    if (previousBookBeforeHold) {
      void fetchBookQuestions(previousBookBeforeHold);
    } else {
      setSelectedBook("");
      setBookQuestions([]);
      setSelectedQuestionId("");
    }
  }, [previousBookBeforeHold, fetchBookQuestions]);

  // URL 쿼리 파라미터(?book=...&qid=...) 딥링크 처리
  useEffect(() => {
    if (deepLinkAppliedRef.current || !isAuthorized) return;
    deepLinkAppliedRef.current = true;
    const qBook = searchParams.get("book")?.trim() || "";
    const qId = searchParams.get("qid")?.trim() || "";
    if (qBook) {
      pendingDeepLinkQidRef.current = qId;
      void fetchBookQuestions(qBook, qId);
    }
  }, [isAuthorized, searchParams, fetchBookQuestions]);

  const activeQuestionIndex = useMemo(
    () =>
      bookQuestions.findIndex(
        (q) => String(q.question_id || "") === selectedQuestionId
      ),
    [bookQuestions, selectedQuestionId]
  );

  const activeQuestion =
    activeQuestionIndex >= 0 ? bookQuestions[activeQuestionIndex] : null;

  const currMeta = useMemo(
    () =>
      resolveQuestionCurriculumMeta(
        activeQuestion,
        catByUpper,
        itemByUpper,
        itemsByCatUpper
      ),
    [activeQuestion, catByUpper, itemByUpper, itemsByCatUpper]
  );

  const thkMeta = useMemo(
    () => resolveQuestionThinkingMeta(activeQuestion, thkByUpper),
    [activeQuestion, thkByUpper]
  );

  const isHoldQueueMode = selectedBook === HOLD_QUEUE_BOOK_KEY;

  const activeBookGradeCode = useMemo(() => {
    if (selectedBook && selectedBook !== HOLD_QUEUE_BOOK_KEY) {
      return gradeLabelToCode(detectBookGradeLabel(selectedBook));
    }
    const qBook = String(
      activeQuestion?.book_name || activeQuestion?.source_book_name || ""
    ).trim();
    if (qBook) {
      const fromBook = gradeLabelToCode(detectBookGradeLabel(qBook));
      if (fromBook) return fromBook;
    }
    const codeMatch = currMeta.effectiveLeafCode.match(/^([EMH][1-6])/i);
    return codeMatch ? codeMatch[1].toUpperCase() : null;
  }, [selectedBook, activeQuestion, currMeta.effectiveLeafCode]);

  // 특정 분류 코드의 소속 문항 조회 (클라이언트 메모리 캐시 포함)
  const fetchCategoryMembers = useCallback(
    async (
      axis: WorkbenchAxis,
      code: string,
      includeChildren = false,
      bypassCache = false
    ): Promise<Record<string, any>[]> => {
      const upper = String(code || "").trim().toUpperCase();
      if (!upper) return [];
      const cacheKey = `${axis}::${upper}::${includeChildren ? "1" : "0"}`;
      if (!bypassCache && membersCacheRef.current.has(cacheKey)) {
        return membersCacheRef.current.get(cacheKey)!;
      }

      const headers = await buildAuthHeaders();
      const qs = new URLSearchParams({
        action: "category_members",
        axis,
        code: upper,
        ...(includeChildren ? { includeChildren: "1" } : {}),
      });
      const res = await fetch(`/api/taxonomy-workbench?${qs.toString()}`, {
        headers,
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "소속 문항 조회 실패");
      }
      const list = Array.isArray(json.members) ? json.members : [];
      if (membersCacheRef.current.size > 120) {
        const oldest = membersCacheRef.current.keys().next().value;
        if (oldest) membersCacheRef.current.delete(oldest);
      }
      membersCacheRef.current.set(cacheKey, list);
      return list;
    },
    []
  );

  // 현재 문항 또는 축이 바뀔 때마다 우측 상단 소속 문항 그리드 갱신
  const loadActiveMembers = useCallback(
    async (bypassCache = false) => {
      const code =
        activeAxis === "curriculum"
          ? currMeta.effectiveLeafCode
          : thkMeta.hasThinking
            ? thkMeta.code
            : "";

      if (!code) {
        setMembers([]);
        setIsLoadingMembers(false);
        return;
      }

      const seq = ++memberFetchSeqRef.current;
      setIsLoadingMembers(true);
      try {
        const includeChild =
          activeAxis === "curriculum" &&
          currMeta.status === "CATEGORY_ONLY" &&
          includeChildrenForCat;
        const list = await fetchCategoryMembers(
          activeAxis,
          code,
          includeChild,
          bypassCache
        );
        if (memberFetchSeqRef.current === seq) {
          setMembers(list);
        }
      } catch (err: any) {
        if (memberFetchSeqRef.current === seq) {
          showToast(err?.message || "소속 문항 조회 실패", "err");
        }
      } finally {
        if (memberFetchSeqRef.current === seq) {
          setIsLoadingMembers(false);
        }
      }
    },
    [
      activeAxis,
      currMeta.effectiveLeafCode,
      currMeta.status,
      thkMeta.hasThinking,
      thkMeta.code,
      includeChildrenForCat,
      fetchCategoryMembers,
      showToast,
    ]
  );

  useEffect(() => {
    setEvictSelectedIds(new Set());
    void loadActiveMembers(false);
  }, [loadActiveMembers]);

  const selectQuestionAndScroll = useCallback((q: Record<string, any> | null) => {
    if (!q) return;
    const qid = String(q.question_id || "");
    setSelectedQuestionId(qid);
    setEvictSelectedIds(new Set());
    window.setTimeout(() => {
      document
        .getElementById(`wb-q-${qid}`)
        ?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }, 30);
  }, []);

  const handlePrevQuestion = useCallback(() => {
    if (activeQuestionIndex > 0) {
      selectQuestionAndScroll(bookQuestions[activeQuestionIndex - 1]);
    }
  }, [activeQuestionIndex, bookQuestions, selectQuestionAndScroll]);

  const handleNextQuestion = useCallback(() => {
    if (
      activeQuestionIndex >= 0 &&
      activeQuestionIndex < bookQuestions.length - 1
    ) {
      selectQuestionAndScroll(bookQuestions[activeQuestionIndex + 1]);
    }
  }, [activeQuestionIndex, bookQuestions, selectQuestionAndScroll]);

  // 문항 로컬 상태 즉시 패치 헬퍼
  const applyLocalQuestionPatch = useCallback(
    (targetIds: Set<string>, resolvedPatch: Record<string, any>) => {
      // 분류 이동으로 확정된 문항은 전역 보류 집합에서도 즉시 제거
      setHeldQuestionIdSet((prev) => {
        let changed = false;
        const next = new Set(prev);
        targetIds.forEach((id) => {
          if (next.has(id)) {
            next.delete(id);
            changed = true;
          }
        });
        return changed ? next : prev;
      });

      setBookQuestions((prev) =>
        prev.map((q) => {
          const qid = String(q.question_id || "").trim();
          if (!targetIds.has(qid)) return q;
          const next = { ...q, ...resolvedPatch };
          const baseTags =
            q.raw_source_tags &&
            typeof q.raw_source_tags === "object" &&
            !Array.isArray(q.raw_source_tags)
              ? { ...q.raw_source_tags }
              : Array.isArray(q.raw_source_tags)
                ? { similar_tags: q.raw_source_tags }
                : {};
          delete baseTags.taxonomy_hold;
          if (resolvedPatch.taxonomy_curated) {
            baseTags.taxonomy_curated = resolvedPatch.taxonomy_curated;
          }
          next.raw_source_tags = baseTags;
          return next;
        })
      );
    },
    []
  );

  // 인접 분류 원클릭 이동 (단건 기준 문항 또는 역방향 솎아내기 다건)
  const handleMoveToCode = useCallback(
    async (axis: WorkbenchAxis, targetCode: string | null) => {
      if (!canEdit || isMutating || !activeQuestion) return;
      const isEvicting = evictSelectedIds.size > 0;
      const targetIds = isEvicting
        ? Array.from(evictSelectedIds)
        : [String(activeQuestion.question_id)];

      setIsMutating(true);
      try {
        const headers = await buildAuthHeaders();
        const res = await fetch("/api/taxonomy-workbench", {
          method: "POST",
          headers,
          body: JSON.stringify({
            action: "move_questions",
            axis,
            questionIds: targetIds,
            targetCode,
            markCurated: !isEvicting,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "분류 이동 실패");
        }

        membersCacheRef.current.clear();
        const idSet = new Set(targetIds);
        applyLocalQuestionPatch(idSet, json.resolvedPatch || {});

        if (Array.isArray(json.undoSnapshots) && json.undoSnapshots.length > 0) {
          setUndoStack((prev) => [
            {
              label: `${targetIds.length}문항 → ${targetCode || "사고력 해제"}`,
              axis,
              snapshots: json.undoSnapshots,
              createdAt: Date.now(),
            },
            ...prev.slice(0, 19),
          ]);
        }

        const syncedSuffix =
          Number(json.syncedDerivedCount) > 0
            ? ` (파생 문항 ${json.syncedDerivedCount}건 자동 동기화)`
            : "";

        if (isEvicting) {
          setEvictSelectedIds(new Set());
          showToast(
            `🧹 선택한 ${targetIds.length}개 문항을 [${targetCode || "해제"}] 분류로 내보냈습니다.${syncedSuffix}`
          );
          await loadActiveMembers(true);
        } else {
          showToast(
            `✅ 분류가 [${
              json.resolvedPatch?.taxonomy_name ||
              json.resolvedPatch?.thk_taxonomy_name ||
              targetCode ||
              "교과 전용"
            }](으)로 변경·확정되었습니다.${syncedSuffix}`
          );
          if (
            autoAdvanceOnMove &&
            activeQuestionIndex >= 0 &&
            activeQuestionIndex < bookQuestions.length - 1
          ) {
            selectQuestionAndScroll(bookQuestions[activeQuestionIndex + 1]);
          }
        }
        // 백그라운드로 마스터 카운트 갱신
        void loadBootstrap(true);
      } catch (err: any) {
        showToast(err?.message || "분류 변경 오류", "err");
      } finally {
        setIsMutating(false);
      }
    },
    [
      canEdit,
      isMutating,
      activeQuestion,
      evictSelectedIds,
      applyLocalQuestionPatch,
      autoAdvanceOnMove,
      activeQuestionIndex,
      bookQuestions,
      selectQuestionAndScroll,
      loadActiveMembers,
      loadBootstrap,
      showToast,
    ]
  );

  // 현재 분류 확정 도장
  const handleMarkCurated = useCallback(
    async (curated: boolean, advanceNext: boolean) => {
      if (!canEdit || isMutating || !activeQuestion) return;
      const qid = String(activeQuestion.question_id);
      setIsMutating(true);
      try {
        const headers = await buildAuthHeaders();
        const res = await fetch("/api/taxonomy-workbench", {
          method: "POST",
          headers,
          body: JSON.stringify({
            action: "mark_curated",
            questionIds: [qid],
            curated,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "확정 상태 저장 실패");
        }

        if (curated) {
          setHeldQuestionIdSet((prev) => {
            if (!prev.has(qid)) return prev;
            const next = new Set(prev);
            next.delete(qid);
            return next;
          });
        }

        setBookQuestions((prev) =>
          prev.map((q) => {
            if (String(q.question_id) !== qid) return q;
            const baseTags =
              q.raw_source_tags &&
              typeof q.raw_source_tags === "object" &&
              !Array.isArray(q.raw_source_tags)
                ? { ...q.raw_source_tags }
                : Array.isArray(q.raw_source_tags)
                  ? { similar_tags: q.raw_source_tags }
                  : {};
            if (curated) {
              baseTags.taxonomy_curated = json.curatedMeta || {
                curated: true,
                at: new Date().toISOString(),
              };
              delete baseTags.taxonomy_hold;
            } else {
              delete baseTags.taxonomy_curated;
            }
            return { ...q, raw_source_tags: baseTags };
          })
        );

        if (advanceNext) {
          if (activeQuestionIndex < bookQuestions.length - 1) {
            selectQuestionAndScroll(bookQuestions[activeQuestionIndex + 1]);
          } else {
            showToast("🎉 이 교재의 마지막 문항까지 분류 확정을 마쳤습니다!");
          }
        } else {
          showToast(curated ? "✓ 분류 확정 표시됨" : "확정 표시가 해제되었습니다.");
        }
      } catch (err: any) {
        showToast(err?.message || "확정 처리 실패", "err");
      } finally {
        setIsMutating(false);
      }
    },
    [
      canEdit,
      isMutating,
      activeQuestion,
      activeQuestionIndex,
      bookQuestions,
      selectQuestionAndScroll,
      showToast,
    ]
  );

  // 실행 취소 (Ctrl+Z)
  const handleUndo = useCallback(async () => {
    if (!canEdit || isMutating || undoStack.length === 0) return;
    const [latest, ...rest] = undoStack;
    setIsMutating(true);
    try {
      const headers = await buildAuthHeaders();
      const res = await fetch("/api/taxonomy-workbench", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "undo_move",
          snapshots: latest.snapshots,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "실행 취소 실패");
      }

      membersCacheRef.current.clear();
      const snapById = new Map(latest.snapshots.map((s) => [s.questionId, s]));
      setBookQuestions((prev) =>
        prev.map((q) => {
          const hit = snapById.get(String(q.question_id));
          if (!hit) return q;
          return {
            ...q,
            taxonomy_id: hit.taxonomy_id,
            item_id: hit.item_id,
            taxonomy_name: hit.taxonomy_name,
            thk_taxonomy_id: hit.thk_taxonomy_id,
            thk_taxonomy_name: hit.thk_taxonomy_name,
            raw_source_tags: hit.raw_source_tags,
          };
        })
      );
      setUndoStack(rest);
      // Undo 복원 시 보류(taxonomy_hold) 상태도 스냅샷 기준으로 복구
      setHeldQuestionIdSet((prev) => {
        const next = new Set(prev);
        for (const s of latest.snapshots) {
          if (extractHoldMeta(s.raw_source_tags).held) {
            next.add(s.questionId);
          } else {
            next.delete(s.questionId);
          }
        }
        return next;
      });
      showToast(`↩ 직전 이동(${latest.label})을 원래 상태로 되돌렸습니다.`);
      void loadActiveMembers(true);
      void loadBootstrap(true);
    } catch (err: any) {
      showToast(err?.message || "실행 취소 오류", "err");
    } finally {
      setIsMutating(false);
    }
  }, [canEdit, isMutating, undoStack, loadActiveMembers, loadBootstrap, showToast]);

  // 재분류 후보 보류(담기) / 보류 해제 (중앙 기준 문항 & 우측 상단 소속 문항 카드 공용)
  const handleToggleHold = useCallback(
    async (
      questionIds: string[],
      nextHeld: boolean,
      options?: {
        advanceNext?: boolean;
        source?: "focus" | "member_grid";
        clearEvict?: boolean;
      }
    ) => {
      if (!canEdit || isMutating) return;
      const cleanIds = Array.from(
        new Set(questionIds.map((id) => String(id || "").trim()).filter(Boolean))
      );
      if (cleanIds.length === 0) return;

      setIsMutating(true);
      try {
        const headers = await buildAuthHeaders();
        const res = await fetch("/api/taxonomy-workbench", {
          method: "POST",
          headers,
          body: JSON.stringify({
            action: "toggle_hold",
            questionIds: cleanIds,
            held: nextHeld,
            axis: activeAxis,
            source: options?.source || "focus",
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "보류 상태 저장 실패");
        }

        const idSet = new Set(cleanIds);
        const holdMeta = json.holdMeta || {
          held: true,
          at: new Date().toISOString(),
          axis: activeAxis,
        };

        setHeldQuestionIdSet((prev) => {
          const next = new Set(prev);
          for (const id of cleanIds) {
            if (nextHeld) next.add(id);
            else next.delete(id);
          }
          return next;
        });

        const patchTagsOnRow = (q: Record<string, any>) => {
          const qid = String(q.question_id || "").trim();
          if (!idSet.has(qid)) return q;
          const baseTags =
            q.raw_source_tags &&
            typeof q.raw_source_tags === "object" &&
            !Array.isArray(q.raw_source_tags)
              ? { ...q.raw_source_tags }
              : Array.isArray(q.raw_source_tags)
                ? { similar_tags: q.raw_source_tags }
                : {};
          if (nextHeld) {
            baseTags.taxonomy_hold = holdMeta;
            delete baseTags.taxonomy_curated;
          } else {
            delete baseTags.taxonomy_hold;
          }
          return { ...q, raw_source_tags: baseTags };
        };

        setBookQuestions((prev) => prev.map(patchTagsOnRow));
        setMembers((prev) => prev.map(patchTagsOnRow));
        membersCacheRef.current.clear();

        if (options?.clearEvict) {
          setEvictSelectedIds(new Set());
        }

        if (options?.advanceNext) {
          if (
            activeQuestionIndex >= 0 &&
            activeQuestionIndex < bookQuestions.length - 1
          ) {
            selectQuestionAndScroll(bookQuestions[activeQuestionIndex + 1]);
          }
        }

        showToast(
          nextHeld
            ? cleanIds.length > 1
              ? `📌 선택한 ${cleanIds.length}개 문항을 재분류 후보(보류함)에 담았습니다.`
              : "📌 재분류 후보(보류함)에 담았습니다."
            : "보류(재분류 후보) 상태가 해제되었습니다."
        );
      } catch (err: any) {
        showToast(err?.message || "보류 처리 실패", "err");
      } finally {
        setIsMutating(false);
      }
    },
    [
      canEdit,
      isMutating,
      activeAxis,
      activeQuestionIndex,
      bookQuestions,
      selectQuestionAndScroll,
      showToast,
    ]
  );

  // 신규 분류 신설
  const handleCreateNode = useCallback(
    async (payload: {
      mode: "curriculum_item" | "curriculum_category_and_item" | "thinking_leaf";
      parentCategoryId?: string;
      templateCategoryId?: string;
      leafTitle?: string;
      categoryTitle?: string;
      firstLeafTitle?: string;
      depth1?: string;
      depth2?: string;
      depth3?: string;
      assignCurrentOrSelected: boolean;
    }): Promise<boolean> => {
      if (!canEdit || isMutating) return false;
      const assignIds =
        payload.assignCurrentOrSelected && activeQuestion
          ? evictSelectedIds.size > 0
            ? Array.from(evictSelectedIds)
            : [String(activeQuestion.question_id)]
          : [];

      setIsMutating(true);
      try {
        const headers = await buildAuthHeaders();
        const res = await fetch("/api/taxonomy-workbench", {
          method: "POST",
          headers,
          body: JSON.stringify({
            action: "create_node",
            ...payload,
            assignQuestionIds: assignIds,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "신규 분류 생성 실패");
        }

        invalidateClientTaxonomyMasterCache();
        membersCacheRef.current.clear();
        await loadBootstrap(true);

        if (json.moveResult?.resolvedPatch && assignIds.length > 0) {
          applyLocalQuestionPatch(new Set(assignIds), json.moveResult.resolvedPatch);
          setEvictSelectedIds(new Set());
          if (
            Array.isArray(json.moveResult.undoSnapshots) &&
            json.moveResult.undoSnapshots.length > 0
          ) {
            setUndoStack((prev) => [
              {
                label: `신설 배정 → ${json.createdCode}`,
                axis: payload.mode === "thinking_leaf" ? "thinking" : "curriculum",
                snapshots: json.moveResult.undoSnapshots,
                createdAt: Date.now(),
              },
              ...prev.slice(0, 19),
            ]);
          }
        }

        showToast(
          `✨ 신규 분류 [${json.createdCode}] 생성 및 통합 분류 캐시 동기화가 완료되었습니다!`
        );
        return true;
      } catch (err: any) {
        showToast(err?.message || "신규 분류 생성 오류", "err");
        return false;
      } finally {
        setIsMutating(false);
      }
    },
    [
      canEdit,
      isMutating,
      activeQuestion,
      evictSelectedIds,
      loadBootstrap,
      applyLocalQuestionPatch,
      showToast,
    ]
  );

  // 분류명 다듬기 실행
  const handleConfirmRename = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!renameModal || !canEdit || isMutating) return;
    const trimmed = renameModal.nextTitle.trim();
    if (!trimmed || trimmed === renameModal.currentTitle) {
      setRenameModal(null);
      return;
    }

    setIsMutating(true);
    try {
      const headers = await buildAuthHeaders();
      const res = await fetch("/api/taxonomy-workbench", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "rename_node",
          axis: renameModal.axis,
          code: renameModal.code,
          newTitle: trimmed,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "분류명 수정 실패");
      }

      invalidateClientTaxonomyMasterCache();
      membersCacheRef.current.clear();
      await loadBootstrap(true);
      setBookQuestions((prev) =>
        prev.map((q) => {
          if (renameModal.axis === "thinking") {
            if (
              String(q.thk_taxonomy_id || "").toUpperCase() ===
              renameModal.code.toUpperCase()
            ) {
              return { ...q, thk_taxonomy_name: trimmed };
            }
            return q;
          }
          if (
            String(q.taxonomy_id || "").toUpperCase() ===
              renameModal.code.toUpperCase() ||
            String(q.item_id || "").toUpperCase() === renameModal.code.toUpperCase()
          ) {
            return { ...q, taxonomy_name: trimmed };
          }
          return q;
        })
      );
      setRenameModal(null);
      showToast(`✏️ [${renameModal.code}] 분류명이 '${trimmed}'(으)로 변경되었습니다.`);
    } catch (err: any) {
      showToast(err?.message || "분류명 수정 실패", "err");
    } finally {
      setIsMutating(false);
    }
  };

  // 빈 분류 삭제 실행
  const handleDeleteEmptyNode = useCallback(
    async (axis: WorkbenchAxis, code: string, title: string) => {
      if (!canEdit || isMutating) return;
      if (
        !window.confirm(
          `소속 문항이 0개인 빈 분류 [${code}] '${title}'을(를) 삭제하시겠습니까?\n(문항이 1개라도 있으면 서버에서 자동 차단됩니다.)`
        )
      ) {
        return;
      }

      setIsMutating(true);
      try {
        const headers = await buildAuthHeaders();
        const res = await fetch("/api/taxonomy-workbench", {
          method: "POST",
          headers,
          body: JSON.stringify({
            action: "delete_empty_node",
            axis,
            code,
          }),
        });
        const json = await res.json().catch(() => null);
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "빈 분류 삭제 실패");
        }
        invalidateClientTaxonomyMasterCache();
        membersCacheRef.current.clear();
        await loadBootstrap(true);
        showToast(`🗑️ 빈 분류 [${code}] 삭제가 완료되었습니다.`);
      } catch (err: any) {
        showToast(err?.message || "삭제 불가", "err");
      } finally {
        setIsMutating(false);
      }
    },
    [canEdit, isMutating, loadBootstrap, showToast]
  );

  // 키보드 고속 단축키 (1, 2, ↑/K, ↓/J, Space, Ctrl+Z, /)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName || "";
      const isTyping =
        tag === "INPUT" ||
        tag === "TEXTAREA" ||
        tag === "SELECT" ||
        Boolean(target?.isContentEditable);

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !isTyping) {
        e.preventDefault();
        void handleUndo();
        return;
      }
      if (e.key === "Escape") {
        if (zoomImageUrl) setZoomImageUrl(null);
        else if (renameModal) setRenameModal(null);
        return;
      }
      if (isTyping || renameModal) return;

      if (e.key === "1") {
        e.preventDefault();
        setActiveAxis("curriculum");
      } else if (e.key === "2") {
        e.preventDefault();
        setActiveAxis("thinking");
      } else if (e.key === "ArrowUp" || e.key.toLowerCase() === "k") {
        e.preventDefault();
        handlePrevQuestion();
      } else if (e.key === "ArrowDown" || e.key.toLowerCase() === "j") {
        e.preventDefault();
        handleNextQuestion();
      } else if (e.key === " ") {
        e.preventDefault();
        void handleMarkCurated(true, true);
      } else if (e.key.toLowerCase() === "h") {
        e.preventDefault();
        if (activeQuestion?.question_id) {
          const qid = String(activeQuestion.question_id).trim();
          const currentlyHeld =
            heldQuestionIdSet.has(qid) ||
            extractHoldMeta(activeQuestion.raw_source_tags).held;
          void handleToggleHold([qid], !currentlyHeld, {
            advanceNext: !currentlyHeld,
            source: "focus",
          });
        }
      } else if (e.key === "/") {
        e.preventDefault();
        searchInputRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    handleUndo,
    handlePrevQuestion,
    handleNextQuestion,
    handleMarkCurated,
    handleToggleHold,
    activeQuestion,
    heldQuestionIdSet,
    zoomImageUrl,
    renameModal,
  ]);

  if (isAuthorized === false) return null;

  return (
    <div className="flex flex-col h-full bg-slate-100 font-pretendard overflow-hidden relative">
      {/* 상단 슬림 워크벤치 헤더 — 우상단 글로벌 플로팅 메뉴와 겹치지 않도록 좌측 정렬 + 우측 안전 여백 확보 */}
      <header className="min-h-13 py-2 pl-4 pr-72 bg-white border-b border-slate-200 flex flex-wrap items-center justify-start gap-2.5 shrink-0">
        <div className="flex items-center gap-2 min-w-0">
          <span className="text-lg">🧭</span>
          <h1 className="text-sm sm:text-base font-black text-slate-900 truncate">
            분류 정밀 확정 워크벤치
          </h1>
          <span className="hidden md:inline-flex items-center px-2 py-0.5 rounded-full bg-rose-50 text-rose-800 border border-rose-200 text-[11px] font-extrabold shrink-0">
            최고관리자 전용 · 기존 주교재/워크북·중간/분기평가 제외 · 개정초안 포함
          </span>
        </div>

        <span className="hidden sm:inline-block h-4 w-px bg-slate-200 shrink-0 mx-0.5" />

        <div className="flex flex-wrap items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() =>
              isHoldQueueMode
                ? handleExitHoldQueue()
                : void fetchHeldQuestionsQueue()
            }
            className={`px-3 py-1.5 rounded-xl border text-xs font-extrabold transition-colors cursor-pointer ${
              isHoldQueueMode
                ? "bg-amber-500 text-white border-amber-600 shadow-xs"
                : heldQuestionIdSet.size > 0
                  ? "bg-amber-50 hover:bg-amber-100 text-amber-900 border-amber-300"
                  : "bg-slate-50 hover:bg-slate-100 text-slate-700 border-slate-200"
            }`}
            title="우측 소속 문항이나 중앙 기준 문항에서 보류한 모든 재분류 후보 문항을 모아서 봅니다"
          >
            📌 재분류 보류함 ({heldQuestionIdSet.size})
          </button>

          <button
            type="button"
            disabled={isBootstrapping}
            onClick={() => {
              invalidateClientTaxonomyMasterCache();
              membersCacheRef.current.clear();
              void loadBootstrap(true);
              void loadActiveMembers(true);
              if (isHoldQueueMode) {
                void fetchHeldQuestionsQueue(selectedQuestionId);
              }
            }}
            className="px-2.5 py-1.5 rounded-xl border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-bold text-slate-700 cursor-pointer disabled:opacity-50"
          >
            🔄 분류 집계 새로고침
          </button>

          <Link
            href={(() => {
              const targetEditorBook =
                selectedBook && selectedBook !== HOLD_QUEUE_BOOK_KEY
                  ? selectedBook
                  : String(
                      activeQuestion?.book_name ||
                        activeQuestion?.source_book_name ||
                        ""
                    ).trim();
              return targetEditorBook
                ? `/taxonomy-editor?book=${encodeURIComponent(targetEditorBook)}${
                    selectedQuestionId
                      ? `&qid=${encodeURIComponent(selectedQuestionId)}`
                      : ""
                  }`
                : "/taxonomy-editor";
            })()}
            className="px-3 py-1.5 rounded-xl bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-xs font-extrabold transition-colors"
          >
            ⚙️ 문제 교정 에디터 ↗
          </Link>

          {isBootstrapping && (
            <span className="inline-flex items-center gap-1.5 text-[11px] font-bold text-indigo-600 ml-1">
              <span className="w-3 h-3 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
              동기화 중...
            </span>
          )}
        </div>

        <div className="hidden 2xl:flex items-center gap-1.5 text-[11px] font-bold text-slate-400 ml-2">
          <kbd className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600">
            1/2
          </kbd>
          <span>교과·사고력</span>
          <span>·</span>
          <kbd className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600">
            ↑/↓
          </kbd>
          <span>이동</span>
          <span>·</span>
          <kbd className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600">
            Space
          </kbd>
          <span>확정</span>
          <span>·</span>
          <kbd className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600">
            H
          </kbd>
          <span>보류</span>
          <span>·</span>
          <kbd className="px-1.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600">
            /
          </kbd>
          <span>검색</span>
        </div>
      </header>

      {/* 토스트 알림 (우하단 채팅 플로팅 버튼과 겹치지 않도록 하단 중앙 배치) */}
      {toastMsg && (
        <div
          className={`fixed bottom-6 left-1/2 -translate-x-1/2 z-[80] px-4 py-2.5 rounded-2xl shadow-xl border text-xs font-extrabold flex items-center gap-2 ${
            toastMsg.tone === "err"
              ? "bg-rose-900 text-white border-rose-700"
              : "bg-slate-900 text-white border-slate-700"
          }`}
        >
          <span>{toastMsg.text}</span>
        </div>
      )}

      {/* 메인 3단 워크벤치 */}
      <div className="flex-1 flex min-h-0 overflow-hidden">
        {/* 좌측: 교재 선택 & 문항 큐 */}
        <BookQuestionQueuePane
          workbooks={workbooks}
          orderedDraftBooks={orderedDraftBooks}
          draftBookTitleSet={draftBookTitleSet}
          excludedBookTitleSet={excludedBookTitleSet}
          isWorkbooksLoading={isWorkbooksLoading}
          selectedBook={selectedBook}
          isHoldQueueMode={isHoldQueueMode}
          previousBook={previousBookBeforeHold}
          heldTotalCount={heldQuestionIdSet.size}
          heldQuestionIdSet={heldQuestionIdSet}
          onOpenHoldQueue={() => void fetchHeldQuestionsQueue()}
          onExitHoldQueue={handleExitHoldQueue}
          onSelectBook={(b) => void fetchBookQuestions(b)}
          questions={bookQuestions}
          isFetchingQuestions={isFetchingQuestions}
          selectedQuestionId={selectedQuestionId}
          onSelectQuestion={selectQuestionAndScroll}
          queueFilter={queueFilter}
          onChangeQueueFilter={setQueueFilter}
          catByUpper={catByUpper}
          itemByUpper={itemByUpper}
          itemsByCatUpper={itemsByCatUpper}
          thkByUpper={thkByUpper}
        />

        {/* 중앙: 기준 문항 뷰어 & 상단 듀얼 분류 스위치 */}
        <ActiveProblemFocusPane
          selectedBook={selectedBook}
          isHoldQueueMode={isHoldQueueMode}
          question={activeQuestion}
          questionIndex={activeQuestionIndex}
          totalQuestions={bookQuestions.length}
          activeAxis={activeAxis}
          onChangeAxis={setActiveAxis}
          currMeta={currMeta}
          thkMeta={thkMeta}
          canEdit={canEdit}
          isMutating={isMutating}
          isHeld={
            Boolean(activeQuestion?.question_id) &&
            (heldQuestionIdSet.has(String(activeQuestion!.question_id).trim()) ||
              extractHoldMeta(activeQuestion!.raw_source_tags).held)
          }
          onToggleHoldCurrent={(nextHeld, advanceNext) => {
            if (!activeQuestion?.question_id) return;
            void handleToggleHold(
              [String(activeQuestion.question_id).trim()],
              nextHeld,
              { advanceNext, source: "focus" }
            );
          }}
          autoAdvanceOnMove={autoAdvanceOnMove}
          onToggleAutoAdvance={setAutoAdvanceOnMove}
          onPrevQuestion={handlePrevQuestion}
          onNextQuestion={handleNextQuestion}
          onConfirmAndNext={() => void handleMarkCurated(true, true)}
          onToggleCuratedOnly={(next) => void handleMarkCurated(next, false)}
          lastUndo={undoStack[0] || null}
          onUndo={() => void handleUndo()}
          onOpenRenameCurrent={(axis) => {
            if (axis === "curriculum" && currMeta.effectiveLeafCode) {
              setRenameModal({
                axis: "curriculum",
                code: currMeta.effectiveLeafCode,
                currentTitle: currMeta.leafTitle,
                nextTitle: currMeta.leafTitle,
              });
            } else if (axis === "thinking" && thkMeta.hasThinking && thkMeta.node) {
              setRenameModal({
                axis: "thinking",
                code: thkMeta.node.category_id,
                currentTitle: thkMeta.node.depth3,
                nextTitle: thkMeta.node.depth3,
              });
            }
          }}
          onZoomImage={setZoomImageUrl}
        />

        {/* 우측: 선택된 탭 전용 [상단 소속 문항 그리드 + 하단 인접 분류 이동/신설] */}
        <main className="flex-1 min-w-0 flex flex-col h-full overflow-hidden">
          <CategoryMembersGrid
            activeAxis={activeAxis}
            currMeta={currMeta}
            thkMeta={thkMeta}
            activeQuestion={activeQuestion}
            activeBookGradeCode={activeBookGradeCode}
            members={members}
            isLoadingMembers={isLoadingMembers}
            includeChildrenForCat={includeChildrenForCat}
            onToggleIncludeChildrenForCat={setIncludeChildrenForCat}
            evictSelectedIds={evictSelectedIds}
            onToggleEvictSelect={(qid) =>
              setEvictSelectedIds((prev) => {
                const next = new Set(prev);
                if (next.has(qid)) next.delete(qid);
                else next.add(qid);
                return next;
              })
            }
            onClearEvictSelection={() => setEvictSelectedIds(new Set())}
            heldQuestionIdSet={heldQuestionIdSet}
            isMutating={isMutating}
            onToggleHoldMembers={(qids, nextHeld, clearEvict) =>
              void handleToggleHold(qids, nextHeld, {
                source: "member_grid",
                clearEvict,
              })
            }
            canEdit={canEdit}
            onZoomImage={setZoomImageUrl}
            onRefreshMembers={() => {
              membersCacheRef.current.clear();
              void loadActiveMembers(true);
            }}
          />

          <AdjacentCategoryMover
            activeAxis={activeAxis}
            activeQuestion={activeQuestion}
            bookQuestions={bookQuestions}
            activeQuestionIndex={activeQuestionIndex}
            currMeta={currMeta}
            thkMeta={thkMeta}
            categories={categories}
            catByUpper={catByUpper}
            items={items}
            itemByUpper={itemByUpper}
            itemsByCatUpper={itemsByCatUpper}
            thinkingList={thinkingList}
            thkByUpper={thkByUpper}
            counts={counts}
            evictSelectedIds={evictSelectedIds}
            canEdit={canEdit}
            isMutating={isMutating}
            searchInputRef={searchInputRef}
            onMoveToCode={(axis, code) => void handleMoveToCode(axis, code)}
            onFetchPreviewMembers={(axis, code) =>
              fetchCategoryMembers(axis, code, false, false)
            }
            onCreateNode={handleCreateNode}
            onOpenRenameNode={(axis, code, currentTitle) =>
              setRenameModal({
                axis,
                code,
                currentTitle,
                nextTitle: currentTitle,
              })
            }
            onDeleteEmptyNode={(axis, code, title) =>
              void handleDeleteEmptyNode(axis, code, title)
            }
            onZoomImage={setZoomImageUrl}
          />
        </main>
      </div>

      {/* 분류명 다듬기 모달 */}
      {renameModal && (
        <div className="fixed inset-0 z-50 bg-slate-900/55 backdrop-blur-xs flex items-center justify-center p-4">
          <form
            onSubmit={handleConfirmRename}
            className="bg-white w-full max-w-md rounded-2xl border border-slate-200 shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-3.5 bg-slate-900 text-white flex items-center justify-between">
              <h3 className="text-sm font-black">
                ✏️ 분류 이름 다듬기 ({renameModal.code})
              </h3>
              <button
                type="button"
                onClick={() => setRenameModal(null)}
                className="text-slate-300 hover:text-white text-sm font-bold cursor-pointer"
              >
                ✕
              </button>
            </div>
            <div className="p-5 space-y-3 text-xs">
              <p className="text-slate-500 font-medium leading-relaxed">
                분류 코드(<strong className="font-mono">{renameModal.code}</strong>)는 그대로
                유지되어 데이터 참조가 깨지지 않으며, 소속된 문항들의 분류명 표기와 Storage
                분류표가 함께 업데이트됩니다.
              </p>
              <input
                type="text"
                required
                autoFocus
                value={renameModal.nextTitle}
                onChange={(e) =>
                  setRenameModal({ ...renameModal, nextTitle: e.target.value })
                }
                className="w-full px-3 py-2 rounded-xl border border-slate-300 font-bold outline-none focus:border-indigo-500"
              />
            </div>
            <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenameModal(null)}
                className="px-4 py-1.5 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-700 cursor-pointer"
              >
                취소
              </button>
              <button
                type="submit"
                disabled={isMutating}
                className="px-5 py-1.5 rounded-xl bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-black cursor-pointer disabled:opacity-50"
              >
                저장
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 이미지 확대 라이트박스 */}
      {zoomImageUrl && (
        <div
          onClick={() => setZoomImageUrl(null)}
          className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-xs flex flex-col items-center justify-center p-6 cursor-zoom-out"
        >
          <img
            src={zoomImageUrl}
            alt="확대 이미지"
            className="max-w-[90vw] max-h-[84vh] object-contain bg-white rounded-2xl p-4 shadow-2xl"
          />
          <span className="mt-3 text-xs font-bold text-slate-300">
            클릭하거나 ESC를 누르면 닫힙니다
          </span>
        </div>
      )}
    </div>
  );
}

export default function TaxonomyWorkbenchPage() {
  return (
    <Suspense
      fallback={
        <div className="h-full flex flex-col items-center justify-center bg-slate-50 gap-3">
          <div className="w-10 h-10 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin" />
          <p className="text-sm font-extrabold text-slate-700">
            분류 정밀 확정 워크벤치를 불러오는 중입니다...
          </p>
        </div>
      }
    >
      <TaxonomyWorkbenchInner />
    </Suspense>
  );
}
