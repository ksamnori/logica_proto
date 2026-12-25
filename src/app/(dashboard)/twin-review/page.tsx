// src/app/(dashboard)/twin-review/page.tsx
"use client";

import { isAcademyBankBookName } from "@/lib/academyBank";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { isConfidentialExamText } from "@/lib/confidentialExamGuard";
import { isDraftEditionBookName } from "@/lib/questionLatestVersionFilter";
import type { WorkbookDuplicateSummary } from "@/lib/questionDuplicateAnalyzer";
import {
  formatQNum,
  getCleanUrl,
  taxSort,
} from "@/app/(dashboard)/taxonomy-editor/taxonomyUtils";
import { formatText } from "@/app/exam/step2/examUtils";
import {
  ensureAdminMathJaxLoaded,
  typesetAdminMathInElement,
} from "@/lib/mathJaxFontConfig";

interface TwinStageRecord {
  verified: boolean;
  verifier: string;
  verified_at: string | null;
  is_system?: boolean;
}

interface TwinVerificationState {
  current_stage: 0 | 1 | 2 | 3;
  stage1: TwinStageRecord | null;
  stage2: TwinStageRecord | null;
  stage3: TwinStageRecord | null;
}

type TwinKindLabel = "쌍둥이" | "유사" | "파생";
type TwinOriginMethod = "AI" | "MANUAL_CROP";
type OriginMethodFilter = "ALL" | "AI" | "MANUAL_CROP";

type ReviewRowFilter =
  | "ALL"
  | "HAS_TWINS"
  | "NO_TWINS"
  | "NEEDS_REVIEW"
  | "UNVERIFIED"
  | "SYSTEM_ONLY"
  | "STAGE2_DONE"
  | "STAGE3_DONE";

interface SimpleEditFormState {
  questionId: string;
  isSource: boolean;
  question: string;
  question_2: string;
  answer: string;
  image_url: string;
  image_2_url: string;
  image_box: string;
  image_2_box: string;
  showQuestion2: boolean;
}

interface ManualCreateFormState {
  sourceQuestionId: string;
  twinKind: "쌍둥이" | "유사";
  question: string;
  question_2: string;
  answer: string;
  image_url: string;
  image_2_url: string;
  image_box: string;
  image_2_box: string;
  showQuestion2: boolean;
}

const WORKBOOKS_CACHE_KEY = "logica_taxonomy_workbooks_v8";
const WORKBOOKS_TTL_MS = 1000 * 60 * 60 * 6;

const parseBoxObj = (raw: any): Record<string, any> => {
  if (!raw || raw === "null" || raw === "undefined") return {};
  let parsed = raw;
  for (let i = 0; i < 4; i++) {
    if (typeof parsed === "string") {
      try {
        parsed = JSON.parse(parsed);
      } catch {
        break;
      }
    } else {
      break;
    }
  }
  if (Array.isArray(parsed)) return { bbox: parsed };
  if (parsed && typeof parsed === "object") return { ...parsed };
  return {};
};

const getBoxWidth = (box: any): string => {
  const parsed = parseBoxObj(box);
  if (parsed && parsed.width !== undefined && parsed.width !== null && !isNaN(Number(parsed.width))) {
    return `${Math.max(20, Math.min(100, Math.round(Number(parsed.width))))}%`;
  }
  return "auto";
};

const normalizeBoxForDb = (raw: any): Record<string, any> | null => {
  const parsed = parseBoxObj(raw);
  return Object.keys(parsed).length > 0 ? parsed : null;
};

const formatShortDateTime = (iso: string | null | undefined): string => {
  if (!iso) return "";
  try {
    const d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    const hh = String(d.getHours()).padStart(2, "0");
    const mi = String(d.getMinutes()).padStart(2, "0");
    return `${mm}/${dd} ${hh}:${mi}`;
  } catch {
    return "";
  }
};

const renderFormattedQuestionHtml = (rawText: unknown): string => {
  const str = String(rawText ?? "");
  if (!str.trim()) return "";
  return formatText(str);
};

async function buildAuthJsonHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  try {
    const { data } = await supabase.auth.getSession();
    const tok = data?.session?.access_token;
    if (tok) headers["Authorization"] = `Bearer ${tok}`;
  } catch {}
  return headers;
}

export default function TwinReviewPage() {
  const router = useRouter();

  // 권한 및 사용자 정보
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  const [actorName, setActorName] = useState<string>("");
  const [canEdit, setCanEdit] = useState<boolean>(false);
  const [canVerify, setCanVerify] = useState<boolean>(false);

  // 교재 선택 드롭다운 상태 (/taxonomy-editor 캐시 공유)
  const [workbooks, setWorkbooks] = useState<string[]>([]);
  const [questionDbBookSet, setQuestionDbBookSet] = useState<Set<string>>(new Set());
  const [workbookMetaMap, setWorkbookMetaMap] = useState<Record<string, WorkbookDuplicateSummary>>({});
  const [isWorkbooksLoading, setIsWorkbooksLoading] = useState<boolean>(false);

  const [selectedBook, setSelectedBook] = useState<string>("");
  const [bookFilter, setBookFilter] = useState<string>("");
  const [gradeFilter, setGradeFilter] = useState<string>("ALL");
  const [typeFilter, setTypeFilter] = useState<string>("ALL");
  const [isBookPickerOpen, setIsBookPickerOpen] = useState<boolean>(false);
  const [pickerLimit, setPickerLimit] = useState<number>(500);
  const [autoFetchOnSelect, setAutoFetchOnSelect] = useState<boolean>(true);
  const [recentBooks, setRecentBooks] = useState<string[]>([]);
  const pickerRef = useRef<HTMLDivElement>(null);

  // 좌측 원본 문항 & 우측 출처 매칭 쌍둥이/유사 문항 데이터
  const [isFetchingBook, setIsFetchingBook] = useState<boolean>(false);
  const [sourceQuestions, setSourceQuestions] = useState<any[]>([]);
  const [twinsBySourceId, setTwinsBySourceId] = useState<Record<string, any[]>>({});
  const [unmatchedTwins, setUnmatchedTwins] = useState<any[]>([]);
  const [hasLoadedBookOnce, setHasLoadedBookOnce] = useState<boolean>(false);

  // 검수/뷰어 필터 및 표시 설정
  const [rowFilter, setRowFilter] = useState<ReviewRowFilter>("ALL");
  const [originFilter, setOriginFilter] = useState<OriginMethodFilter>("ALL");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [showAnswers, setShowAnswers] = useState<boolean>(true);
  const [twoColTwins, setTwoColTwins] = useState<boolean>(false);
  const [showUnmatchedSection, setShowUnmatchedSection] = useState<boolean>(false);
  const [visibleRowLimit, setVisibleRowLimit] = useState<number>(50);
  const [mathRefreshTick, setMathRefreshTick] = useState<number>(0);
  const [isRefreshingMath, setIsRefreshingMath] = useState<boolean>(false);

  // 검수 처리 중 로딩 ID
  const [verifyingQid, setVerifyingQid] = useState<string | null>(null);

  // 인라인 간편 편집 상태
  const [editForm, setEditForm] = useState<SimpleEditFormState | null>(null);
  const [isSavingEdit, setIsSavingEdit] = useState<boolean>(false);

  // 직접 잘라 넣기(수동 새 쌍둥이/유사 추가) 폼 상태
  const [manualCreateForm, setManualCreateForm] = useState<ManualCreateFormState | null>(null);
  const [isCreatingManual, setIsCreatingManual] = useState<boolean>(false);

  // 이미지 크롭퍼 모달 상태 ('edit' vs 'create' 공용)
  const [cropOwner, setCropOwner] = useState<"edit" | "create">("edit");
  const [cropImageSrc, setCropImageSrc] = useState<string | null>(null);
  const [cropTargetField, setCropTargetField] = useState<"image_url" | "image_2_url" | null>(null);
  const [hasCropArea, setHasCropArea] = useState<boolean>(false);
  const [isUploadingImage, setIsUploadingImage] = useState<boolean>(false);
  const imgRef = useRef<HTMLImageElement>(null);
  const selectionBoxRef = useRef<HTMLDivElement>(null);
  const isCroppingRef = useRef<boolean>(false);
  const cropStartRef = useRef<{ x: number; y: number } | null>(null);
  const cropRectRef = useRef<{ x: number; y: number; w: number; h: number } | null>(null);

  const reviewContainerRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const fetchSeqRef = useRef<number>(0);

  // 1) 권한 확인
  useEffect(() => {
    let active = true;
    const verifyAccess = async () => {
      try {
        const {
          data: { session },
        } = await supabase.auth.getSession();
        const user = session?.user;
        if (!user) {
          alert("로그인이 필요합니다.");
          router.replace("/");
          return;
        }

        const { data: inst } = await supabase
          .from("instructor")
          .select("name, role, position, tenant_id")
          .eq("instructor_id", user.id)
          .maybeSingle();

        if (!inst) {
          alert("교직원 계정 정보를 찾을 수 없습니다.");
          router.replace("/home");
          return;
        }

        const roleUpper = String(inst.role || "").trim().toUpperCase();
        const pos = String(inst.position || "").trim();
        const isStrictSuperAdmin =
          roleUpper !== "TEACHER" &&
          (roleUpper === "SUPER_ADMIN" || pos.includes("최고관리자") || pos.includes("대장"));
        const isGuest = roleUpper === "GUEST";

        let menus: string[] = [];
        if (isStrictSuperAdmin) {
          menus = ["ALL"];
        } else if (inst.tenant_id) {
          const { data: permData } = await supabase
            .from("role_permission")
            .select("allowed_menus")
            .eq("tenant_id", inst.tenant_id)
            .eq("role", roleUpper)
            .maybeSingle();
          if (permData && Array.isArray(permData.allowed_menus)) {
            menus = permData.allowed_menus;
          }
        }

        const hasAll = menus.includes("ALL");
        const allowed =
          isStrictSuperAdmin ||
          isGuest ||
          hasAll ||
          menus.includes("/twin-review") ||
          menus.includes("/taxonomy-editor");

        if (!allowed) {
          alert("⛔ 접근 권한이 없습니다! (권한 관리에서 쌍둥이/유사 문제 검수 권한을 허용해 주세요)");
          router.replace("/home");
          return;
        }

        if (!active) return;
        setActorName(String(inst.name || localStorage.getItem("logica_instructor_name") || "검수자"));
        setCanVerify(!isGuest && allowed);
        setCanEdit(
          !isGuest &&
            (isStrictSuperAdmin ||
              hasAll ||
              menus.includes("action_edit_question") ||
              menus.includes("/twin-review"))
        );
        setIsAuthorized(true);
      } catch {
        if (active) setIsAuthorized(false);
      }
    };
    void verifyAccess();
    return () => {
      active = false;
    };
  }, [router]);

  // 2) 최근 교재 복원 & 외부 클릭 닫기
  useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("logica_taxonomy_recent_books") || "[]");
      if (Array.isArray(saved)) {
        setRecentBooks(
          saved
            .filter(
              (b: any) =>
                typeof b === "string" && !isConfidentialExamText(b) && !isDraftEditionBookName(b)
            )
            .slice(0, 6)
        );
      }
    } catch {}
  }, []);

  useEffect(() => {
    const onDocMouseDown = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setIsBookPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocMouseDown);
    return () => document.removeEventListener("mousedown", onDocMouseDown);
  }, []);

  const recordRecentBook = useCallback((bookName: string) => {
    if (!bookName || isConfidentialExamText(bookName) || isDraftEditionBookName(bookName)) return;
    setRecentBooks((prev) => {
      const next = [bookName, ...prev.filter((b) => b !== bookName)].slice(0, 6);
      try {
        localStorage.setItem("logica_taxonomy_recent_books", JSON.stringify(next));
      } catch {}
      return next;
    });
  }, []);

  // 3) 교재 목록 고속 로드
  const loadWorkbooks = useCallback(async (forceRefresh: boolean = false) => {
    const isExcludedName = (name: string) =>
      !name || isConfidentialExamText(name) || isDraftEditionBookName(name);

    if (!forceRefresh) {
      try {
        const raw = localStorage.getItem(WORKBOOKS_CACHE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && Array.isArray(parsed.list) && parsed.list.length > 0) {
            const cleanList = parsed.list
              .map((b: any) => String(b || "").normalize("NFC").trim())
              .filter((b: string) => !isExcludedName(b));
            const cleanQdb = (Array.isArray(parsed.questionDbBooks) ? parsed.questionDbBooks : cleanList)
              .map((b: any) => String(b || "").normalize("NFC").trim())
              .filter((b: string) => !isExcludedName(b));
            setWorkbooks(cleanList);
            setQuestionDbBookSet(new Set(cleanQdb));
            setWorkbookMetaMap(parsed.metaByBook || {});
            if (Date.now() - Number(parsed.updatedAt || 0) < WORKBOOKS_TTL_MS) {
              return;
            }
          }
        }
      } catch {}
    }

    setIsWorkbooksLoading(true);
    try {
      const res = await fetch("/api/gemini-twin", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "list_workbooks", forceRefresh, deep: false }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.success && Array.isArray(json.workbooks)) {
          const srvList = Array.from(new Set(json.workbooks))
            .map((b: any) => String(b || "").normalize("NFC").trim())
            .filter((b: string) => !isExcludedName(b))
            .sort(taxSort);
          const srvQdb = Array.from(
            new Set(Array.isArray(json.questionDbBooks) ? json.questionDbBooks : srvList)
          )
            .map((b: any) => String(b || "").normalize("NFC").trim())
            .filter((b: string) => !isExcludedName(b))
            .sort(taxSort);
          const srvMeta: Record<string, WorkbookDuplicateSummary> = {};
          if (json.metaByBook && typeof json.metaByBook === "object") {
            for (const k of Object.keys(json.metaByBook)) {
              if (!isExcludedName(k)) srvMeta[k] = json.metaByBook[k];
            }
          }
          setWorkbooks(srvList);
          setQuestionDbBookSet(new Set(srvQdb));
          setWorkbookMetaMap(srvMeta);
          try {
            localStorage.setItem(
              WORKBOOKS_CACHE_KEY,
              JSON.stringify({
                list: srvList,
                questionDbBooks: srvQdb,
                metaByBook: srvMeta,
                deepScanned: Boolean(json.deepScanned),
                updatedAt: Date.now(),
              })
            );
          } catch {}
        }
      }
    } catch (e) {
      console.warn("교재 목록 로드 실패:", e);
    } finally {
      setIsWorkbooksLoading(false);
    }
  }, []);

  useEffect(() => {
    if (isAuthorized) {
      void loadWorkbooks(false);
    }
  }, [isAuthorized, loadWorkbooks]);

  // 4) 선택 교재의 원본 + 출처 매칭 쌍둥이·유사 문항 조회
  const fetchBookWithTwins = useCallback(
    async (bookOverride?: string) => {
      const target = typeof bookOverride === "string" ? bookOverride : selectedBook;
      if (!target) return;
      if (typeof bookOverride === "string" && bookOverride !== selectedBook) {
        setSelectedBook(bookOverride);
      }

      const seq = ++fetchSeqRef.current;
      setIsFetchingBook(true);
      setEditForm(null);
      setManualCreateForm(null);
      setVisibleRowLimit(50);

      try {
        const headers = await buildAuthJsonHeaders();
        const res = await fetch("/api/twin-review", {
          method: "POST",
          headers,
          body: JSON.stringify({ action: "fetch_book_twins", targetBook: target }),
        });
        const json = await res.json().catch(() => null);
        if (fetchSeqRef.current !== seq) return;

        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `조회 실패 (HTTP ${res.status})`);
        }

        if (json.actorName) setActorName(String(json.actorName));
        if (typeof json.canEdit === "boolean") setCanEdit(json.canEdit);
        if (typeof json.canVerify === "boolean") setCanVerify(json.canVerify);

        setSourceQuestions(Array.isArray(json.sourceQuestions) ? json.sourceQuestions : []);
        setTwinsBySourceId(
          json.twinsBySourceId && typeof json.twinsBySourceId === "object"
            ? json.twinsBySourceId
            : {}
        );
        setUnmatchedTwins(Array.isArray(json.unmatchedTwins) ? json.unmatchedTwins : []);
        setHasLoadedBookOnce(true);
      } catch (err: any) {
        if (fetchSeqRef.current === seq) {
          alert("쌍둥이·유사 문항 조회 실패: " + (err?.message || err));
        }
      } finally {
        if (fetchSeqRef.current === seq) {
          setIsFetchingBook(false);
        }
      }
    },
    [selectedBook]
  );

  const handleSelectBookFast = (bookName: string, shouldFetch: boolean = autoFetchOnSelect) => {
    setSelectedBook(bookName);
    setIsBookPickerOpen(false);
    if (bookName) {
      recordRecentBook(bookName);
      if (shouldFetch) {
        void fetchBookWithTwins(bookName);
      }
    }
  };

  const isTwinBundle = (name: string) => /쌍둥이|TWIN/i.test(name);
  const isSimilarBundle = (name: string) => /유사|SIMILAR/i.test(name);
  const isTestOrEvalBundle = (name: string) =>
    Boolean(name && !isConfidentialExamText(name) && /(?:평가|테스트)/i.test(name));
  const isWeeklyTestBundle = (name: string) =>
    Boolean(name && !isConfidentialExamText(name) && /주간\s*(?:테스트|평가)/i.test(name));
  const isRegularEvalBundle = (name: string) =>
    Boolean(name && !isConfidentialExamText(name) && /(?:분기|중간)\s*(?:평가|테스트)/i.test(name));

  const detectBookGrade = (name: string): string => {
    const s = String(name || "");
    if (/(?:고등|고[123]|수학\s*\(?(?:상|하)\)?|공통수학|수1|수2|미적분|확률과\s*통계|기하|대수|H[123])/i.test(s)) return "고등";
    if (/(?:중등?\s*1|중1|(?:^|[^0-9])7\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|M1)/i.test(s)) return "중1";
    if (/(?:중등?\s*2|중2|(?:^|[^0-9])8\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|M2)/i.test(s)) return "중2";
    if (/(?:중등?\s*3|중3|(?:^|[^0-9])9\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|M3)/i.test(s)) return "중3";
    if (/(?:초등?\s*1|초1|(?:^|[^0-9])1\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*1[1-9](?:[^0-9]|$)|1\s*학년|E1)/i.test(s) && !s.includes("중")) return "초1";
    if (/(?:초등?\s*2|초2|(?:^|[^0-9])2\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*2[1-9](?:[^0-9]|$)|2\s*학년|E2)/i.test(s) && !s.includes("중")) return "초2";
    if (/(?:초등?\s*3|초3|(?:^|[^0-9])3\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*3[1-9](?:[^0-9]|$)|3\s*학년|E3)/i.test(s) && !s.includes("중")) return "초3";
    if (/(?:초등?\s*4|초4|(?:^|[^0-9])4\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*4[1-9](?:[^0-9]|$)|4\s*학년|E4)/i.test(s)) return "초4";
    if (/(?:초등?\s*5|초5|(?:^|[^0-9])5\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*5[1-9](?:[^0-9]|$)|5\s*학년|E5)/i.test(s)) return "초5";
    if (/(?:초등?\s*6|초6|(?:^|[^0-9])6\s*[-_.]\s*[1-9]\d*(?:[^0-9]|$)|(?:^|[^0-9A-Za-z])[ULul]\s*6[1-9](?:[^0-9]|$)|6\s*학년|E6)/i.test(s)) return "초6";
    return "기타";
  };

  const filteredWorkbooks = useMemo(() => {
    const lowerKw = bookFilter.trim().toLowerCase().replace(/\s+/g, "");
    return workbooks.filter((b) => {
      if (!b || isConfidentialExamText(b)) return false;
      const inQdb = questionDbBookSet.size === 0 || questionDbBookSet.has(b);
      // 출처 교재 선택기에서는 기본적으로 '... 쌍둥이' / '... 유사' / '문제은행 (파생)' 보조 묶음을 숨기고 원본 교재를 먼저 고르기 쉽게 함
      if (b === "문제은행 (파생)" || isAcademyBankBookName(b)) return false;
      if (typeFilter !== "TWIN" && typeFilter !== "SIMILAR" && (isTwinBundle(b) || isSimilarBundle(b))) {
        if (!lowerKw) return false;
      }

      if (gradeFilter === "TEST") {
        if (!inQdb || !isTestOrEvalBundle(b)) return false;
      } else if (gradeFilter !== "ALL") {
        const allowTestInGrade = typeFilter === "WEEKLY_TEST" || typeFilter === "REGULAR_EVAL";
        if (!allowTestInGrade && isTestOrEvalBundle(b)) return false;
        if (detectBookGrade(b) !== gradeFilter) return false;
      }

      if (typeFilter === "MAIN" && (isTestOrEvalBundle(b) || isTwinBundle(b) || isSimilarBundle(b))) {
        return false;
      }
      if (typeFilter === "WEEKLY_TEST" && (!isWeeklyTestBundle(b) || !inQdb)) return false;
      if (typeFilter === "REGULAR_EVAL" && (!isRegularEvalBundle(b) || !inQdb)) return false;

      if (lowerKw && !b.toLowerCase().replace(/\s+/g, "").includes(lowerKw)) return false;
      return true;
    });
  }, [workbooks, bookFilter, gradeFilter, typeFilter, questionDbBookSet]);

  // 제작 방식 필터(전체 / AI 생성 / 직접 잘라 넣음) 적용 헬퍼
  const filterTwinsByOrigin = useCallback(
    (list: any[]): any[] => {
      if (originFilter === "ALL") return list;
      return list.filter((t) => (t?._origin_method || "AI") === originFilter);
    },
    [originFilter]
  );

  // 5) 통계 집계 및 행 필터링
  const stats = useMemo(() => {
    let totalTwins = 0;
    let aiCount = 0;
    let manualCropCount = 0;
    let twinKindCount = 0;
    let similarKindCount = 0;
    let derivedKindCount = 0;
    let stage0 = 0;
    let stage1System = 0;
    let stage1Human = 0;
    let stage2 = 0;
    let stage3 = 0;
    let sourcesWithTwins = 0;

    const countItem = (t: any) => {
      totalTwins++;
      const om: TwinOriginMethod = t?._origin_method === "MANUAL_CROP" ? "MANUAL_CROP" : "AI";
      if (om === "MANUAL_CROP") manualCropCount++;
      else aiCount++;

      const kind = (t?._twin_kind as TwinKindLabel) || "파생";
      if (kind === "쌍둥이") twinKindCount++;
      else if (kind === "유사") similarKindCount++;
      else derivedKindCount++;

      const ver: TwinVerificationState = t?._verification || {
        current_stage: 0,
        stage1: null,
        stage2: null,
        stage3: null,
      };
      if (ver.current_stage === 0) stage0++;
      else if (ver.current_stage === 1) {
        if (ver.stage1?.is_system || ver.stage1?.verifier === "시스템") stage1System++;
        else stage1Human++;
      } else if (ver.current_stage === 2) stage2++;
      else if (ver.current_stage === 3) stage3++;
    };

    for (const sq of sourceQuestions) {
      const list = filterTwinsByOrigin(twinsBySourceId[String(sq.question_id)] || []);
      if (list.length > 0) sourcesWithTwins++;
      for (const t of list) countItem(t);
    }
    for (const ut of filterTwinsByOrigin(unmatchedTwins)) countItem(ut);

    // 전체(제작방식 필터 무관) AI vs 직접크롭 원본 총계
    let allAiTotal = 0;
    let allManualTotal = 0;
    const countOriginRaw = (t: any) => {
      if (t?._origin_method === "MANUAL_CROP") allManualTotal++;
      else allAiTotal++;
    };
    for (const sq of sourceQuestions) {
      for (const t of twinsBySourceId[String(sq.question_id)] || []) countOriginRaw(t);
    }
    for (const ut of unmatchedTwins) countOriginRaw(ut);

    return {
      sourceTotal: sourceQuestions.length,
      sourcesWithTwins,
      sourcesWithoutTwins: Math.max(0, sourceQuestions.length - sourcesWithTwins),
      totalTwins,
      aiCount,
      manualCropCount,
      allAiTotal,
      allManualTotal,
      allTotal: allAiTotal + allManualTotal,
      twinKindCount,
      similarKindCount,
      derivedKindCount,
      stage0,
      stage1System,
      stage1Human,
      stage2,
      stage3,
    };
  }, [sourceQuestions, twinsBySourceId, unmatchedTwins, filterTwinsByOrigin]);

  const filteredRows = useMemo(() => {
    const kw = searchQuery.trim().toLowerCase();

    const matchesSearchItem = (item: any): boolean => {
      if (!kw) return true;
      const q1 = String(item?.question || "").toLowerCase();
      const q2 = String(item?.question_2 || "").toLowerCase();
      const ans = String(item?.answer || "").toLowerCase();
      const num = String(formatQNum(item?.question_number, item?.sub_num) || "").toLowerCase();
      const page = String(item?.final_printed_page || item?.detected_page_num || "").toLowerCase();
      const book = String(item?.book_name || item?.source_book_name || "").toLowerCase();
      const ver: TwinVerificationState | undefined = item?._verification;
      const verifiers = [
        ver?.stage1?.verifier || "",
        ver?.stage2?.verifier || "",
        ver?.stage3?.verifier || "",
      ]
        .join(" ")
        .toLowerCase();
      return (
        q1.includes(kw) ||
        q2.includes(kw) ||
        ans.includes(kw) ||
        num.includes(kw) ||
        page.includes(kw) ||
        book.includes(kw) ||
        verifiers.includes(kw)
      );
    };

    return sourceQuestions.filter((sq) => {
      const list = filterTwinsByOrigin(twinsBySourceId[String(sq.question_id)] || []);

      if (originFilter !== "ALL" && rowFilter === "ALL" && list.length === 0) {
        return false;
      }
      if (rowFilter === "HAS_TWINS" && list.length === 0) return false;
      if (rowFilter === "NO_TWINS" && list.length > 0) return false;
      if (rowFilter === "NEEDS_REVIEW") {
        if (list.length === 0) return false;
        if (!list.some((t) => (t?._verification?.current_stage ?? 0) < 3)) return false;
      }
      if (rowFilter === "UNVERIFIED") {
        if (!list.some((t) => (t?._verification?.current_stage ?? 0) === 0)) return false;
      }
      if (rowFilter === "SYSTEM_ONLY") {
        if (
          !list.some(
            (t) =>
              (t?._verification?.current_stage ?? 0) === 1 &&
              Boolean(
                t?._verification?.stage1?.is_system ||
                  t?._verification?.stage1?.verifier === "시스템"
              )
          )
        ) {
          return false;
        }
      }
      if (rowFilter === "STAGE2_DONE") {
        if (!list.some((t) => (t?._verification?.current_stage ?? 0) === 2)) return false;
      }
      if (rowFilter === "STAGE3_DONE") {
        if (list.length === 0) return false;
        if (!list.every((t) => (t?._verification?.current_stage ?? 0) === 3)) return false;
      }

      if (!kw) return true;
      return matchesSearchItem(sq) || list.some((t) => matchesSearchItem(t));
    });
  }, [sourceQuestions, twinsBySourceId, rowFilter, originFilter, searchQuery, filterTwinsByOrigin]);

  const visibleRows = useMemo(
    () => filteredRows.slice(0, visibleRowLimit),
    [filteredRows, visibleRowLimit]
  );

  const visibleUnmatchedTwins = useMemo(
    () => filterTwinsByOrigin(unmatchedTwins),
    [unmatchedTwins, filterTwinsByOrigin]
  );

  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || visibleRows.length >= filteredRows.length) return;
    const obs = new IntersectionObserver(
      (entries) => {
        if (entries[0]?.isIntersecting) {
          setVisibleRowLimit((prev) => prev + 40);
        }
      },
      { rootMargin: "400px" }
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [visibleRows.length, filteredRows.length]);

  // 페이지 직접 진입·새로고침 시에도 MathJax 엔진이 항상 로드되어 있도록 보장
  useEffect(() => {
    void ensureAdminMathJaxLoaded();
  }, []);

  // MathJax 렌더링 동기화 (직렬 큐 + 미변환 수식 자동 재시도 포함)
  useEffect(() => {
    const timer = setTimeout(() => {
      if (reviewContainerRef.current) {
        void typesetAdminMathInElement(reviewContainerRef.current);
      }
    }, 60);
    return () => clearTimeout(timer);
  }, [
    visibleRows,
    twinsBySourceId,
    visibleUnmatchedTwins,
    showAnswers,
    showUnmatchedSection,
    editForm?.questionId,
    manualCreateForm?.sourceQuestionId,
    mathRefreshTick,
  ]);

  const handleForceMathRefresh = useCallback(async () => {
    setIsRefreshingMath(true);
    setMathRefreshTick((prev) => prev + 1);
    await new Promise((r) => setTimeout(r, 50));
    try {
      await typesetAdminMathInElement(reviewContainerRef.current);
    } finally {
      setIsRefreshingMath(false);
    }
  }, []);

  const patchLocalQuestion = useCallback((questionId: string, updater: (prevQ: any) => any) => {
    setSourceQuestions((prev) =>
      prev.map((q) => (String(q.question_id) === questionId ? updater(q) : q))
    );
    setTwinsBySourceId((prev) => {
      let changed = false;
      const next: Record<string, any[]> = {};
      for (const [srcId, list] of Object.entries(prev)) {
        let rowChanged = false;
        const nextList = list.map((t) => {
          if (String(t.question_id) === questionId) {
            rowChanged = true;
            changed = true;
            return updater(t);
          }
          return t;
        });
        next[srcId] = rowChanged ? nextList : list;
      }
      return changed ? next : prev;
    });
    setUnmatchedTwins((prev) =>
      prev.map((t) => (String(t.question_id) === questionId ? updater(t) : t))
    );
  }, []);

  // 6) 3단계 사람 검수 실행 / 취소 핸들러
  const handleStageVerification = async (
    twin: any,
    stage: 1 | 2 | 3,
    mode: "approve" | "revoke"
  ) => {
    if (!canVerify) {
      alert("⛔ 검수 권한이 없습니다.");
      return;
    }
    const qid = String(twin?.question_id || "");
    if (!qid) return;

    if (mode === "revoke") {
      const msg =
        stage === 1
          ? "1차 검수를 취소하면 미검수 상태로 되돌아갑니다(2·3차 포함 해제). 계속하시겠습니까?"
          : stage === 2
            ? "2차 검수를 취소하시겠습니까? (3차가 완료된 경우 함께 해제됩니다)"
            : "3차 최종 검수를 취소하시겠습니까?";
      if (!confirm(msg)) return;
    }

    setVerifyingQid(qid);
    try {
      const headers = await buildAuthJsonHeaders();
      const res = await fetch("/api/twin-review", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          action: "verify_stage",
          questionId: qid,
          stage,
          mode,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `검수 저장 실패 (HTTP ${res.status})`);
      }

      patchLocalQuestion(qid, (prev) => ({
        ...prev,
        is_human_verified: json.is_human_verified,
        raw_source_tags: json.raw_source_tags ?? prev.raw_source_tags,
        _verification: json.verification,
      }));
    } catch (err: any) {
      alert("검수 처리 실패: " + (err?.message || err));
    } finally {
      setVerifyingQid(null);
    }
  };

  // 7) 간편 편집 핸들러
  const startSimpleEdit = (q: any, isSource: boolean = false) => {
    if (!canEdit) {
      alert("⛔ 문항 및 이미지 수정 권한이 없습니다.");
      return;
    }
    setManualCreateForm(null);
    const box1Obj = parseBoxObj(q.image_box);
    const box2Obj = parseBoxObj(q.image_2_box);
    setEditForm({
      questionId: String(q.question_id),
      isSource,
      question: String(q.question || ""),
      question_2: String(q.question_2 || ""),
      answer: String(q.answer || ""),
      image_url: String(q.image_url || ""),
      image_2_url: String(q.image_2_url || ""),
      image_box: Object.keys(box1Obj).length > 0 ? JSON.stringify(box1Obj) : "",
      image_2_box: Object.keys(box2Obj).length > 0 ? JSON.stringify(box2Obj) : "",
      showQuestion2: Boolean(q.question_2 && String(q.question_2).trim() !== ""),
    });
  };

  const cancelSimpleEdit = () => {
    setEditForm(null);
  };

  const saveSimpleEdit = async () => {
    if (!editForm || !canEdit) return;
    setIsSavingEdit(true);
    try {
      const cleanImg1 = editForm.image_url.trim() || null;
      const cleanImg2 = editForm.image_2_url.trim() || null;
      const box1 = cleanImg1 ? normalizeBoxForDb(editForm.image_box) : null;
      const box2 = cleanImg2 ? normalizeBoxForDb(editForm.image_2_box) : null;

      const updateData = {
        question: editForm.question,
        question_2: editForm.question_2.trim() || null,
        answer: editForm.answer,
        image_url: cleanImg1,
        image_2_url: cleanImg2,
        image_box: box1,
        image_2_box: box2 ? JSON.stringify(box2) : null,
      };

      const headers = await buildAuthJsonHeaders();
      const res = await fetch("/api/twin-review", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          action: "save_simple_edit",
          questionId: editForm.questionId,
          updateData,
          actionLabel: editForm.isSource
            ? "원본 교재 문항 간편 수정"
            : "쌍둥이/유사 문항 간편 수정",
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || `저장 실패 (HTTP ${res.status})`);
      }

      const targetQid = editForm.questionId;
      const hasNewCrop =
        (cleanImg1 && /(?:^|\/)twin_crop_\d+/i.test(cleanImg1)) ||
        (cleanImg2 && /(?:^|\/)twin_crop_\d+/i.test(cleanImg2));

      patchLocalQuestion(targetQid, (prev) => ({
        ...prev,
        ...updateData,
        ...(hasNewCrop && !editForm.isSource ? { _origin_method: "MANUAL_CROP" } : {}),
      }));
      setEditForm(null);
    } catch (err: any) {
      alert("문항 저장 실패: " + (err?.message || err));
    } finally {
      setIsSavingEdit(false);
    }
  };

  // 8) 직접 문제 잘라 넣기(수동 새 파생 추가) 핸들러
  const startManualCreate = (sourceQ: any) => {
    if (!canEdit) {
      alert("⛔ 쌍둥이/유사 문항 추가 권한이 없습니다.");
      return;
    }
    setEditForm(null);
    setManualCreateForm({
      sourceQuestionId: String(sourceQ.question_id),
      twinKind: "쌍둥이",
      question: "",
      question_2: "",
      answer: "",
      image_url: "",
      image_2_url: "",
      image_box: "",
      image_2_box: "",
      showQuestion2: false,
    });
  };

  const saveManualCreate = async () => {
    if (!manualCreateForm || !canEdit) return;
    if (
      !manualCreateForm.question.trim() &&
      !manualCreateForm.image_url.trim() &&
      !manualCreateForm.image_2_url.trim()
    ) {
      alert("잘라낸 문제 이미지를 넣거나 문제 텍스트를 입력해 주세요.");
      return;
    }

    setIsCreatingManual(true);
    try {
      const cleanImg1 = manualCreateForm.image_url.trim() || null;
      const cleanImg2 = manualCreateForm.image_2_url.trim() || null;
      const box1 = cleanImg1 ? normalizeBoxForDb(manualCreateForm.image_box) : null;
      const box2 = cleanImg2 ? normalizeBoxForDb(manualCreateForm.image_2_box) : null;

      const headers = await buildAuthJsonHeaders();
      const res = await fetch("/api/twin-review", {
        method: "POST",
        headers,
        body: JSON.stringify({
          action: "create_manual_twin",
          sourceQuestionId: manualCreateForm.sourceQuestionId,
          sourceBookName: selectedBook,
          twinKind: manualCreateForm.twinKind,
          question: manualCreateForm.question,
          question_2: manualCreateForm.question_2,
          answer: manualCreateForm.answer,
          image_url: cleanImg1,
          image_2_url: cleanImg2,
          image_box: box1,
          image_2_box: box2,
        }),
      });
      const json = await res.json().catch(() => null);
      if (!res.ok || !json?.success || !json?.createdTwin) {
        throw new Error(json?.error || `추가 실패 (HTTP ${res.status})`);
      }

      const srcId = manualCreateForm.sourceQuestionId;
      setTwinsBySourceId((prev) => ({
        ...prev,
        [srcId]: [...(prev[srcId] || []), json.createdTwin],
      }));
      setManualCreateForm(null);
    } catch (err: any) {
      alert("직접 잘라 넣기 저장 실패: " + (err?.message || err));
    } finally {
      setIsCreatingManual(false);
    }
  };

  // 9) 이미지 업로드 & 크롭퍼 핸들러 (editForm & manualCreateForm 공용)
  const openCropWithFile = (
    file: File,
    fieldKey: "image_url" | "image_2_url",
    owner: "edit" | "create"
  ) => {
    if (!file || !file.type.startsWith("image/")) return;
    const url = URL.createObjectURL(file);
    setCropOwner(owner);
    setCropImageSrc(url);
    setCropTargetField(fieldKey);
    setHasCropArea(false);
    if (selectionBoxRef.current) selectionBoxRef.current.style.display = "none";
  };

  const handlePasteImage = (
    e: React.ClipboardEvent,
    fieldKey: "image_url" | "image_2_url",
    owner: "edit" | "create"
  ) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.includes("image")) {
        e.preventDefault();
        const file = items[i].getAsFile();
        if (file) openCropWithFile(file, fieldKey, owner);
        break;
      }
    }
  };

  const handleDropImage = (
    e: React.DragEvent,
    fieldKey: "image_url" | "image_2_url",
    owner: "edit" | "create"
  ) => {
    e.preventDefault();
    const file = e.dataTransfer?.files?.[0];
    if (file) openCropWithFile(file, fieldKey, owner);
  };

  const handleCropExisting = async (
    existingUrl: string,
    fieldKey: "image_url" | "image_2_url",
    owner: "edit" | "create"
  ) => {
    if (!existingUrl) return;
    setIsUploadingImage(true);
    try {
      const clean = getCleanUrl(existingUrl);
      const response = await fetch(clean);
      const blob = await response.blob();
      const localUrl = URL.createObjectURL(blob);
      setCropOwner(owner);
      setCropImageSrc(localUrl);
      setCropTargetField(fieldKey);
      setHasCropArea(false);
      if (selectionBoxRef.current) selectionBoxRef.current.style.display = "none";
    } catch (err: any) {
      alert("이미지를 불러오지 못했습니다: " + (err?.message || err));
    } finally {
      setIsUploadingImage(false);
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
    if (selectionBoxRef.current) selectionBoxRef.current.style.display = "none";
  };

  const handleCropMouseMove = useCallback((e: MouseEvent) => {
    if (!isCroppingRef.current || !cropStartRef.current || !imgRef.current) return;
    const rect = imgRef.current.getBoundingClientRect();
    const currentX = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
    const currentY = Math.max(0, Math.min(e.clientY - rect.top, rect.height));

    const newRect = {
      x: Math.min(cropStartRef.current.x, currentX),
      y: Math.min(cropStartRef.current.y, currentY),
      w: Math.abs(currentX - cropStartRef.current.x),
      h: Math.abs(currentY - cropStartRef.current.y),
    };
    cropRectRef.current = newRect;
    if (selectionBoxRef.current) {
      selectionBoxRef.current.style.display = "block";
      selectionBoxRef.current.style.left = `${newRect.x}px`;
      selectionBoxRef.current.style.top = `${newRect.y}px`;
      selectionBoxRef.current.style.width = `${newRect.w}px`;
      selectionBoxRef.current.style.height = `${newRect.h}px`;
    }
  }, []);

  const handleCropMouseUp = useCallback(() => {
    isCroppingRef.current = false;
    if (cropRectRef.current && cropRectRef.current.w > 4 && cropRectRef.current.h > 4) {
      setHasCropArea(true);
    }
  }, []);

  useEffect(() => {
    if (!cropImageSrc) return;
    window.addEventListener("mousemove", handleCropMouseMove);
    window.addEventListener("mouseup", handleCropMouseUp);
    return () => {
      window.removeEventListener("mousemove", handleCropMouseMove);
      window.removeEventListener("mouseup", handleCropMouseUp);
    };
  }, [cropImageSrc, handleCropMouseMove, handleCropMouseUp]);

  const handleCropUpload = async (useOriginal: boolean) => {
    if (!imgRef.current || !cropImageSrc || !cropTargetField) return;
    setIsUploadingImage(true);
    try {
      let blobToUpload: Blob | null = null;
      if (useOriginal || !cropRectRef.current || cropRectRef.current.w === 0) {
        const resp = await fetch(cropImageSrc);
        blobToUpload = await resp.blob();
      } else {
        const canvas = document.createElement("canvas");
        const img = imgRef.current;
        const rect = img.getBoundingClientRect();
        const renderRatio = Math.min(
          rect.width / img.naturalWidth,
          rect.height / img.naturalHeight
        );
        const renderWidth = img.naturalWidth * renderRatio;
        const renderHeight = img.naturalHeight * renderRatio;
        const offsetX = (rect.width - renderWidth) / 2;
        const offsetY = (rect.height - renderHeight) / 2;

        const safeX = Math.max(0, cropRectRef.current.x - offsetX);
        const safeY = Math.max(0, cropRectRef.current.y - offsetY);
        const safeEndX = Math.min(
          renderWidth,
          cropRectRef.current.x + cropRectRef.current.w - offsetX
        );
        const safeEndY = Math.min(
          renderHeight,
          cropRectRef.current.y + cropRectRef.current.h - offsetY
        );
        const safeW = safeEndX - safeX;
        const safeH = safeEndY - safeY;
        if (safeW <= 0 || safeH <= 0) {
          throw new Error("자르기 영역을 다시 드래그해 주세요.");
        }

        const srcX = safeX / renderRatio;
        const srcY = safeY / renderRatio;
        const srcW = safeW / renderRatio;
        const srcH = safeH / renderRatio;
        canvas.width = srcW;
        canvas.height = srcH;
        const ctx = canvas.getContext("2d");
        if (!ctx) throw new Error("Canvas 초기화에 실패했습니다.");
        ctx.drawImage(img, srcX, srcY, srcW, srcH, 0, 0, srcW, srcH);
        blobToUpload = await new Promise<Blob | null>((resolve) =>
          canvas.toBlob(resolve, "image/png")
        );
      }

      if (!blobToUpload) throw new Error("이미지 변환에 실패했습니다.");

      const fileName = `twin_crop_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.png`;
      const base64DataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ""));
        reader.onerror = reject;
        reader.readAsDataURL(blobToUpload!);
      });

      const headers = await buildAuthJsonHeaders();
      const upRes = await fetch("/api/twin-review", {
        method: "PUT",
        headers,
        body: JSON.stringify({
          action: "upload_image",
          imageBase64: base64DataUrl,
          fileName,
          contentType: "image/png",
        }),
      });
      const upJson = await upRes.json().catch(() => null);
      if (!upRes.ok || !upJson?.success || !upJson?.publicUrl) {
        throw new Error(upJson?.error || "이미지 업로드에 실패했습니다.");
      }

      const uploadedUrl = String(upJson.publicUrl);
      if (cropOwner === "create") {
        setManualCreateForm((prev) =>
          prev ? { ...prev, [cropTargetField]: uploadedUrl } : prev
        );
      } else {
        setEditForm((prev) =>
          prev ? { ...prev, [cropTargetField]: uploadedUrl } : prev
        );
      }
      setCropImageSrc(null);
      setCropTargetField(null);
      setHasCropArea(false);
    } catch (err: any) {
      alert("이미지 업로드 실패: " + (err?.message || err));
    } finally {
      setIsUploadingImage(false);
    }
  };

  // 공용 간편 이미지 슬롯 박스 렌더러 ('edit' | 'create')
  const renderImageSlotBox = (
    owner: "edit" | "create",
    label: string,
    fieldKey: "image_url" | "image_2_url",
    boxFieldKey: "image_box" | "image_2_box"
  ) => {
    const activeState = owner === "create" ? manualCreateForm : editForm;
    if (!activeState) return null;
    const rawValue = activeState[fieldKey];
    const displayUrl = getCleanUrl(rawValue);
    const rawBoxObj = parseBoxObj(activeState[boxFieldKey]);
    const currentWidth =
      rawBoxObj.width !== undefined && rawBoxObj.width !== null && !isNaN(Number(rawBoxObj.width))
        ? Math.max(20, Math.min(100, Math.round(Number(rawBoxObj.width))))
        : 100;

    const updateOwnerFields = (patch: Record<string, any>) => {
      if (owner === "create") {
        setManualCreateForm((prev) => (prev ? { ...prev, ...patch } : prev));
      } else {
        setEditForm((prev) => (prev ? { ...prev, ...patch } : prev));
      }
    };

    return (
      <div className="flex flex-col gap-1.5 bg-white p-2.5 rounded-xl border border-slate-200 shadow-2xs">
        <div className="flex items-center justify-between text-[11px] font-bold text-slate-500">
          <span>{label}</span>
          {rawValue && (
            <div className="flex items-center gap-1.5">
              <a
                href={displayUrl}
                target="_blank"
                rel="noreferrer"
                className="text-blue-600 hover:underline"
              >
                원본 ↗
              </a>
              <span className="text-slate-300">|</span>
              <button
                type="button"
                onClick={() => void handleCropExisting(rawValue, fieldKey, owner)}
                className="text-emerald-600 hover:underline cursor-pointer"
              >
                자르기 ✂️
              </button>
              <span className="text-slate-300">|</span>
              <button
                type="button"
                onClick={() => updateOwnerFields({ [fieldKey]: "", [boxFieldKey]: "" })}
                className="text-rose-600 hover:underline cursor-pointer"
              >
                비우기 🗑️
              </button>
            </div>
          )}
        </div>

        <div
          tabIndex={0}
          onDrop={(e) => handleDropImage(e, fieldKey, owner)}
          onDragOver={(e) => e.preventDefault()}
          onPaste={(e) => handlePasteImage(e, fieldKey, owner)}
          onClick={() => {
            setCropOwner(owner);
            setCropTargetField(fieldKey);
            document.getElementById("twinReviewFileInput")?.click();
          }}
          className="w-full h-28 border-2 border-dashed border-indigo-200 bg-indigo-50/30 hover:bg-indigo-50/70 rounded-lg flex flex-col items-center justify-center relative overflow-hidden cursor-pointer transition-colors outline-none focus:ring-2 focus:ring-indigo-400"
        >
          {rawValue && (
            <img
              src={displayUrl}
              alt=""
              className="absolute inset-0 w-full h-full object-contain opacity-35 pointer-events-none"
            />
          )}
          <span className="text-lg relative z-10">📸</span>
          <span className="text-[11px] font-bold text-indigo-800 relative z-10 px-2 text-center">
            클릭 · 드래그 · 붙여넣기(Ctrl+V) 후 자르기
          </span>
        </div>

        {rawValue && (
          <div className="flex items-center gap-2 bg-slate-50 px-2.5 py-1.5 rounded-lg border border-slate-200 mt-0.5">
            <span className="text-[11px] font-bold text-indigo-600 w-14 shrink-0">
              너비 {currentWidth}%
            </span>
            <input
              type="range"
              min={20}
              max={100}
              step={5}
              value={currentWidth}
              onChange={(e) => {
                const w = parseInt(e.target.value, 10) || 100;
                const nextBox = JSON.stringify({ ...rawBoxObj, width: w });
                updateOwnerFields({ [boxFieldKey]: nextBox });
              }}
              className="flex-1 h-1.5 bg-slate-300 rounded-lg appearance-none cursor-pointer accent-indigo-600"
            />
          </div>
        )}
      </div>
    );
  };

  // 직접 문제 잘라 넣기 카드 렌더러
  const renderManualCreateCard = () => {
    if (!manualCreateForm) return null;
    return (
      <div className="rounded-xl border-2 border-teal-400 bg-teal-50/30 p-3.5 shadow-sm flex flex-col gap-3">
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-teal-200/70">
          <div className="flex items-center gap-2">
            <span className="px-2 py-0.5 rounded-md bg-teal-600 text-white text-xs font-bold">
              ✂️ 새 쌍둥이·유사 문제 직접 잘라 넣기
            </span>
            <div className="flex items-center bg-white rounded-lg border border-teal-200 p-0.5">
              {(["쌍둥이", "유사"] as const).map((k) => (
                <button
                  key={k}
                  type="button"
                  onClick={() =>
                    setManualCreateForm((prev) => (prev ? { ...prev, twinKind: k } : prev))
                  }
                  className={`px-2.5 py-0.5 rounded-md text-xs font-bold transition-colors cursor-pointer ${
                    manualCreateForm.twinKind === k
                      ? k === "쌍둥이"
                        ? "bg-rose-600 text-white"
                        : "bg-indigo-600 text-white"
                      : "text-slate-600 hover:bg-slate-50"
                  }`}
                >
                  {k}
                </button>
              ))}
            </div>
          </div>

          <span className="text-[11px] font-bold text-teal-800">
            저장 시 &lsquo;✂️ 직접 잘라 넣음&rsquo; 마킹 및 좌측 문항 출처로 연결됩니다
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          {renderImageSlotBox("create", "잘라 넣을 문제 이미지 1", "image_url", "image_box")}
          {renderImageSlotBox("create", "잘라 넣을 문제 이미지 2 (선택)", "image_2_url", "image_2_box")}
        </div>

        <div className="flex flex-col gap-1">
          <label className="text-[11px] font-bold text-slate-600 flex items-center justify-between">
            <span>문제 텍스트 (이미지 통째 크롭 문항이면 비워두어도 됩니다)</span>
            {!manualCreateForm.showQuestion2 && (
              <button
                type="button"
                onClick={() =>
                  setManualCreateForm((prev) =>
                    prev ? { ...prev, showQuestion2: true } : prev
                  )
                }
                className="text-teal-700 hover:underline cursor-pointer"
              >
                + 이미지 하단 텍스트 추가
              </button>
            )}
          </label>
          <textarea
            value={manualCreateForm.question}
            onChange={(e) =>
              setManualCreateForm((prev) =>
                prev ? { ...prev, question: e.target.value } : prev
              )
            }
            rows={3}
            placeholder="발문 텍스트 또는 수식($...$) 입력..."
            className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm font-medium leading-relaxed outline-none focus:ring-2 focus:ring-teal-500 resize-y"
          />
        </div>

        {manualCreateForm.showQuestion2 && (
          <textarea
            value={manualCreateForm.question_2}
            onChange={(e) =>
              setManualCreateForm((prev) =>
                prev ? { ...prev, question_2: e.target.value } : prev
              )
            }
            rows={2}
            placeholder="이미지 아래 이어지는 텍스트 (선택)"
            className="w-full p-2 bg-white border border-slate-300 rounded-lg text-xs font-medium outline-none focus:ring-2 focus:ring-teal-500 resize-y"
          />
        )}

        <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-teal-200/70">
          <div className="flex items-center gap-2 flex-1 min-w-[180px]">
            <span className="text-[11px] font-bold text-slate-600 shrink-0">정답:</span>
            <input
              type="text"
              value={manualCreateForm.answer}
              onChange={(e) =>
                setManualCreateForm((prev) =>
                  prev ? { ...prev, answer: e.target.value } : prev
                )
              }
              placeholder="정답 입력"
              className="flex-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs font-bold outline-none focus:ring-2 focus:ring-teal-500"
            />
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={isCreatingManual}
              onClick={() => setManualCreateForm(null)}
              className="px-3.5 py-1.5 bg-white hover:bg-slate-100 text-slate-600 border border-slate-300 rounded-lg text-xs font-bold cursor-pointer"
            >
              취소
            </button>
            <button
              type="button"
              disabled={isCreatingManual}
              onClick={() => void saveManualCreate()}
              className="px-4 py-1.5 bg-teal-600 hover:bg-teal-700 disabled:bg-slate-300 text-white rounded-lg text-xs font-bold shadow-2xs cursor-pointer"
            >
              {isCreatingManual ? "추가 중..." : "💾 직접 잘라 넣은 문항 저장"}
            </button>
          </div>
        </div>
      </div>
    );
  };

  // 문항 본문 + 이미지 공통 뷰어/간편편집기 렌더러
  const renderQuestionContentArea = (q: any, isSource: boolean) => {
    const qid = String(q.question_id);
    const isEditingThis = editForm?.questionId === qid;

    if (isEditingThis && editForm) {
      return (
        <div className="mt-2.5 p-3.5 rounded-xl bg-amber-50/40 border-2 border-indigo-300 flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <label className="text-[11px] font-bold text-slate-600 flex items-center justify-between">
              <span>
                문제 텍스트 (수식은 <code className="px-1 py-0.5 bg-white border border-slate-200 rounded font-mono text-indigo-600">$...$</code> 로 감싸기)
              </span>
              {!editForm.showQuestion2 && (
                <button
                  type="button"
                  onClick={() =>
                    setEditForm((prev) => (prev ? { ...prev, showQuestion2: true } : prev))
                  }
                  className="text-indigo-600 hover:underline cursor-pointer"
                >
                  + 이미지 하단 텍스트(question_2) 추가
                </button>
              )}
            </label>
            <textarea
              value={editForm.question}
              onChange={(e) =>
                setEditForm((prev) => (prev ? { ...prev, question: e.target.value } : prev))
              }
              rows={5}
              className="w-full p-2.5 bg-white border border-slate-300 rounded-lg text-sm font-medium leading-relaxed outline-none focus:ring-2 focus:ring-brand resize-y"
            />
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {renderImageSlotBox("edit", "문제 이미지 1", "image_url", "image_box")}
            {renderImageSlotBox("edit", "문제 이미지 2", "image_2_url", "image_2_box")}
          </div>

          {editForm.showQuestion2 && (
            <div className="flex flex-col gap-1">
              <label className="text-[11px] font-bold text-slate-600">
                이미지 하단 추가 텍스트 (question_2 · 선택)
              </label>
              <textarea
                value={editForm.question_2}
                onChange={(e) =>
                  setEditForm((prev) => (prev ? { ...prev, question_2: e.target.value } : prev))
                }
                rows={2}
                placeholder="이미지 아래에 이어지는 발문이나 보기가 있을 때 입력"
                className="w-full p-2 bg-white border border-slate-300 rounded-lg text-xs font-medium leading-relaxed outline-none focus:ring-2 focus:ring-brand resize-y"
              />
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-slate-200/80">
            <div className="flex items-center gap-2 flex-1 min-w-[180px]">
              <span className="text-[11px] font-bold text-slate-600 shrink-0">정답:</span>
              <input
                type="text"
                value={editForm.answer}
                onChange={(e) =>
                  setEditForm((prev) => (prev ? { ...prev, answer: e.target.value } : prev))
                }
                className="flex-1 px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-xs font-bold outline-none focus:ring-2 focus:ring-brand"
                placeholder="정답 텍스트"
              />
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={cancelSimpleEdit}
                disabled={isSavingEdit}
                className="px-3.5 py-1.5 bg-white hover:bg-slate-100 text-slate-600 border border-slate-300 rounded-lg text-xs font-bold transition-colors cursor-pointer"
              >
                취소
              </button>
              <button
                type="button"
                onClick={() => void saveSimpleEdit()}
                disabled={isSavingEdit}
                className="px-4 py-1.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white rounded-lg text-xs font-bold shadow-2xs transition-colors cursor-pointer"
              >
                {isSavingEdit ? "저장 중..." : "💾 저장하기"}
              </button>
            </div>
          </div>
        </div>
      );
    }

    const img1 = getCleanUrl(q.image_url);
    const img2 = getCleanUrl(q.image_2_url);

    return (
      <div className="mt-2 flex flex-col gap-2.5">
        <div
          key={`${qid}-q1-${mathRefreshTick}`}
          className="text-[14px] font-bold text-slate-800 leading-relaxed whitespace-pre-wrap break-words"
          dangerouslySetInnerHTML={{
            __html: renderFormattedQuestionHtml(q.question),
          }}
        />

        {(img1 || img2) && (
          <div className="flex flex-col gap-2.5 items-center py-1">
            {img1 && (
              <img
                src={img1}
                alt="문제 이미지 1"
                className="rounded-lg border border-slate-200/80 bg-white mix-blend-multiply"
                style={{
                  width: getBoxWidth(q.image_box),
                  maxWidth: "100%",
                  maxHeight: "320px",
                  objectFit: "contain",
                }}
              />
            )}
            {img2 && (
              <img
                src={img2}
                alt="문제 이미지 2"
                className="rounded-lg border border-slate-200/80 bg-white mix-blend-multiply"
                style={{
                  width: getBoxWidth(q.image_2_box),
                  maxWidth: "100%",
                  maxHeight: "320px",
                  objectFit: "contain",
                }}
              />
            )}
          </div>
        )}

        {q.question_2 && String(q.question_2).trim() !== "" && (
          <div
            key={`${qid}-q2-${mathRefreshTick}`}
            className="text-[13.5px] font-bold text-slate-800 leading-relaxed whitespace-pre-wrap break-words"
            dangerouslySetInnerHTML={{
              __html: renderFormattedQuestionHtml(q.question_2),
            }}
          />
        )}

        {showAnswers && q.answer !== null && q.answer !== undefined && String(q.answer).trim() !== "" && (
          <div
            className={`mt-0.5 px-2.5 py-1.5 rounded-lg border text-xs font-bold flex items-baseline gap-2 ${
              isSource
                ? "bg-slate-50 border-slate-200 text-slate-700"
                : "bg-indigo-50/50 border-indigo-100 text-indigo-900"
            }`}
          >
            <span className="text-[10.5px] px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-500 shrink-0">
              정답
            </span>
            <span
              key={`${qid}-ans-${mathRefreshTick}`}
              className="break-all"
              dangerouslySetInnerHTML={{
                __html: renderFormattedQuestionHtml(q.answer),
              }}
            />
          </div>
        )}
      </div>
    );
  };

  // 우측 쌍둥이·유사 문항 3단계 검수 바 + 카드 렌더러
  const renderTwinCard = (twin: any) => {
    const qid = String(twin.question_id);
    const kind: TwinKindLabel = twin._twin_kind || "파생";
    const originMethod: TwinOriginMethod =
      twin._origin_method === "MANUAL_CROP" ? "MANUAL_CROP" : "AI";
    const ver: TwinVerificationState = twin._verification || {
      current_stage: 0,
      stage1: null,
      stage2: null,
      stage3: null,
    };
    const isBusy = verifyingQid === qid;
    const isEditingThis = editForm?.questionId === qid;

    const s1 = ver.stage1;
    const s2 = ver.stage2;
    const s3 = ver.stage3;
    const s1IsSystem = Boolean(s1?.verified && (s1.is_system || s1.verifier === "시스템"));

    const kindBadgeClass =
      kind === "쌍둥이"
        ? "bg-rose-100 text-rose-700 border-rose-200"
        : kind === "유사"
          ? "bg-indigo-100 text-indigo-700 border-indigo-200"
          : "bg-amber-100 text-amber-800 border-amber-200";

    const cardBorderClass =
      ver.current_stage === 3
        ? "border-violet-300 bg-violet-50/15"
        : ver.current_stage === 2
          ? "border-blue-200 bg-white"
          : ver.current_stage === 1
            ? s1IsSystem
              ? "border-slate-200 bg-white"
              : "border-emerald-200 bg-white"
            : "border-amber-300 bg-amber-50/10";

    const twinBook = String(twin.book_name || twin.source_book_name || "문제은행 (파생)");
    const twinPage = twin.final_printed_page || twin.detected_page_num || "?";
    const twinNum = formatQNum(twin.question_number, twin.sub_num);

    return (
      <div
        key={qid}
        className={`rounded-xl border p-3.5 shadow-2xs transition-all flex flex-col ${cardBorderClass}`}
      >
        {/* 상단 메타 (쌍둥이/유사 + 제작 방식 배지 + 출처 정보) 및 간편 편집 버튼 */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5 border-b border-slate-100">
          <div className="flex flex-wrap items-center gap-1.5 min-w-0">
            <span className={`px-2 py-0.5 rounded-md text-[11px] font-bold border ${kindBadgeClass}`}>
              {kind}
            </span>
            {originMethod === "MANUAL_CROP" ? (
              <span
                className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-teal-50 text-teal-800 border border-teal-200"
                title="외부 유사·오답 자료에서 직접 문제를 잘라 넣었거나 이미지를 직접 크롭해 등록한 문항"
              >
                ✂️ 직접 잘라 넣음
              </span>
            ) : (
              <span
                className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-sky-50 text-sky-800 border border-sky-200"
                title="AI 쌍둥이·유사 문항 생성기로 생성된 문항"
              >
                🤖 AI 생성
              </span>
            )}
            <span className="text-xs font-bold text-slate-700">
              p.{twinPage} · {twinNum}번
            </span>
            <span className="text-[11px] font-semibold text-slate-400 truncate max-w-[200px]" title={twinBook}>
              [{twinBook}]
            </span>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            {ver.current_stage === 3 ? (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-violet-600 text-white shadow-2xs">
                🏅 3차 최종완료
              </span>
            ) : ver.current_stage === 2 ? (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-blue-100 text-blue-700 border border-blue-200">
                2차 검수 완료
              </span>
            ) : ver.current_stage === 1 ? (
              <span
                className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                  s1IsSystem
                    ? "bg-slate-100 text-slate-600 border-slate-200"
                    : "bg-emerald-100 text-emerald-700 border-emerald-200"
                }`}
              >
                {s1IsSystem ? "1차 통과 (시스템)" : "1차 검수 완료"}
              </span>
            ) : (
              <span className="px-2 py-0.5 rounded-full text-[11px] font-bold bg-amber-100 text-amber-800 border border-amber-300">
                미검수
              </span>
            )}

            {canEdit && !isEditingThis && (
              <button
                type="button"
                onClick={() => startSimpleEdit(twin, false)}
                className="px-2.5 py-1 rounded-lg text-[11px] font-bold bg-slate-100 hover:bg-indigo-50 text-slate-700 hover:text-indigo-700 border border-slate-200 hover:border-indigo-200 transition-colors cursor-pointer"
              >
                ✏️ 문제·이미지 수정
              </button>
            )}
          </div>
        </div>

        {/* 3단계 사람 검수 스텝 바 (1차 -> 2차 -> 3차) */}
        <div className="mt-2.5 grid grid-cols-1 sm:grid-cols-3 gap-1.5">
          {/* 1차 검수 */}
          {s1?.verified ? (
            <div
              className={`px-2.5 py-1.5 rounded-lg border flex items-center justify-between gap-1 text-xs font-bold ${
                s1IsSystem
                  ? "bg-slate-50 border-slate-200 text-slate-700"
                  : "bg-emerald-50 border-emerald-200 text-emerald-800"
              }`}
            >
              <div className="flex flex-col min-w-0 leading-tight">
                <span className="truncate">
                  ✅ 1차: <strong>{s1.verifier}</strong>
                </span>
                {s1.verified_at ? (
                  <span className="text-[10px] font-medium text-emerald-600/80">
                    {formatShortDateTime(s1.verified_at)}
                  </span>
                ) : (
                  <span className="text-[10px] font-medium text-slate-400">DB 기본 통과</span>
                )}
              </div>
              {canVerify && (
                <div className="flex items-center gap-1 shrink-0">
                  {s1IsSystem && (
                    <button
                      type="button"
                      disabled={isBusy}
                      onClick={() => void handleStageVerification(twin, 1, "approve")}
                      title={`'시스템' 마킹을 내 이름(${actorName})으로 직접 1차 검수 확정합니다.`}
                      className="px-1.5 py-0.5 rounded bg-white hover:bg-emerald-100 text-emerald-700 border border-emerald-200 text-[10px] font-bold cursor-pointer"
                    >
                      실명확정
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={isBusy}
                    onClick={() => void handleStageVerification(twin, 1, "revoke")}
                    title="1차 검수 취소 (미검수로 변경)"
                    className="px-1 py-0.5 rounded hover:bg-rose-100 text-slate-400 hover:text-rose-600 text-[10px] font-bold cursor-pointer"
                  >
                    ✕
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button
              type="button"
              disabled={!canVerify || isBusy}
              onClick={() => void handleStageVerification(twin, 1, "approve")}
              className="px-2.5 py-1.5 rounded-lg border border-dashed border-emerald-300 bg-emerald-50/40 hover:bg-emerald-100/70 disabled:opacity-40 text-emerald-800 text-xs font-bold flex items-center justify-center gap-1.5 transition-colors cursor-pointer"
            >
              <span>⬜</span>
              <span>{isBusy ? "처리 중..." : "1차 검수 완료하기"}</span>
            </button>
          )}

          {/* 2차 검수 */}
          {s2?.verified ? (
            <div className="px-2.5 py-1.5 rounded-lg border bg-blue-50 border-blue-200 text-blue-800 flex items-center justify-between gap-1 text-xs font-bold">
              <div className="flex flex-col min-w-0 leading-tight">
                <span className="truncate">
                  ✅ 2차: <strong>{s2.verifier}</strong>
                </span>
                {s2.verified_at && (
                  <span className="text-[10px] font-medium text-blue-600/80">
                    {formatShortDateTime(s2.verified_at)}
                  </span>
                )}
              </div>
              {canVerify && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleStageVerification(twin, 2, "revoke")}
                  title="2차 검수 취소"
                  className="px-1 py-0.5 rounded hover:bg-rose-100 text-slate-400 hover:text-rose-600 text-[10px] font-bold cursor-pointer shrink-0"
                >
                  ✕
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              disabled={!canVerify || !s1?.verified || isBusy}
              onClick={() => void handleStageVerification(twin, 2, "approve")}
              title={!s1?.verified ? "1차 검수가 통과된 문항만 2차 검수를 진행할 수 있습니다." : "클릭 시 내 이름으로 2차 검수가 기록됩니다."}
              className={`px-2.5 py-1.5 rounded-lg border text-xs font-bold flex items-center justify-center gap-1.5 transition-colors ${
                s1?.verified && canVerify
                  ? "border-dashed border-blue-300 bg-blue-50/40 hover:bg-blue-100/70 text-blue-800 cursor-pointer"
                  : "border-slate-200 bg-slate-50 text-slate-300 cursor-not-allowed"
              }`}
            >
              <span>{s1?.verified ? "⬜" : "🔒"}</span>
              <span>2차 검수 완료하기</span>
            </button>
          )}

          {/* 3차 검수 */}
          {s3?.verified ? (
            <div className="px-2.5 py-1.5 rounded-lg border bg-violet-50 border-violet-300 text-violet-900 flex items-center justify-between gap-1 text-xs font-bold">
              <div className="flex flex-col min-w-0 leading-tight">
                <span className="truncate">
                  🏅 3차: <strong>{s3.verifier}</strong>
                </span>
                {s3.verified_at && (
                  <span className="text-[10px] font-medium text-violet-600/80">
                    {formatShortDateTime(s3.verified_at)}
                  </span>
                )}
              </div>
              {canVerify && (
                <button
                  type="button"
                  disabled={isBusy}
                  onClick={() => void handleStageVerification(twin, 3, "revoke")}
                  title="3차 최종 검수 취소"
                  className="px-1 py-0.5 rounded hover:bg-rose-100 text-slate-400 hover:text-rose-600 text-[10px] font-bold cursor-pointer shrink-0"
                >
                  ✕
                </button>
              )}
            </div>
          ) : (
            <button
              type="button"
              disabled={!canVerify || !s2?.verified || isBusy}
              onClick={() => void handleStageVerification(twin, 3, "approve")}
              title={!s2?.verified ? "2차 검수가 통과된 문항만 3차 검수를 진행할 수 있습니다." : "클릭 시 내 이름으로 3차 최종 검수가 기록됩니다."}
              className={`px-2.5 py-1.5 rounded-lg border text-xs font-bold flex items-center justify-center gap-1.5 transition-colors ${
                s2?.verified && canVerify
                  ? "border-dashed border-violet-300 bg-violet-50/40 hover:bg-violet-100/70 text-violet-800 cursor-pointer"
                  : "border-slate-200 bg-slate-50 text-slate-300 cursor-not-allowed"
              }`}
            >
              <span>{s2?.verified ? "⬜" : "🔒"}</span>
              <span>3차 검수 완료하기</span>
            </button>
          )}
        </div>

        {/* 문제 본문 + 이미지 (뷰어 또는 간편 편집기) */}
        {renderQuestionContentArea(twin, false)}
      </div>
    );
  };

  if (isAuthorized === null) {
    return (
      <div className="flex flex-col h-full bg-slate-50 p-6 overflow-hidden">
        <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-xs flex flex-col items-center justify-center gap-3">
          <div className="w-10 h-10 border-4 border-brand border-t-transparent rounded-full animate-spin" />
          <p className="text-sm font-bold text-slate-600">
            쌍둥이·유사 문제 검수 워크스페이스를 준비하고 있습니다...
          </p>
        </div>
      </div>
    );
  }
  if (isAuthorized === false) return null;

  return (
    <div className="flex flex-col h-full bg-slate-50 font-pretendard px-6 pb-5 pt-2 overflow-hidden relative">
      {/* 숨김 이미지 파일 인풋 */}
      <input
        id="twinReviewFileInput"
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file && cropTargetField) {
            openCropWithFile(file, cropTargetField, cropOwner);
          }
          e.target.value = "";
        }}
      />

      {/* 이미지 크롭퍼 모달 */}
      {cropImageSrc && (
        <div className="fixed inset-0 z-[120] bg-slate-900/90 flex flex-col items-center justify-center p-8">
          <div className="text-center mb-4 pointer-events-none">
            <h3 className="text-xl font-bold text-white">✂️ 필요한 그림·수식 영역만 드래그해서 자르세요</h3>
            <p className="text-xs text-slate-400 font-medium mt-1">
              영역을 지정하지 않고 원본 이미지를 그대로 적용할 수도 있습니다.
            </p>
          </div>
          <div
            className="relative max-w-full max-h-[65vh] select-none bg-slate-800 rounded-xl shadow-2xl border border-slate-700"
            style={{ touchAction: "none" }}
          >
            <img
              ref={imgRef}
              src={cropImageSrc}
              alt="Crop target"
              draggable={false}
              onMouseDown={handleCropMouseDown}
              className="max-w-full max-h-[65vh] object-contain select-none cursor-crosshair"
            />
            <div
              ref={selectionBoxRef}
              style={{
                display: "none",
                position: "absolute",
                border: "2px dashed #0ea5e9",
                backgroundColor: "rgba(14, 165, 233, 0.2)",
                pointerEvents: "none",
              }}
            />
          </div>
          <div className="flex flex-wrap gap-3 mt-6">
            <button
              type="button"
              onClick={() => {
                setCropImageSrc(null);
                setCropTargetField(null);
                setHasCropArea(false);
              }}
              className="px-5 py-2.5 bg-slate-700 hover:bg-slate-600 text-white text-xs font-bold rounded-xl cursor-pointer"
            >
              취소
            </button>
            <button
              type="button"
              disabled={isUploadingImage}
              onClick={() => void handleCropUpload(true)}
              className="px-5 py-2.5 bg-slate-600 hover:bg-slate-500 text-slate-200 text-xs font-bold rounded-xl cursor-pointer"
            >
              원본 통째로 적용
            </button>
            <button
              type="button"
              disabled={!hasCropArea || isUploadingImage}
              onClick={() => void handleCropUpload(false)}
              className="px-6 py-2.5 bg-blue-600 hover:bg-blue-500 disabled:bg-blue-900 disabled:text-blue-400 text-white text-xs font-bold rounded-xl shadow-lg cursor-pointer"
            >
              {isUploadingImage ? "업로드 중..." : "✂️ 선택 영역 자르기 및 적용"}
            </button>
          </div>
        </div>
      )}

      {/* 상단 타이틀 헤더 */}
      <div className="bg-white rounded-2xl px-5 py-3 border border-slate-200 shadow-2xs flex flex-wrap items-center justify-between gap-3 mb-2.5 shrink-0 relative overflow-hidden">
        {(isWorkbooksLoading || isFetchingBook) && (
          <div className="absolute top-0 left-0 right-0 h-1 bg-slate-100 overflow-hidden">
            <div className="h-full bg-gradient-to-r from-brand via-indigo-500 to-fuchsia-500 animate-pulse w-full" />
          </div>
        )}
        <div>
          <h1 className="text-xl font-bold text-brand flex items-center gap-2">
            <span>👯</span>
            <span>쌍둥이·유사 문제 확인 및 3단계 검수</span>
          </h1>
          <p className="text-xs font-bold text-slate-500 mt-0.5">
            강제 매칭된 타 교재 문항은 제외하고, 좌측 교재를 출처로 <strong>직접 잘라 넣었거나 AI가 생성한</strong> 쌍둥이·유사 문항만 나란히 대조·검수합니다.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          <button
            type="button"
            disabled={isRefreshingMath}
            onClick={() => void handleForceMathRefresh()}
            title="화면의 깨진 LaTeX 수식을 초기화하고 다시 깔끔하게 렌더링합니다."
            className="px-3 py-1.5 rounded-xl text-xs font-bold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 transition-colors flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
          >
            <span className={isRefreshingMath ? "animate-spin" : ""}>🔄</span>
            <span>{isRefreshingMath ? "수식 복구 중..." : "수식 깨짐 해결"}</span>
          </button>
          {actorName && (
            <span className="px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-50 text-emerald-800 border border-emerald-200">
              👤 검수자: <strong>{actorName}</strong>
            </span>
          )}
          <Link
            href="/recent-questions"
            className="px-3 py-1.5 rounded-xl text-xs font-bold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 transition-colors"
          >
            🆕 신규 생성·추가 문항 ↗
          </Link>
          <Link
            href="/taxonomy-editor"
            className="px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-200 transition-colors"
          >
            ⚙️ 문제 교정·유사 생성기로 이동 ↗
          </Link>
        </div>
      </div>

      {/* 교재 선택 패널 */}
      <div className="bg-white px-5 py-3 border border-slate-200 rounded-xl flex flex-col gap-2 mb-2.5 shrink-0 shadow-2xs">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2">
          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[11px] font-bold text-slate-400 mr-1">학년 빠른필터:</span>
            {[
              { id: "ALL", label: "전체" },
              { id: "초1", label: "초1" },
              { id: "초2", label: "초2" },
              { id: "초3", label: "초3" },
              { id: "초4", label: "초4" },
              { id: "초5", label: "초5" },
              { id: "초6", label: "초6" },
              { id: "중1", label: "중1" },
              { id: "중2", label: "중2" },
              { id: "중3", label: "중3" },
              { id: "고등", label: "고등" },
              { id: "기타", label: "기타" },
              { id: "TEST", label: "테스트" },
            ].map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => {
                  setGradeFilter(g.id);
                  setPickerLimit(500);
                  setIsBookPickerOpen(true);
                }}
                className={`px-2 py-0.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                  gradeFilter === g.id
                    ? "bg-brand text-white shadow-2xs"
                    : g.id === "TEST"
                      ? "bg-indigo-50 text-indigo-700 border border-indigo-200 hover:bg-indigo-100"
                      : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {g.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-1">
            <span className="text-[11px] font-bold text-slate-400 mr-1">교재 유형:</span>
            {[
              { id: "ALL", label: "전체 원본교재" },
              { id: "MAIN", label: "📘 본교재/워크북/추가" },
              { id: "WEEKLY_TEST", label: "📝 주간테스트" },
              { id: "REGULAR_EVAL", label: "📅 정기평가" },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => {
                  setTypeFilter(t.id);
                  setPickerLimit(500);
                  setIsBookPickerOpen(true);
                }}
                className={`px-2.5 py-0.5 rounded-md text-xs font-bold transition-all cursor-pointer ${
                  typeFilter === t.id
                    ? "bg-indigo-600 text-white shadow-2xs"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {recentBooks.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar">
            <span className="text-[11px] font-bold text-slate-400 shrink-0">🕒 최근 교재:</span>
            {recentBooks.map((rb) => (
              <button
                key={rb}
                type="button"
                onClick={() => handleSelectBookFast(rb, true)}
                className={`px-2.5 py-0.5 rounded-full text-xs font-bold border transition-all shrink-0 max-w-[240px] truncate cursor-pointer ${
                  selectedBook === rb
                    ? "bg-blue-50 border-brand text-brand shadow-2xs"
                    : "bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100"
                }`}
              >
                {rb}
              </button>
            ))}
          </div>
        )}

        <div className="flex items-center gap-2.5">
          <div className="relative w-60 shrink-0">
            <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-slate-400">🔍</span>
            <input
              type="text"
              placeholder="출처 교재 키워드 검색..."
              value={bookFilter}
              onChange={(e) => {
                setBookFilter(e.target.value);
                setPickerLimit(500);
                setIsBookPickerOpen(true);
              }}
              onFocus={() => setIsBookPickerOpen(true)}
              className="w-full pl-8 pr-7 py-1.5 border border-slate-300 rounded-lg text-xs font-bold outline-none focus:ring-2 focus:ring-brand bg-white"
            />
            {bookFilter && (
              <button
                type="button"
                onClick={() => setBookFilter("")}
                className="absolute inset-y-0 right-0 flex items-center pr-2 text-slate-400 hover:text-rose-500 font-bold"
              >
                ✕
              </button>
            )}
          </div>

          <div ref={pickerRef} className="relative flex-1 min-w-0 max-w-xl">
            <button
              type="button"
              onClick={() => {
                setPickerLimit(500);
                setIsBookPickerOpen((v) => !v);
              }}
              className="w-full px-3.5 py-1.5 border border-slate-300 rounded-lg font-bold text-left bg-slate-50 hover:bg-white text-xs shadow-2xs outline-none focus:ring-2 focus:ring-brand flex items-center justify-between gap-2 cursor-pointer"
            >
              <span className={`truncate ${selectedBook ? "text-brand" : "text-slate-500"}`}>
                {selectedBook ||
                  (isWorkbooksLoading && workbooks.length === 0
                    ? "교재 목록을 불러오는 중입니다..."
                    : `검수할 원본(출처) 교재를 선택하세요... (조건 일치: ${filteredWorkbooks.length}건)`)}
              </span>
              <span className="flex items-center gap-1.5 shrink-0">
                <span className="text-[11px] bg-blue-50 text-brand border border-blue-200 px-1.5 py-0.5 rounded font-bold">
                  {filteredWorkbooks.length}건
                </span>
                <span className="text-slate-400 text-xs">{isBookPickerOpen ? "▲" : "▼"}</span>
              </span>
            </button>

            {isBookPickerOpen && (
              <div className="absolute left-0 right-0 top-full mt-1.5 bg-white border border-slate-200 rounded-xl shadow-2xl z-50 overflow-hidden flex flex-col max-h-[360px]">
                <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-bold text-slate-500 shrink-0">
                  <span>
                    조건 일치 교재 <strong className="text-brand">{filteredWorkbooks.length}</strong>건
                    {(gradeFilter !== "ALL" || typeFilter !== "ALL" || bookFilter.trim()) && (
                      <button
                        type="button"
                        onClick={() => {
                          setGradeFilter("ALL");
                          setTypeFilter("ALL");
                          setBookFilter("");
                        }}
                        className="ml-2 text-rose-500 hover:underline cursor-pointer"
                      >
                        필터 초기화
                      </button>
                    )}
                  </span>
                  <label className="flex items-center gap-1.5 cursor-pointer select-none text-slate-600">
                    <input
                      type="checkbox"
                      checked={autoFetchOnSelect}
                      onChange={(e) => setAutoFetchOnSelect(e.target.checked)}
                      className="w-3.5 h-3.5 accent-brand rounded cursor-pointer"
                    />
                    <span>선택 시 바로 조회</span>
                  </label>
                </div>

                <div className="overflow-y-auto flex-1 divide-y divide-slate-100 custom-scroll">
                  {filteredWorkbooks.length === 0 ? (
                    <div className="py-8 text-center text-slate-400 font-bold text-xs">
                      조건에 맞는 교재가 없습니다.
                    </div>
                  ) : (
                    <>
                      {filteredWorkbooks.slice(0, pickerLimit).map((b) => {
                        const meta = workbookMetaMap[b];
                        const bGrade = detectBookGrade(b);
                        return (
                          <button
                            key={b}
                            type="button"
                            onClick={() => handleSelectBookFast(b, autoFetchOnSelect)}
                            className={`w-full px-3.5 py-2 text-left text-xs font-bold flex items-center justify-between gap-2 transition-colors cursor-pointer ${
                              selectedBook === b
                                ? "bg-blue-50 text-brand"
                                : "hover:bg-slate-50 text-slate-700"
                            }`}
                          >
                            <span className="truncate">{b}</span>
                            <span className="flex items-center gap-1 shrink-0">
                              {meta && meta.count > 0 && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-500 border border-slate-200">
                                  {meta.count}문항
                                </span>
                              )}
                              {bGrade !== "기타" && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                                  {bGrade}
                                </span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                      {filteredWorkbooks.length > pickerLimit && (
                        <button
                          type="button"
                          onClick={() => setPickerLimit((prev) => prev + 150)}
                          className="w-full py-2 text-center text-xs font-bold text-brand bg-blue-50/60 hover:bg-blue-100/70 cursor-pointer"
                        >
                          👇 교재 더보기 ({filteredWorkbooks.length - pickerLimit}건 남음)
                        </button>
                      )}
                    </>
                  )}
                </div>
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={() => void loadWorkbooks(true)}
            disabled={isWorkbooksLoading}
            className="px-3 py-1.5 bg-white hover:bg-slate-100 text-slate-600 font-bold rounded-lg border border-slate-300 text-xs shrink-0 disabled:opacity-50 cursor-pointer"
          >
            {isWorkbooksLoading ? "🔄 스캔중..." : "🔄 목록 갱신"}
          </button>

          <button
            type="button"
            disabled={!selectedBook || isFetchingBook}
            onClick={() => {
              if (selectedBook) recordRecentBook(selectedBook);
              void fetchBookWithTwins();
            }}
            className="px-5 py-1.5 bg-brand hover:bg-blue-900 disabled:opacity-50 text-white font-bold rounded-lg text-xs shrink-0 shadow-2xs flex items-center gap-1.5 cursor-pointer"
          >
            {isFetchingBook ? (
              <>
                <span className="w-3 h-3 border-2 border-white border-t-transparent rounded-full animate-spin" />
                <span>조회 중...</span>
              </>
            ) : (
              "조회하기"
            )}
          </button>
        </div>
      </div>

      {/* 제작 방식 필터 (AI 생성 / 직접 잘라 넣음) + 검수 단계 필터 바 */}
      {hasLoadedBookOnce && selectedBook && (
        <div className="bg-white px-5 py-2.5 border border-slate-200 rounded-xl flex flex-wrap items-center justify-between gap-2 mb-2.5 shrink-0 shadow-2xs">
          <div className="flex flex-wrap items-center gap-1.5">
            {/* 제작 방식 필터 그룹 */}
            <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 mr-1">
              {[
                {
                  id: "ALL" as OriginMethodFilter,
                  label: `직접+AI 전체 (${stats.allTotal})`,
                },
                {
                  id: "MANUAL_CROP" as OriginMethodFilter,
                  label: `✂️ 직접 잘라 넣음 (${stats.allManualTotal})`,
                },
                {
                  id: "AI" as OriginMethodFilter,
                  label: `🤖 AI 생성 (${stats.allAiTotal})`,
                },
              ].map((om) => (
                <button
                  key={om.id}
                  type="button"
                  onClick={() => {
                    setOriginFilter(om.id);
                    setVisibleRowLimit(50);
                  }}
                  className={`px-2.5 py-1 rounded-md text-xs font-bold transition-all cursor-pointer ${
                    originFilter === om.id
                      ? "bg-white text-brand shadow-2xs"
                      : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  {om.label}
                </button>
              ))}
            </div>

            {[
              { id: "ALL" as ReviewRowFilter, label: `전체 원본 (${stats.sourceTotal})` },
              {
                id: "HAS_TWINS" as ReviewRowFilter,
                label: `파생 있음 (${stats.sourcesWithTwins})`,
              },
              {
                id: "NO_TWINS" as ReviewRowFilter,
                label: `파생 없음 (${stats.sourcesWithoutTwins})`,
              },
              {
                id: "UNVERIFIED" as ReviewRowFilter,
                label: `미검수 (${stats.stage0})`,
              },
              {
                id: "SYSTEM_ONLY" as ReviewRowFilter,
                label: `1차:시스템 (${stats.stage1System})`,
              },
              {
                id: "STAGE2_DONE" as ReviewRowFilter,
                label: `2차 완료 (${stats.stage2})`,
              },
              {
                id: "STAGE3_DONE" as ReviewRowFilter,
                label: `🏅 3차 완료 (${stats.stage3})`,
              },
            ].map((f) => (
              <button
                key={f.id}
                type="button"
                onClick={() => {
                  setRowFilter(f.id);
                  setVisibleRowLimit(50);
                }}
                className={`px-2.5 py-1 rounded-lg text-xs font-bold border transition-all cursor-pointer ${
                  rowFilter === f.id
                    ? "bg-brand text-white border-brand shadow-2xs"
                    : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
                }`}
              >
                {f.label}
              </button>
            ))}
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <span className="text-[11px] font-bold text-slate-500 bg-slate-50 px-2.5 py-1 rounded-lg border border-slate-200">
              쌍둥이 <strong className="text-rose-600">{stats.twinKindCount}</strong> · 유사{" "}
              <strong className="text-indigo-600">{stats.similarKindCount}</strong> · 1차(실명){" "}
              <strong className="text-emerald-700">{stats.stage1Human}</strong>
            </span>

            <input
              type="text"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setVisibleRowLimit(50);
              }}
              placeholder="문제·번호·정답·검수자 검색..."
              className="w-44 px-2.5 py-1 border border-slate-300 rounded-lg text-xs font-bold outline-none focus:ring-2 focus:ring-brand bg-white"
            />

            <label className="flex items-center gap-1 text-xs font-bold text-slate-600 cursor-pointer select-none px-2 py-1 rounded-lg bg-slate-50 border border-slate-200">
              <input
                type="checkbox"
                checked={showAnswers}
                onChange={(e) => setShowAnswers(e.target.checked)}
                className="w-3.5 h-3.5 accent-brand rounded"
              />
              <span>정답</span>
            </label>

            <label className="flex items-center gap-1 text-xs font-bold text-slate-600 cursor-pointer select-none px-2 py-1 rounded-lg bg-slate-50 border border-slate-200">
              <input
                type="checkbox"
                checked={twoColTwins}
                onChange={(e) => setTwoColTwins(e.target.checked)}
                className="w-3.5 h-3.5 accent-brand rounded"
              />
              <span>우측 2열</span>
            </label>

            <button
              type="button"
              disabled={isRefreshingMath}
              onClick={() => void handleForceMathRefresh()}
              title="수식이 깨지거나 원문($...$)으로 보일 때 클릭하면 즉시 다시 렌더링합니다."
              className="px-2.5 py-1 rounded-lg text-xs font-bold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 flex items-center gap-1 cursor-pointer disabled:opacity-50"
            >
              <span className={isRefreshingMath ? "animate-spin" : ""}>🔄</span>
              <span>수식 새로고침</span>
            </button>
          </div>
        </div>
      )}

      {/* 메인 좌·우 나란히 비교 & 검수 리스트 영역 */}
      <div
        ref={reviewContainerRef}
        className="flex-1 bg-white border border-slate-200 rounded-2xl shadow-2xs flex flex-col overflow-hidden"
      >
        {isFetchingBook ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-3 p-10 text-slate-600 font-bold">
            <div className="w-11 h-11 border-4 border-brand border-t-transparent rounded-full animate-spin" />
            <p className="text-sm">
              &lsquo;{selectedBook}&rsquo; 원본 문항과 직접 잘라 넣었거나 AI가 생성한 쌍둥이·유사 문항을 매칭하고 있습니다...
            </p>
          </div>
        ) : !hasLoadedBookOnce || !selectedBook ? (
          <div className="flex-1 flex flex-col items-center justify-center gap-2 p-10 text-slate-400 font-bold">
            <span className="text-4xl mb-1">📚</span>
            <p className="text-sm text-slate-600">
              상단에서 원본(출처) 교재를 선택하면 좌측에 교재 문항이, 우측에 직접 잘라 넣거나 AI가 생성한 쌍둥이·유사 문항이 나란히 표시됩니다.
            </p>
            <p className="text-xs text-slate-400">
              과거 매핑 툴에서 타 교재 문제를 강제 연결한 문항과 단순 분류(depth8/depth6) 일치 문항은 자동으로 제외됩니다.
            </p>
          </div>
        ) : (
          <>
            {/* 고정 2열 컬럼 헤더 */}
            <div className="grid grid-cols-1 lg:grid-cols-12 border-b border-slate-200 bg-slate-100/90 text-xs font-bold text-slate-700 shrink-0">
              <div className="lg:col-span-5 px-5 py-2.5 border-b lg:border-b-0 lg:border-r border-slate-200 flex items-center justify-between">
                <span className="truncate">
                  📘 좌측: 원본 교재 문항 ({selectedBook})
                </span>
                <span className="text-[11px] text-slate-500 shrink-0 ml-2">
                  표시 {filteredRows.length} / 전체 {sourceQuestions.length}문항
                </span>
              </div>
              <div className="lg:col-span-7 px-5 py-2.5 flex items-center justify-between">
                <span>
                  👯 우측: 직접 잘라 넣었거나 AI가 생성한 쌍둥이 · 유사 문항 (편집 &amp; 1~3차 검수)
                </span>
                {visibleUnmatchedTwins.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowUnmatchedSection((v) => !v)}
                    className="text-[11px] px-2 py-0.5 rounded bg-amber-100 text-amber-800 border border-amber-300 hover:bg-amber-200 cursor-pointer"
                  >
                    ⚠️ 원본 번호 미매칭 파생 {visibleUnmatchedTwins.length}건{" "}
                    {showUnmatchedSection ? "접기" : "하단 보기"}
                  </button>
                )}
              </div>
            </div>

            {/* 스크롤 가능한 좌·우 대조 행 리스트 */}
            <div className="flex-1 overflow-y-auto custom-scroll divide-y divide-slate-200">
              {filteredRows.length === 0 ? (
                <div className="py-16 text-center text-slate-400 font-bold text-sm">
                  현재 필터 조건에 해당하는 문항이 없습니다.
                </div>
              ) : (
                <>
                  {visibleRows.map((sq, idx) => {
                    const srcId = String(sq.question_id);
                    const myTwins = filterTwinsByOrigin(twinsBySourceId[srcId] || []);
                    const pageStr =
                      sq._tq_page_number ?? sq.final_printed_page ?? sq.detected_page_num ?? "?";
                    const qNumStr = formatQNum(
                      sq._tq_question_number ?? sq.question_number,
                      sq._tq_sub_num ?? sq.sub_num
                    );
                    const isEditingSource = editForm?.questionId === srcId;
                    const isCreatingForThis = manualCreateForm?.sourceQuestionId === srcId;

                    return (
                      <div
                        key={srcId}
                        className="grid grid-cols-1 lg:grid-cols-12 hover:bg-slate-50/40 transition-colors"
                      >
                        {/* 좌측: 원본 교재 문항 */}
                        <div className="lg:col-span-5 p-4 lg:border-r border-slate-200 flex flex-col">
                          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-[11px] font-bold text-slate-400 mr-0.5">
                                #{idx + 1}
                              </span>
                              <span className="px-2.5 py-0.5 rounded-md bg-brand text-white text-xs font-bold">
                                p.{pageStr} · {qNumStr}번
                              </span>
                              {sq.difficulty && (
                                <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200 text-[11px] font-bold">
                                  {sq.difficulty}
                                </span>
                              )}
                              {sq.taxonomy_name && (
                                <span
                                  className="text-[11px] font-semibold text-slate-500 truncate max-w-[160px]"
                                  title={String(sq.taxonomy_name)}
                                >
                                  {sq.taxonomy_name}
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-1 shrink-0">
                              <span
                                className={`px-2 py-0.5 rounded-full text-[11px] font-bold border ${
                                  myTwins.length > 0
                                    ? "bg-indigo-50 text-indigo-700 border-indigo-200"
                                    : "bg-slate-50 text-slate-400 border-slate-200"
                                }`}
                              >
                                파생 {myTwins.length}개
                              </span>
                              {canEdit && !isCreatingForThis && (
                                <button
                                  type="button"
                                  onClick={() => startManualCreate(sq)}
                                  title="이 원본 문항을 출처로 하는 새 쌍둥이/유사 문제를 직접 잘라 넣습니다."
                                  className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 cursor-pointer"
                                >
                                  ✂️ 직접 잘라 넣기
                                </button>
                              )}
                              {canEdit && !isEditingSource && (
                                <button
                                  type="button"
                                  onClick={() => startSimpleEdit(sq, true)}
                                  title="원본 문항의 오탈자나 이미지를 간편 수정합니다."
                                  className="px-2 py-0.5 rounded-md text-[11px] font-bold bg-white hover:bg-slate-100 text-slate-500 hover:text-slate-700 border border-slate-200 cursor-pointer"
                                >
                                  ✏️ 원본 수정
                                </button>
                              )}
                            </div>
                          </div>

                          {renderQuestionContentArea(sq, true)}
                        </div>

                        {/* 우측: 직접 잘라 넣었거나 AI가 생성한 쌍둥이·유사 문항들 */}
                        <div className="lg:col-span-7 p-4 bg-slate-50/35 flex flex-col gap-3 justify-start">
                          {isCreatingForThis && renderManualCreateCard()}

                          {myTwins.length === 0 && !isCreatingForThis ? (
                            <div className="h-full min-h-[96px] rounded-xl border border-dashed border-slate-200 bg-white/60 flex items-center justify-center gap-3 text-xs font-bold text-slate-400 px-4 py-6">
                              <span>이 문항을 출처로 직접 잘라 넣거나 AI가 생성한 파생 문항이 없습니다.</span>
                              {canEdit && (
                                <button
                                  type="button"
                                  onClick={() => startManualCreate(sq)}
                                  className="px-2.5 py-1 rounded-lg bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 text-[11px] font-bold cursor-pointer shrink-0"
                                >
                                  ✂️ 직접 잘라 넣기
                                </button>
                              )}
                            </div>
                          ) : (
                            myTwins.length > 0 && (
                              <div
                                className={`grid gap-3 ${
                                  twoColTwins && myTwins.length > 1
                                    ? "grid-cols-1 xl:grid-cols-2"
                                    : "grid-cols-1"
                                }`}
                              >
                                {myTwins.map((twin) => renderTwinCard(twin))}
                              </div>
                            )
                          )}
                        </div>
                      </div>
                    );
                  })}

                  {visibleRows.length < filteredRows.length && (
                    <div ref={sentinelRef} className="py-4 px-6 bg-slate-50 flex items-center justify-center gap-3">
                      <button
                        type="button"
                        onClick={() => setVisibleRowLimit((prev) => prev + 60)}
                        className="px-4 py-2 rounded-xl bg-white hover:bg-blue-50 text-brand border border-blue-200 text-xs font-bold shadow-2xs cursor-pointer"
                      >
                        👇 다음 문항 더보기 ({filteredRows.length - visibleRows.length}문항 남음)
                      </button>
                      <button
                        type="button"
                        onClick={() => setVisibleRowLimit(filteredRows.length)}
                        className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-600 text-xs font-bold cursor-pointer"
                      >
                        전체 한 번에 펼치기
                      </button>
                    </div>
                  )}
                </>
              )}

              {visibleUnmatchedTwins.length > 0 && (
                <div className="p-5 bg-amber-50/40 border-t-2 border-amber-200">
                  <div className="flex items-center justify-between mb-3">
                    <div>
                      <h3 className="text-sm font-bold text-amber-900">
                        ⚠️ 출처 교재는 &lsquo;{selectedBook}&rsquo;이나 좌측 현재 문항 번호와 직접 연결되지 않은 파생 문항 ({visibleUnmatchedTwins.length}건)
                      </h3>
                      <p className="text-xs text-amber-700 font-medium mt-0.5">
                        원본 문항이 삭제·번호 변경된 경우에도 누락 없이 검수 및 편집하실 수 있습니다.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => setShowUnmatchedSection((v) => !v)}
                      className="px-3 py-1.5 rounded-lg bg-white border border-amber-300 text-amber-800 text-xs font-bold cursor-pointer"
                    >
                      {showUnmatchedSection ? "목록 접기 ▲" : "목록 펼치기 ▼"}
                    </button>
                  </div>
                  {showUnmatchedSection && (
                    <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
                      {visibleUnmatchedTwins.map((ut) => renderTwinCard(ut))}
                    </div>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
