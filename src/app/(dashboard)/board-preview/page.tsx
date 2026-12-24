"use client";

// src/app/(dashboard)/board-preview/page.tsx
// 전자칠판(16:9 가로 화면) 상하 2~3분할 뷰어 및 실시간 교정 워크스페이스

import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { getCleanUrl } from "@/utils/examRenderUtils";
import { ensureAdminMathJaxLoaded, typesetAdminMathInElement } from "@/lib/mathJaxFontConfig";
import BoardPreviewBookSelector from "@/components/board-preview/BoardPreviewBookSelector";

import {
  type SplitMode,
  type SeriesThemeKey,
  type ConceptViewMode,
  type InkTool,
  type MarkState,
  type PreviewProblem,
  type PreviewNonProblem,
  type NpCategoryKey,
  type NpVisibilityMap,
  type LogicalUnit,
  type LandscapeSlide,
  type StrokePath,
  DEFAULT_NP_VISIBILITY,
  NP_VISIBILITY_META,
  NP_VISIBILITY_STORAGE_KEY,
  classifyNonProblemCategory,
  SERIES_THEMES,
  detectSeriesTheme,
  NP_TYPE_LABEL,
  DEMO_STUDENTS,
  MARK_CYCLE,
  authHeaders,
  normalizeImageScaleKey,
  DEFAULT_BOARD_IMG_SCALE,
  type BoardImageScaleContextValue,
  type ProbFormState,
  BoardImageScaleContext,
  hasHideBadgeTag,
  hasHideSubNumTag,
  isAutoConceptCheckBadgeTarget,
  resolveEffectiveCheckboxBadge,
  stripNumberVisibilityTags,
  applyNumberVisibilityTags,
} from "./_lib/typesAndThemes";
import {
  CIRCLED_NUMS,
  replaceConvertibleSmallBlanksWithBig,
  hasConvertibleSmallBlanks,
  extractRecoverableStrippedVisualText,
  renderBoardMathHtml,
} from "./_lib/boardMathHtml";
import {
  extractLeadingSubTopicHeader,
  normalizeStemForComparison,
  isHoistableCommonQuestion2Prefix,
  extractMemberOwnTextAfterCommonStem,
  buildCombinedMemberQuestion,
  splitCommonStemAndSubPrompts,
  sortClientPreviewProblems,
  isVisibleBoardNonProblem,
  isNumberedSubTopicText,
  splitLeadingHangMarker,
  shouldPlaceQuestion2BetweenImages,
  shouldPlaceDualImagesHorizontally,
  getDualImagesGapPx,
  unitToItemKeys,
  buildLandscapeSlidesForPage,
} from "./_lib/boardSlideBuilder";
import { SmartCropImg } from "./_components/SmartCropImg";
import { PreviewMathHtml } from "./_components/PreviewMathHtml";
import { PdfRetargetCropPanel, ensurePdfJs3Loaded } from "./_components/PdfRetargetCropPanel";
import { normalizeLogicaSvgTypographyAndStyle } from "@/lib/logicaPublisherImageStyle";
import { QuickNumEditorBar } from "./_components/QuickNumEditorBar";
import { ImageTransferBar } from "./_components/ImageTransferBar";
import { BoardTopControls } from "./_components/BoardTopControls";
import { BoardStageHeader } from "./_components/BoardStageHeader";
import { BoardSlideStageBody } from "./_components/BoardSlideStageBody";
import { TwinAndGradingOverlays } from "./_components/TwinAndGradingOverlays";
import { BoardFloatingFooter } from "./_components/BoardFloatingFooter";
import { ProblemEditModal } from "./_components/ProblemEditModal";
import { NonProblemEditModal } from "./_components/NonProblemEditModal";

function BoardPreviewInner() {
  const searchParams = useSearchParams();
  const initBookId = searchParams.get("book_id") || "";
  const initBookName = searchParams.get("book_name") || "";
  const initBatchId = searchParams.get("batch_id") || "";

  const [books, setBooks] = useState<any[]>([]);
  const [batches, setBatches] = useState<any[]>([]);
  const [selectedSourceKey, setSelectedSourceKey] = useState<string>("");
  const [sourceMeta, setSourceMeta] = useState<Record<string, any> | null>(null);
  const [problems, setProblems] = useState<PreviewProblem[]>([]);
  const [nonProblems, setNonProblems] = useState<PreviewNonProblem[]>([]);
  const [twinsByParent, setTwinsByParent] = useState<Record<string, any[]>>({});
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");

  // 뷰어 상태 (모든 이미지 기본 출력 크기는 원본 기준 80% = 0.8)
  const [selectedPage, setSelectedPage] = useState<number>(0);
  const [slideCursor, setSlideCursor] = useState<number>(0);
  const [splitMode, setSplitMode] = useState<SplitMode>("auto_band");
  const [imgScale, setImgScale] = useState<number>(DEFAULT_BOARD_IMG_SCALE);
  const [themeKey, setThemeKey] = useState<SeriesThemeKey>("PRO");
  const [conceptViewMode, setConceptViewMode] = useState<ConceptViewMode>("card_image");
  const [showAnswers, setShowAnswers] = useState<boolean>(false);
  const [npVisibility, setNpVisibility] = useState<NpVisibilityMap>(DEFAULT_NP_VISIBILITY);
  const [cutProblems, setCutProblems] = useState<PreviewProblem[]>([]);
  const [slidePlansByPage, setSlidePlansByPage] = useState<Record<string, string[][]>>({});
  const [imageScales, setImageScales] = useState<Record<string, number>>({});
  const [itemGaps, setItemGaps] = useState<Record<string, number>>({});
  const [gapDragPreview, setGapDragPreview] = useState<{ key: string; px: number } | null>(null);
  const [slidePlanSaving, setSlidePlanSaving] = useState<boolean>(false);
  const [qCutDrawerOpen, setQCutDrawerOpen] = useState<boolean>(false);
  const [hiddenDrawerOpen, setHiddenDrawerOpen] = useState<boolean>(false);
  const [actionBusy, setActionBusy] = useState<boolean>(false);
  const [pageJumpInput, setPageJumpInput] = useState<string>("");
  const [pagePickerOpen, setPagePickerOpen] = useState<"header" | "footer" | null>(null);

  // B2B 좌상단 추가 문제(쌍둥이/유사) 패널 & 즉시 AI 생성 오버레이
  const [qMenuOpen, setQMenuOpen] = useState(false);
  const [activeMenuProb, setActiveMenuProb] = useState<PreviewProblem | null>(null);
  const [projectedTwin, setProjectedTwin] = useState<Record<string, any> | null>(null);
  const [aiTwinBusy, setAiTwinBusy] = useState(false);
  const [aiTwinType, setAiTwinType] = useState<"TWIN" | "SIMILAR">("TWIN");
  const [aiTwinDiff, setAiTwinDiff] = useState<"하" | "중" | "상">("중");

  // 우측 간단 학생 실시간 채점 드로어
  const [studentDrawerOpen, setStudentDrawerOpen] = useState(false);
  const [grades, setGrades] = useState<Record<string, MarkState>>({});

  // 전자칠판 화면 내 즉시 문항·비문항 수정 모달 상태
  const [editingProb, setEditingProb] = useState<PreviewProblem | null>(null);
  const [probForm, setProbForm] = useState<ProbFormState>({
    page_number: "",
    question_number: "",
    sub_num: "",
    hide_badge: false,
    checkbox_badge: false,
    hide_sub_num: false,
    inquiry_lead: "",
    common_stem: "",
    question: "",
    question_2: "",
    answer: "",
    explanation: "",
    difficulty: "중",
    visual_desc: "",
    image_url: "",
    image_2_url: "",
    image_box: null,
    image_2_box: null,
  });
  const [editingLinkedGoalNps, setEditingLinkedGoalNps] = useState<PreviewNonProblem[]>([]);
  const [showInquiryLeadField, setShowInquiryLeadField] = useState<boolean>(false);
  const [editingCommonStemGroup, setEditingCommonStemGroup] = useState<{
    pageNumber: number;
    questionNumber: string;
    initialCommonStem: string;
    memberCount: number;
    memberOwnById: Record<string, { subTopic: string | null; ownText: string }>;
  } | null>(null);
  const [pdfRetargetSlot, setPdfRetargetSlot] = useState<"" | "img1" | "img2">("");
  const [editingNp, setEditingNp] = useState<PreviewNonProblem | null>(null);
  const [npPdfRetargetOpen, setNpPdfRetargetOpen] = useState<boolean>(false);
  const [npForm, setNpForm] = useState<{
    block_type: string;
    page_number: string;
    sort_order: string;
    title: string;
    content: string;
    card_image_url: string;
    image_box: Record<string, any> | null;
  }>({
    block_type: "CONCEPT_NOTE",
    page_number: "",
    sort_order: "",
    title: "",
    content: "",
    card_image_url: "",
    image_box: null,
  });
  const [mergingNpId, setMergingNpId] = useState<string>("");
  const [mergeTargetQid, setMergeTargetQid] = useState<string>("");
  const [mergeFormat, setMergeFormat] = useState<"example_line" | "plain_q2" | "image_2">("example_line");
  const [movingImgState, setMovingImgState] = useState<{
    sourceQid: string;
    sourceSlot: "img1" | "img2";
    targetPage: number;
    targetQid: string;
    targetSlot: "img1" | "shared_main" | "img2" | "auto";
    mode: "move" | "swap" | "copy";
    inModal?: boolean;
    fromSharedArea?: boolean;
  } | null>(null);
  const [lastImgTransferNotice, setLastImgTransferNotice] = useState<{
    message: string;
    targetPage: number;
  } | null>(null);
  const [quickNumEditState, setQuickNumEditState] = useState<{
    targetQid: string;
    scope: "header" | "sub";
    groupQids: string[];
    page_number: string;
    question_number: string;
    sub_num: string;
    bundleQids: string[];
    syncMarkerInText: boolean;
  } | null>(null);
  const [editSaving, setEditSaving] = useState(false);
  const [editUploadingSlot, setEditUploadingSlot] = useState<
    "" | "img1" | "img2" | "np" | "inline_q1" | "inline_q2" | "inline_cs"
  >("");

  // 슬라이드 위 판서 캔버스
  const [inkTool, setInkTool] = useState<InkTool>("pointer");
  const [inkColor, setInkColor] = useState<string>("#ef4444");
  const [strokesBySlide, setStrokesBySlide] = useState<Record<string, StrokePath[]>>({});
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const drawingRef = useRef<StrokePath | null>(null);
  const mathJaxLoadedRef = useRef(false);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      const saved = localStorage.getItem(NP_VISIBILITY_STORAGE_KEY);
      if (saved) {
        const parsed = JSON.parse(saved);
        if (parsed && typeof parsed === "object") {
          // 핵심 수업 카드인 개념 노트(CONCEPT_NOTE)와 도전 힌트(CHALLENGE_HINT)는 이전 세션 테스트로 꺼둔 값이 남아
          // 새 교재에서 개념 노트가 누락된 것처럼 보이는 현상을 막기 위해 진입 시 항상 기본 ON으로 복원
          setNpVisibility((prev) => ({
            ...prev,
            ...parsed,
            CONCEPT_NOTE: true,
            CHALLENGE_HINT: true,
          }));
        }
      }
    } catch {
      /* ignore */
    }
    void ensureAdminMathJaxLoaded();
  }, []);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/board-preview?mode=list", { headers: await authHeaders() });
        const json = await res.json();
        if (cancelled || !res.ok || !json?.success) return;
        const bks = json.books || [];
        const bts = json.batches || [];
        setBooks(bks);
        setBatches(bts);

        if (initBatchId) {
          const matchedBatch = bts.find((x: any) => String(x?.batch_id) === initBatchId);
          if (
            matchedBatch?.status === "APPLIED" &&
            matchedBatch?.target_book_id &&
            bks.some((bk: any) => String(bk?.book_id) === String(matchedBatch.target_book_id))
          ) {
            setSelectedSourceKey(`book:${matchedBatch.target_book_id}`);
          } else {
            setSelectedSourceKey(`batch:${initBatchId}`);
          }
        } else if (initBookId) {
          setSelectedSourceKey(`book:${initBookId}`);
        } else if (initBookName) {
          setSelectedSourceKey(`name:${initBookName}`);
        } else if (bks.length > 0) {
          // 기본 소스는 DB 적재 교재(question_db + textbook_question)를 우선 선택하여 /taxonomy-editor 수정사항이 즉시 반영되도록 함
          const first = bks[0];
          setSelectedSourceKey(first.book_id ? `book:${first.book_id}` : `name:${first.title}`);
        } else if (bts.length > 0) {
          setSelectedSourceKey(`batch:${bts[0].batch_id}`);
        }
      } catch (e: any) {
        if (!cancelled) setErrorMsg(e?.message || "목록 로드 실패");
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [initBatchId, initBookId, initBookName]);

  const loadSourceData = useCallback(async (srcKey: string, preservePosition = false) => {
    if (!srcKey) return;
    setLoading(true);
    setErrorMsg("");
    setProjectedTwin(null);
    setQMenuOpen(false);
    setActiveMenuProb(null);
    setQuickNumEditState(null);
    try {
      let qs = "";
      if (srcKey.startsWith("batch:")) qs = `batch_id=${encodeURIComponent(srcKey.slice(6))}`;
      else if (srcKey.startsWith("book:")) qs = `book_id=${encodeURIComponent(srcKey.slice(5))}`;
      else if (srcKey.startsWith("name:")) qs = `book_name=${encodeURIComponent(srcKey.slice(5))}`;

      const res = await fetch(`/api/board-preview?${qs}`, { headers: await authHeaders() });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        setErrorMsg(json?.error || `데이터 조회 실패 (${res.status})`);
        setProblems([]);
        setNonProblems([]);
        return;
      }

      const probs: PreviewProblem[] = json.problems || [];
      const cuts: PreviewProblem[] = json.cut_problems || [];
      const nps: PreviewNonProblem[] = json.non_problems || [];
      setSourceMeta(json.source_meta || null);
      setProblems(probs);
      setCutProblems(cuts);
      setNonProblems(nps);
      setTwinsByParent(json.twins_by_parent || {});
      setSlidePlansByPage(json.slide_plans && typeof json.slide_plans === "object" ? json.slide_plans : {});
      setImageScales(json.image_scales && typeof json.image_scales === "object" ? json.image_scales : {});
      setItemGaps(json.item_gaps && typeof json.item_gaps === "object" ? json.item_gaps : {});

      setThemeKey((prev) =>
        prev === "CHALK_DARK"
          ? prev
          : detectSeriesTheme(json.source_meta?.title, json.source_meta?.canonical_key)
      );

      const visibleNps = nps.filter((n) => !n.is_hidden);
      const allPages = Array.from(
        new Set([...probs.map((p) => p.page_number), ...visibleNps.map((n) => n.page_number)].filter((n) => n > 0))
      ).sort((a, b) => a - b);
      if (!preservePosition) {
        setSelectedPage(allPages[0] || 1);
        setSlideCursor(0);
      } else {
        setSelectedPage((prev) => (allPages.includes(prev) ? prev : allPages[0] || 1));
      }
    } catch (e: any) {
      setErrorMsg(e?.message || "교재 데이터를 불러오지 못했습니다.");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (selectedSourceKey) loadSourceData(selectedSourceKey);
  }, [selectedSourceKey, loadSourceData]);

  // 초안 교재 반영(PROCESSING) 진행 중에 열었을 경우 2.5초 간격으로 완료될 때까지 현재 쪽을 유지하며 자동 갱신
  useEffect(() => {
    if (!sourceMeta?.apply_in_progress || !selectedSourceKey || loading) return;
    const timer = window.setTimeout(() => {
      void loadSourceData(selectedSourceKey, true);
    }, 2500);
    return () => window.clearTimeout(timer);
  }, [sourceMeta?.apply_in_progress, selectedSourceKey, loading, loadSourceData]);

  const toggleNpCategory = useCallback((key: NpCategoryKey) => {
    setNpVisibility((prev) => {
      const next = { ...prev, [key]: !prev[key] };
      try {
        localStorage.setItem(NP_VISIBILITY_STORAGE_KEY, JSON.stringify(next));
      } catch {
        /* ignore */
      }
      return next;
    });
  }, []);

  const visibleNonProblems = useMemo(
    () => nonProblems.filter((n) => isVisibleBoardNonProblem(n, npVisibility)),
    [nonProblems, npVisibility]
  );

  const npCategoryCounts = useMemo(() => {
    const map: Record<NpCategoryKey, number> = {
      CONCEPT_NOTE: 0,
      LEARNING_GOAL: 0,
      SUB_TOPIC: 0,
      CHALLENGE_HINT: 0,
      SOLVING_TIP: 0,
      CONCEPT_BUBBLE: 0,
      REFERENCE: 0,
    };
    const subTopics = new Set<string>();
    const proseGoals = new Set<string>();
    for (const np of nonProblems) {
      if (np.is_hidden) continue;
      const cat = classifyNonProblemCategory(np);
      if (cat === "LEARNING_GOAL") {
        const gTxt = String(np.content || "").trim();
        if (gTxt) proseGoals.add(`${np.page_number}:${gTxt}`);
      } else {
        map[cat] = (map[cat] || 0) + 1;
      }
    }
    for (const pr of problems) {
      const lg = String(pr.learning_goal || "").trim();
      const { subTopic } = extractLeadingSubTopicHeader(pr.question || "");
      for (const cand of [lg, subTopic]) {
        if (!cand) continue;
        if (isNumberedSubTopicText(cand)) subTopics.add(`${pr.page_number}:${cand}`);
        else proseGoals.add(`${pr.page_number}:${cand}`);
      }
    }
    map.SUB_TOPIC = subTopics.size;
    map.LEARNING_GOAL = proseGoals.size;
    return map;
  }, [nonProblems, problems]);

  const qProblems = useMemo(
    () => problems.filter((p) => String(p.question_number || "").trim().toUpperCase() === "Q"),
    [problems]
  );

  const individuallyHiddenNps = useMemo(
    () => nonProblems.filter((n) => Boolean(n.is_hidden)),
    [nonProblems]
  );

  const pages = useMemo(() => {
    return Array.from(
      new Set([...problems.map((p) => p.page_number), ...visibleNonProblems.map((n) => n.page_number)].filter((n) => n > 0))
    ).sort((a, b) => a - b);
  }, [problems, visibleNonProblems]);

  const pageItemCounts = useMemo(() => {
    const counts: Record<number, number> = {};
    for (const p of problems) {
      if (p.page_number > 0) counts[p.page_number] = (counts[p.page_number] || 0) + 1;
    }
    for (const n of visibleNonProblems) {
      if (n.page_number > 0) counts[n.page_number] = (counts[n.page_number] || 0) + 1;
    }
    return counts;
  }, [problems, visibleNonProblems]);

  const cutOnlyPages = useMemo(() => {
    const activeSet = new Set(pages);
    return Array.from(
      new Set(
        [...cutProblems.map((p) => p.page_number), ...individuallyHiddenNps.map((n) => n.page_number)].filter(
          (pg) => pg > 0 && !activeSet.has(pg)
        )
      )
    ).sort((a, b) => a - b);
  }, [pages, cutProblems, individuallyHiddenNps]);

  const prevAvailablePage = useMemo(() => {
    for (let i = pages.length - 1; i >= 0; i--) {
      if (pages[i] < selectedPage) return pages[i];
    }
    return null;
  }, [pages, selectedPage]);

  const nextAvailablePage = useMemo(() => {
    for (let i = 0; i < pages.length; i++) {
      if (pages[i] > selectedPage) return pages[i];
    }
    return null;
  }, [pages, selectedPage]);

  // 현재 쪽의 마지막 문항·비문항을 제외(커트)하거나 숨겨서 해당 쪽이 비게 되면 즉시 다음(또는 이전) 유효 쪽으로 자동 이동
  useEffect(() => {
    if (loading || pages.length === 0) return;
    if (selectedPage <= 0 || !pages.includes(selectedPage)) {
      const fallback = pages.find((pg) => pg > selectedPage) ?? pages[pages.length - 1];
      if (fallback && fallback !== selectedPage) {
        setSelectedPage(fallback);
        setSlideCursor(0);
      }
    }
  }, [pages, selectedPage, loading]);

  const jumpToPageNumber = useCallback(
    (rawVal: string | number) => {
      const num = typeof rawVal === "number" ? rawVal : parseInt(String(rawVal).replace(/[^\d]/g, ""), 10);
      if (!Number.isFinite(num) || num <= 0 || pages.length === 0) return;
      const target = pages.includes(num)
        ? num
        : pages.reduce((best, cur) => (Math.abs(cur - num) < Math.abs(best - num) ? cur : best), pages[0]);
      setSelectedPage(target);
      setSlideCursor(0);
      setPagePickerOpen(null);
      setPageJumpInput("");
    },
    [pages]
  );

  const pageProblems = useMemo(
    () => problems.filter((p) => p.page_number === selectedPage),
    [problems, selectedPage]
  );
  const pageNonProblems = useMemo(
    () => visibleNonProblems.filter((n) => n.page_number === selectedPage),
    [visibleNonProblems, selectedPage]
  );
  const pageToggleMutedCoreNps = useMemo(
    () =>
      nonProblems.filter((n) => {
        if (n.is_hidden || n.page_number !== selectedPage) return false;
        const cat = classifyNonProblemCategory(n);
        if (cat !== "CONCEPT_NOTE" && cat !== "CHALLENGE_HINT") return false;
        return !npVisibility[cat];
      }),
    [nonProblems, selectedPage, npVisibility]
  );

  const currentPageCustomPlan = useMemo(
    () => slidePlansByPage[String(selectedPage)] || null,
    [slidePlansByPage, selectedPage]
  );
  const hasCustomSlidePlan = Boolean(currentPageCustomPlan && currentPageCustomPlan.length > 0);

  const slides = useMemo(
    () =>
      buildLandscapeSlidesForPage(
        selectedPage,
        pageProblems,
        pageNonProblems,
        splitMode,
        npVisibility,
        currentPageCustomPlan
      ),
    [selectedPage, pageProblems, pageNonProblems, splitMode, npVisibility, currentPageCustomPlan]
  );

  const safeSlideIdx = Math.min(Math.max(0, slideCursor), Math.max(0, slides.length - 1));
  const currentSlide = slides[safeSlideIdx] || null;
  const currentSlideKey = `${selectedSourceKey}|p${selectedPage}|s${safeSlideIdx}|${splitMode}`;

  const persistPageSlidePlan = useCallback(
    async (pageNum: number, nextGroups: string[][] | null, nextCursor?: number) => {
      if (!pageNum || pageNum <= 0) return;
      const pageKey = String(pageNum);
      setSlidePlansByPage((prev) => {
        const copy = { ...prev };
        if (nextGroups && nextGroups.length > 0) copy[pageKey] = nextGroups;
        else delete copy[pageKey];
        return copy;
      });
      if (typeof nextCursor === "number") {
        setSlideCursor(Math.max(0, nextCursor));
      }
      setSlidePlanSaving(true);
      setErrorMsg("");
      try {
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "save_page_slide_plan",
            book_id: sourceMeta?.book_id || null,
            book_name: sourceMeta?.title || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: pageNum,
            slide_groups: nextGroups,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `구간 구성 저장 실패 (${res.status})`);
        }
      } catch (e: any) {
        setErrorMsg(e?.message || "구간 분할·병합 설정을 저장하지 못했습니다.");
      } finally {
        setSlidePlanSaving(false);
      }
    },
    [sourceMeta]
  );

  const splitSlideBeforeItemKey = useCallback(
    (slideIdx: number, splitBeforeKey: string) => {
      if (!splitBeforeKey || slideIdx < 0 || slideIdx >= slides.length) return;
      const baseGroups = slides.map((sl) => [...sl.itemKeys]);
      const target = baseGroups[slideIdx];
      const pos = target.indexOf(splitBeforeKey);
      if (pos <= 0) return;
      const left = target.slice(0, pos);
      const right = target.slice(pos);
      const nextGroups = [...baseGroups.slice(0, slideIdx), left, right, ...baseGroups.slice(slideIdx + 1)];
      void persistPageSlidePlan(selectedPage, nextGroups, slideIdx);
    },
    [slides, selectedPage, persistPageSlidePlan]
  );

  const mergeAdjacentSlides = useCallback(
    (leftSlideIdx: number) => {
      if (leftSlideIdx < 0 || leftSlideIdx + 1 >= slides.length) return;
      const baseGroups = slides.map((sl) => [...sl.itemKeys]);
      const merged = [...baseGroups[leftSlideIdx], ...baseGroups[leftSlideIdx + 1]];
      const nextGroups = [
        ...baseGroups.slice(0, leftSlideIdx),
        merged,
        ...baseGroups.slice(leftSlideIdx + 2),
      ];
      void persistPageSlidePlan(selectedPage, nextGroups, leftSlideIdx);
    },
    [slides, selectedPage, persistPageSlidePlan]
  );

  const resetCurrentPageSlidePlan = useCallback(() => {
    void persistPageSlidePlan(selectedPage, null, 0);
  }, [selectedPage, persistPageSlidePlan]);

  const commitImageScale = useCallback(
    async (imageKey: string, nextValue: number | null) => {
      if (!imageKey) return;
      setImageScales((prev) => {
        const copy = { ...prev };
        if (nextValue !== null && Number.isFinite(nextValue)) copy[imageKey] = nextValue;
        else delete copy[imageKey];
        return copy;
      });
      try {
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "save_image_scale",
            book_id: sourceMeta?.book_id || null,
            book_name: sourceMeta?.title || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: selectedPage,
            image_key: imageKey,
            scale_value: nextValue,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `이미지 배율 저장 실패 (${res.status})`);
        }
      } catch (e: any) {
        setErrorMsg(e?.message || "이미지 배율을 저장하지 못했습니다.");
      }
    },
    [sourceMeta, selectedPage]
  );

  const imageScaleCtxValue = useMemo<BoardImageScaleContextValue>(
    () => ({
      scales: imageScales,
      interactive: inkTool === "pointer",
      globalScale: imgScale,
      onCommitScale: commitImageScale,
    }),
    [imageScales, inkTool, imgScale, commitImageScale]
  );

  const commitItemGaps = useCallback(
    async (updates: Record<string, number | null>) => {
      const entries = Object.entries(updates).filter(([k]) => Boolean(String(k || "").trim()));
      if (entries.length === 0) return;
      setItemGaps((prev) => {
        const copy = { ...prev };
        for (const [k, v] of entries) {
          if (v !== null && Number.isFinite(v) && v !== 0) copy[k] = v === -1 ? -1 : Math.round(v);
          else delete copy[k];
        }
        return copy;
      });
      try {
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "save_item_gaps",
            book_id: sourceMeta?.book_id || null,
            book_name: sourceMeta?.title || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: selectedPage,
            gap_updates: updates,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || `문제 간격 저장 실패 (${res.status})`);
        }
      } catch (e: any) {
        setErrorMsg(e?.message || "문제 상하 간격을 저장하지 못했습니다.");
      }
    },
    [sourceMeta, selectedPage]
  );

  const slideGapKey = `slide:${selectedPage}:${safeSlideIdx}`;
  const rawSlideGap = itemGaps[slideGapKey] ?? 0;
  const isEvenSlideSpacing = rawSlideGap === -1;
  const baseSlideGapPx = rawSlideGap > 0 ? rawSlideGap : 0;

  const resolveIndivGapPx = useCallback(
    (gapKey: string, stagingId?: number | null): number => {
      if (gapDragPreview && gapDragPreview.key === gapKey) {
        return gapDragPreview.px;
      }
      if (itemGaps[gapKey] !== undefined && itemGaps[gapKey] !== -1) {
        return itemGaps[gapKey];
      }
      if (stagingId) {
        const prefix = gapKey.startsWith("tail:") ? "tail" : "gap";
        const aliasKey = `${prefix}:prob:staging-${stagingId}`;
        if (itemGaps[aliasKey] !== undefined && itemGaps[aliasKey] !== -1) {
          return itemGaps[aliasKey];
        }
      }
      return 0;
    },
    [gapDragPreview, itemGaps]
  );

  const hasProblemUnitsOnSlide = useMemo(
    () => Boolean(currentSlide && currentSlide.units.some((u) => u.kind === "PROB_GROUP")),
    [currentSlide]
  );

  const hasStackedItemsOnSlide = useMemo(
    () =>
      Boolean(
        currentSlide &&
          (currentSlide.units.length >= 2 ||
            currentSlide.units.some((u) => u.kind === "PROB_GROUP" && u.members.length >= 2))
      ),
    [currentSlide]
  );

  const currentSlideBoundaryGapKeys = useMemo(() => {
    if (!currentSlide) return [] as string[];
    const keys: string[] = [];
    currentSlide.units.forEach((u, uIdx) => {
      const fk = unitToItemKeys(u)[0];
      if (uIdx > 0 && fk) keys.push(`gap:${fk}`);
      if (u.kind === "PROB_GROUP") {
        if (u.members.length >= 2) {
          u.members.forEach((m, sIdx) => {
            if (sIdx > 0) {
              keys.push(`gap:prob:${m.prob.question_id}`);
              if (m.prob.staging_id) keys.push(`gap:prob:staging-${m.prob.staging_id}`);
            }
          });
        }
        const lastMember = u.members[u.members.length - 1];
        if (lastMember?.prob) {
          keys.push(`tail:prob:${lastMember.prob.question_id}`);
          if (lastMember.prob.staging_id) keys.push(`tail:prob:staging-${lastMember.prob.staging_id}`);
        }
      }
    });
    return keys;
  }, [currentSlide]);

  const hasAnyCustomGapOnSlide = useMemo(
    () => rawSlideGap !== 0 || currentSlideBoundaryGapKeys.some((gk) => (itemGaps[gk] ?? 0) !== 0),
    [rawSlideGap, currentSlideBoundaryGapKeys, itemGaps]
  );

  const GAP_STEP = 20;
  const snapGapStep = (v: number) => Math.round(v / GAP_STEP) * GAP_STEP;

  const adjustSlideWideGap = useCallback(
    (deltaPx: number) => {
      const startBase = isEvenSlideSpacing ? 60 : snapGapStep(baseSlideGapPx);
      const next = Math.max(0, Math.min(360, snapGapStep(startBase + deltaPx)));
      void commitItemGaps({ [slideGapKey]: next === 0 ? null : next });
    },
    [isEvenSlideSpacing, baseSlideGapPx, commitItemGaps, slideGapKey]
  );

  const toggleEvenSlideSpacing = useCallback(() => {
    void commitItemGaps({ [slideGapKey]: isEvenSlideSpacing ? null : -1 });
  }, [commitItemGaps, slideGapKey, isEvenSlideSpacing]);

  const resetCurrentSlideGaps = useCallback(() => {
    const updates: Record<string, number | null> = { [slideGapKey]: null };
    for (const gk of currentSlideBoundaryGapKeys) {
      updates[gk] = null;
    }
    void commitItemGaps(updates);
  }, [commitItemGaps, slideGapKey, currentSlideBoundaryGapKeys]);

  const startBoundaryGapDrag = useCallback(
    (e: React.PointerEvent, gapKey: string, initialIndivPx: number, effBasePx?: number) => {
      if (inkTool !== "pointer") return;
      e.preventDefault();
      e.stopPropagation();
      const startY = e.clientY;
      const baseSnapped = snapGapStep(effBasePx ?? baseSlideGapPx);
      const initSnapped = snapGapStep(initialIndivPx);
      let latestPx = initSnapped;
      let moved = false;
      setGapDragPreview({ key: gapKey, px: initSnapped });

      const onMove = (ev: PointerEvent) => {
        const dy = ev.clientY - startY;
        if (Math.abs(dy) >= 4) moved = true;
        latestPx = Math.max(-baseSnapped, Math.min(640, snapGapStep(initSnapped + dy)));
        setGapDragPreview({ key: gapKey, px: latestPx });
      };
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
        setGapDragPreview(null);
        if (moved && latestPx !== initialIndivPx) {
          void commitItemGaps({ [gapKey]: latestPx === 0 ? null : latestPx });
        }
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [inkTool, baseSlideGapPx, commitItemGaps]
  );

  const renderBottomSolvingSpaceControl = (
    lastItemKey: string,
    stagingId: number | null | undefined,
    includeBaseSlideGap: boolean,
    compact = false
  ) => {
    const gapKey = `tail:${lastItemKey}`;
    const effBasePx = includeBaseSlideGap ? baseSlideGapPx : 0;
    const indivPx = resolveIndivGapPx(gapKey, stagingId);
    const totalExtraPx = Math.max(0, snapGapStep(effBasePx + indivPx));
    const hideControlsForInk = inkTool !== "pointer";

    return (
      <div className="w-full select-none pt-2">
        {totalExtraPx > 0 && (
          <div style={{ height: totalExtraPx }} className="w-full shrink-0 transition-[height] duration-75" />
        )}
        <div
          className={`flex items-center gap-2.5 ${compact ? "-mb-1" : "-mb-1.5"} transition-opacity ${
            hideControlsForInk ? "opacity-0 pointer-events-none" : "opacity-100"
          }`}
        >
          <div className={`flex-1 border-t border-dashed ${isDark ? "border-slate-600/80" : "border-slate-300/90"}`} />
          <div
            className={`inline-flex items-center rounded-full border shadow-2xs overflow-hidden ${
              totalExtraPx > 0
                ? isDark
                  ? "bg-emerald-950/90 border-emerald-500/60 text-emerald-200"
                  : "bg-emerald-50 border-emerald-300 text-emerald-800"
                : isDark
                  ? "bg-slate-800 border-slate-600 text-slate-300"
                  : "bg-white border-slate-200 text-slate-600"
            }`}
          >
            <button
              type="button"
              disabled={totalExtraPx <= 0}
              onClick={() => {
                const nextIndiv = Math.max(-snapGapStep(effBasePx), snapGapStep(indivPx) - GAP_STEP);
                void commitItemGaps({ [gapKey]: nextIndiv === 0 ? null : nextIndiv });
              }}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-xs"} font-black hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-30 transition`}
              title="문제 최하단의 판서 풀이 여백을 줄입니다 (-20px)"
            >
              −
            </button>
            <span
              onPointerDown={(e) => startBoundaryGapDrag(e, gapKey, indivPx, effBasePx)}
              className={`px-2.5 ${compact ? "py-0.5 text-[11px]" : "py-1 text-[11.5px]"} font-extrabold cursor-ns-resize touch-none border-x ${
                isDark ? "border-slate-600/80 hover:bg-white/10" : "border-slate-200/90 hover:bg-emerald-100/60"
              }`}
              title="마우스·터치로 위아래 드래그하거나 +/- 버튼을 눌러 문제 하단 풀이 공간을 20단위로 확보합니다"
            >
              ⇕ {totalExtraPx > 0 ? `하단 여백 +${totalExtraPx}` : "하단 여백"}
            </span>
            <button
              type="button"
              onClick={() => {
                const nextIndiv = Math.min(640, snapGapStep(indivPx) + GAP_STEP);
                void commitItemGaps({ [gapKey]: nextIndiv === 0 ? null : nextIndiv });
              }}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-xs"} font-black hover:bg-black/5 dark:hover:bg-white/10 transition`}
              title="문제 최하단에 칠판 판서용 풀이 여백을 넓힙니다 (+20px)"
            >
              +
            </button>
            {indivPx !== 0 && (
              <button
                type="button"
                onClick={() => {
                  const updates: Record<string, number | null> = { [gapKey]: null };
                  if (stagingId) updates[`tail:prob:staging-${stagingId}`] = null;
                  void commitItemGaps(updates);
                }}
                className={`px-1.5 ${compact ? "py-0.5 text-[10.5px]" : "py-1 text-[11px]"} font-black border-l ${
                  isDark ? "border-slate-600/80 hover:bg-rose-500/30 text-amber-300" : "border-slate-200 hover:bg-rose-100 text-rose-600"
                }`}
                title="최하단 여백을 기본값으로 되돌립니다"
              >
                ↺
              </button>
            )}
          </div>
          <div className={`flex-1 border-t border-dashed ${isDark ? "border-slate-600/80" : "border-slate-300/90"}`} />
        </div>
      </div>
    );
  };

  const renderStackedDivider = (
    itemKey: string,
    stagingId: number | null | undefined,
    splitTitle: string,
    compact = false
  ) => {
    const gapKey = `gap:${itemKey}`;
    const indivPx = resolveIndivGapPx(gapKey, stagingId);
    const totalExtraPx = Math.max(0, snapGapStep(baseSlideGapPx + indivPx));
    const hideControlsForInk = inkTool !== "pointer";

    return (
      <div className="w-full select-none">
        {totalExtraPx > 0 && <div style={{ height: totalExtraPx }} className="w-full shrink-0 transition-[height] duration-75" />}
        <div
          className={`flex items-center gap-2.5 ${compact ? "-my-1.5" : "-my-2"} transition-opacity ${
            hideControlsForInk ? "opacity-0 pointer-events-none" : "opacity-100"
          }`}
        >
          <div className={`flex-1 border-t border-dashed ${isDark ? "border-slate-600" : "border-slate-300"}`} />

          <div
            className={`inline-flex items-center rounded-full border shadow-2xs overflow-hidden ${
              totalExtraPx > 0
                ? isDark
                  ? "bg-emerald-950/90 border-emerald-500/60 text-emerald-200"
                  : "bg-emerald-50 border-emerald-300 text-emerald-800"
                : isDark
                  ? "bg-slate-800 border-slate-600 text-slate-300"
                  : "bg-white border-slate-200 text-slate-600"
            }`}
          >
            <button
              type="button"
              disabled={totalExtraPx <= 0}
              onClick={() => {
                const nextIndiv = Math.max(-snapGapStep(baseSlideGapPx), snapGapStep(indivPx) - GAP_STEP);
                void commitItemGaps({ [gapKey]: nextIndiv === 0 ? null : nextIndiv });
              }}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-xs"} font-black hover:bg-black/5 dark:hover:bg-white/10 disabled:opacity-30 transition`}
              title="두 문제 사이의 상하 간격(판서 여백)을 좁힙니다 (-20px)"
            >
              −
            </button>
            <span
              onPointerDown={(e) => startBoundaryGapDrag(e, gapKey, indivPx)}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-[11.5px]"} font-extrabold cursor-ns-resize touch-none border-x ${
                isDark ? "border-slate-600/80 hover:bg-white/10" : "border-slate-200/90 hover:bg-emerald-100/60"
              }`}
              title="마우스·터치로 위아래 드래그하여 두 문제 사이의 판서 여백을 20단위로 조절합니다"
            >
              ⇕ {totalExtraPx > 0 ? `여백 +${totalExtraPx}` : "간격"}
            </span>
            <button
              type="button"
              onClick={() => {
                const nextIndiv = Math.min(480, snapGapStep(indivPx) + GAP_STEP);
                void commitItemGaps({ [gapKey]: nextIndiv === 0 ? null : nextIndiv });
              }}
              className={`px-2 ${compact ? "py-0.5 text-[11px]" : "py-1 text-xs"} font-black hover:bg-black/5 dark:hover:bg-white/10 transition`}
              title="두 문제 사이의 상하 간격(판서 여백)을 넓힙니다 (+20px)"
            >
              +
            </button>
            {indivPx !== 0 && (
              <button
                type="button"
                onClick={() => {
                  const updates: Record<string, number | null> = { [gapKey]: null };
                  if (stagingId) updates[`gap:prob:staging-${stagingId}`] = null;
                  void commitItemGaps(updates);
                }}
                className={`px-1.5 ${compact ? "py-0.5 text-[10.5px]" : "py-1 text-[11px]"} font-black border-l ${
                  isDark ? "border-slate-600/80 hover:bg-rose-500/30 text-amber-300" : "border-slate-200 hover:bg-rose-100 text-rose-600"
                }`}
                title="이 경계의 개별 간격 조정을 기본값으로 되돌립니다"
              >
                ↺
              </button>
            )}
          </div>

          <button
            type="button"
            disabled={slidePlanSaving}
            onClick={() => splitSlideBeforeItemKey(safeSlideIdx, itemKey)}
            className={`px-3 ${compact ? "py-0.5 text-[11.5px]" : "py-1 text-xs"} rounded-full font-extrabold border shadow-2xs transition disabled:opacity-50 ${
              isDark
                ? "bg-slate-800 hover:bg-amber-500 text-amber-300 hover:text-slate-950 border-slate-600"
                : "bg-white hover:bg-amber-50 text-indigo-700 hover:text-amber-900 border-indigo-200 hover:border-amber-400"
            }`}
            title={splitTitle}
          >
            ✂️ 여기서 다음 구간으로 나누기
          </button>
          <div className={`flex-1 border-t border-dashed ${isDark ? "border-slate-600" : "border-slate-300"}`} />
        </div>
      </div>
    );
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      const stage = document.getElementById("board-preview-stage");
      if (stage) {
        void typesetAdminMathInElement(stage);
      }
    }, 30);
    return () => clearTimeout(timer);
  }, [currentSlide, showAnswers, conceptViewMode, projectedTwin, themeKey]);

  useEffect(() => {
    if (!editingProb) return;
    const timer = setTimeout(() => {
      const box = document.getElementById("board-edit-live-preview");
      if (box) {
        void typesetAdminMathInElement(box);
      }
    }, 80);
    return () => clearTimeout(timer);
  }, [editingProb, probForm.common_stem, probForm.inquiry_lead, probForm.question, probForm.question_2]);

  const hasPrevSlideOrPage = safeSlideIdx > 0 || prevAvailablePage !== null;
  const hasNextSlideOrPage = safeSlideIdx + 1 < slides.length || nextAvailablePage !== null;

  const goPrevSlideOrPage = useCallback(() => {
    if (safeSlideIdx > 0) {
      setSlideCursor(safeSlideIdx - 1);
    } else if (prevAvailablePage !== null) {
      setSelectedPage(prevAvailablePage);
      setSlideCursor(999);
    }
  }, [safeSlideIdx, prevAvailablePage]);

  const goNextSlideOrPage = useCallback(() => {
    if (safeSlideIdx + 1 < slides.length) {
      setSlideCursor(safeSlideIdx + 1);
    } else if (nextAvailablePage !== null) {
      setSelectedPage(nextAvailablePage);
      setSlideCursor(0);
    }
  }, [safeSlideIdx, slides.length, nextAvailablePage]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (["INPUT", "SELECT", "TEXTAREA"].includes((e.target as HTMLElement)?.tagName)) return;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        goNextSlideOrPage();
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        goPrevSlideOrPage();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [goNextSlideOrPage, goPrevSlideOrPage]);

  const redrawCanvas = useCallback(() => {
    const cvs = canvasRef.current;
    if (!cvs) return;
    const ctx = cvs.getContext("2d");
    if (!ctx) return;
    const rect = cvs.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    if (cvs.width !== Math.round(rect.width * dpr) || cvs.height !== Math.round(rect.height * dpr)) {
      cvs.width = Math.round(rect.width * dpr);
      cvs.height = Math.round(rect.height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const list = [...(strokesBySlide[currentSlideKey] || []), ...(drawingRef.current ? [drawingRef.current] : [])];
    for (const st of list) {
      if (st.points.length < 2) continue;
      ctx.save();
      ctx.lineCap = "round";
      ctx.lineJoin = "round";
      ctx.strokeStyle = st.color;
      ctx.lineWidth = st.width;
      ctx.globalAlpha = st.tool === "highlighter" ? 0.32 : 1.0;
      ctx.beginPath();
      ctx.moveTo(st.points[0].x * rect.width, st.points[0].y * rect.height);
      for (let i = 1; i < st.points.length; i++) {
        ctx.lineTo(st.points[i].x * rect.width, st.points[i].y * rect.height);
      }
      ctx.stroke();
      ctx.restore();
    }
  }, [strokesBySlide, currentSlideKey]);

  useEffect(() => {
    redrawCanvas();
    window.addEventListener("resize", redrawCanvas);
    return () => window.removeEventListener("resize", redrawCanvas);
  }, [redrawCanvas]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (inkTool === "pointer") return;
    const cvs = canvasRef.current;
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ny = (e.clientY - rect.top) / Math.max(1, rect.height);

    if (inkTool === "eraser") {
      setStrokesBySlide((prev) => {
        const cur = prev[currentSlideKey] || [];
        const kept = cur.filter(
          (st) => !st.points.some((pt) => Math.hypot(pt.x - nx, pt.y - ny) < 0.035)
        );
        return { ...prev, [currentSlideKey]: kept };
      });
      return;
    }

    cvs.setPointerCapture(e.pointerId);
    drawingRef.current = {
      tool: inkTool,
      color: inkTool === "highlighter" ? "#facc15" : inkColor,
      width: inkTool === "highlighter" ? 20 : 3.2,
      points: [{ x: nx, y: ny }],
    };
    redrawCanvas();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    const cvs = canvasRef.current;
    if (!cvs) return;
    const rect = cvs.getBoundingClientRect();
    drawingRef.current.points.push({
      x: (e.clientX - rect.left) / Math.max(1, rect.width),
      y: (e.clientY - rect.top) / Math.max(1, rect.height),
    });
    redrawCanvas();
  };

  const handlePointerUp = () => {
    if (!drawingRef.current) return;
    const finished = drawingRef.current;
    drawingRef.current = null;
    if (finished.points.length >= 2) {
      setStrokesBySlide((prev) => ({
        ...prev,
        [currentSlideKey]: [...(prev[currentSlideKey] || []), finished],
      }));
    }
  };

  const handleInstantAiGenerate = async (baseProb: PreviewProblem) => {
    setAiTwinBusy(true);
    try {
      const res = await fetch("/api/gemini-twin", {
        method: "POST",
        headers: await authHeaders(),
        body: JSON.stringify({
          sourceScreen: "/board-preview",
          questionId: baseProb.question_id,
          originalQuestion: baseProb.question,
          originalQuestion2: baseProb.question_2 || "",
          visualDesc: baseProb.visual_desc || "",
          originalAnswer: baseProb.answer || "",
          originalExplanation: baseProb.explanation || baseProb.solution || "",
          step1Concept: baseProb.step_1_concept || "",
          step2Approach: baseProb.step_2_approach || "",
          step3Process: baseProb.step_3_process || "",
          step4Conclusion: baseProb.step_4_conclusion || "",
          taxonomyName: baseProb.taxonomy_name || baseProb.sub_unit || baseProb.major_unit || "초등 수학",
          imageUrl: baseProb.image_url ? getCleanUrl(baseProb.image_url) : "",
          image2Url: baseProb.image_2_url ? getCleanUrl(baseProb.image_2_url) : "",
          imageStyleMode: "auto",
          problemType: baseProb.problem_type || "SUBJECTIVE",
          twinCount: aiTwinType === "TWIN" ? 1 : 0,
          similarCount: aiTwinType === "SIMILAR" ? 1 : 0,
          targetDifficulty: aiTwinDiff,
        }),
      });
      const json = await res.json();
      const list: any[] = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.twins)
        ? json.twins
        : Array.isArray(json?.questions)
        ? json.questions
        : [];
      const generated =
        aiTwinType === "SIMILAR"
          ? list.find((it) => it?.question_type === "유사") || list[1] || list[0]
          : list.find((it) => it?.question_type !== "유사") || list[0];
      if (!res.ok || !generated) {
        alert(json?.error || "AI 문항 생성에 실패했습니다.");
        return;
      }
      const combinedExp =
        generated.explanation ||
        [
          generated.step_1_concept,
          generated.step_2_approach,
          generated.step_3_process,
          generated.step_4_conclusion,
        ]
          .filter(Boolean)
          .join("\n");
      const rawSvg = generated.svg_code || generated.svg || "";
      setProjectedTwin({
        ...generated,
        svg: rawSvg ? normalizeLogicaSvgTypographyAndStyle(String(rawSvg)) : "",
        explanation: combinedExp,
        derivation_type: aiTwinType === "TWIN" ? "쌍둥이(AI 즉시생성)" : "유사(AI 즉시생성)",
        difficulty: generated.difficulty || aiTwinDiff,
        source_label: `${sourceMeta?.title || ""} p.${baseProb.final_printed_page} #${baseProb.question_number}${baseProb.sub_num ? `(${baseProb.sub_num})` : ""} 기반`,
      });
      setQMenuOpen(false);
    } catch (e: any) {
      alert(e?.message || "AI 생성 호출 중 오류");
    } finally {
      setAiTwinBusy(false);
    }
  };

  const markAllStudentsO = () => {
    const next = { ...grades };
    for (const stu of DEMO_STUDENTS) {
      for (const pr of pageProblems) {
        next[`${selectedPage}|${stu}|${pr.question_id}`] = "O";
      }
    }
    setGrades(next);
  };

  const cycleGradeCell = (stu: string, qid: string) => {
    const k = `${selectedPage}|${stu}|${qid}`;
    const cur = grades[k] || "";
    const idx = MARK_CYCLE.indexOf(cur);
    const nextVal = MARK_CYCLE[(idx + 1) % MARK_CYCLE.length];
    setGrades((prev) => ({ ...prev, [k]: nextVal }));
  };

  const openProblemEditor = (prob: PreviewProblem) => {
    setEditingNp(null);
    const { subTopic, restText } = extractLeadingSubTopicHeader(prob.question || "");
    const targetQNum = String(prob.question_number || "").trim();
    const pgProbsSorted = problems
      .filter((p) => p.page_number === prob.page_number)
      .sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0));
    const firstQNumOnPage = String(pgProbsSorted[0]?.question_number || "").trim();

    const linkedGoalNps = nonProblems
      .filter((np) => {
        if (np.is_hidden || np.page_number !== prob.page_number) return false;
        if (String(np.block_type || "").toUpperCase() !== "LEARNING_GOAL") return false;
        const rel = String(np.related_question_number || "").trim();
        if (rel) return rel === targetQNum;
        return targetQNum !== "" && targetQNum === firstQNumOnPage;
      })
      .sort((a, b) => a.sort_order - b.sort_order);

    const effectiveProbLg = subTopic && !prob.learning_goal ? subTopic : prob.learning_goal;
    const proseLgFromProb =
      effectiveProbLg && !isNumberedSubTopicText(effectiveProbLg) ? String(effectiveProbLg).trim() : "";
    const initialInquiryLead =
      linkedGoalNps.length > 0
        ? linkedGoalNps.map((n) => String(n.content || "").trim()).filter(Boolean).join("\n")
        : proseLgFromProb;

    const groupMembers =
      Number(prob.sub_num) > 0 && targetQNum
        ? pgProbsSorted
            .filter((p) => String(p.question_number || "").trim() === targetQNum && Number(p.sub_num) > 0)
            .sort(
              (a, b) =>
                (Number(a.sub_num) || 0) - (Number(b.sub_num) || 0) ||
                (Number(a.sub_sub_num) || 0) - (Number(b.sub_sub_num) || 0) ||
                (a.sort_order || 0) - (b.sort_order || 0)
            )
        : [];
    let initialCommonStem = "";
    let initialOwnQuestion = restText || prob.question || "";
    if (groupMembers.length >= 2) {
      const splitRes = splitCommonStemAndSubPrompts(groupMembers);
      initialCommonStem = splitRes.commonStem.trim();
      const memberOwnById: Record<string, { subTopic: string | null; ownText: string }> = {};
      for (const gm of groupMembers) {
        memberOwnById[gm.question_id] = extractMemberOwnTextAfterCommonStem(gm.question || "", initialCommonStem);
      }
      initialOwnQuestion = memberOwnById[prob.question_id]?.ownText ?? initialOwnQuestion;
      setEditingCommonStemGroup({
        pageNumber: prob.page_number,
        questionNumber: targetQNum,
        initialCommonStem,
        memberCount: groupMembers.length,
        memberOwnById,
      });
    } else {
      setEditingCommonStemGroup(null);
    }

    const initialHideBadge =
      groupMembers.length >= 2
        ? groupMembers.some((gm) => hasHideBadgeTag(gm.question))
        : hasHideBadgeTag(prob.question);
    const initialCheckboxBadge =
      groupMembers.length >= 2
        ? groupMembers.some((gm) =>
            resolveEffectiveCheckboxBadge(gm.question, gm.corner_name || gm.sub_unit, gm.question_number)
          )
        : resolveEffectiveCheckboxBadge(prob.question, prob.corner_name || prob.sub_unit, prob.question_number);
    const initialHideSubNum = hasHideSubNumTag(prob.question) || hasHideSubNumTag(prob.question_2);

    setEditingLinkedGoalNps(linkedGoalNps);
    setShowInquiryLeadField(Boolean(initialInquiryLead) || linkedGoalNps.length > 0);
    setEditingProb(
      subTopic && !prob.learning_goal
        ? { ...prob, learning_goal: subTopic }
        : prob
    );
    setProbForm({
      page_number: String(prob.page_number || 1),
      question_number: String(prob.question_number || "1"),
      sub_num: prob.sub_num && Number(prob.sub_num) > 0 ? String(prob.sub_num) : "",
      hide_badge: initialHideBadge,
      checkbox_badge: initialCheckboxBadge,
      hide_sub_num: initialHideSubNum,
      inquiry_lead: initialInquiryLead,
      common_stem: stripNumberVisibilityTags(initialCommonStem),
      question: stripNumberVisibilityTags(initialOwnQuestion),
      question_2: stripNumberVisibilityTags(prob.question_2 || ""),
      answer: prob.answer || "",
      explanation: prob.explanation || prob.solution || "",
      difficulty: prob.difficulty || "중",
      visual_desc: prob.visual_desc || "",
      image_url: prob.image_url || "",
      image_2_url: prob.image_2_url || "",
      image_box: prob.image_box || null,
      image_2_box: prob.image_2_box || null,
    });
    setPdfRetargetSlot("");
    setMovingImgState(null);
  };


  const openNonProblemEditor = (np: PreviewNonProblem) => {
    setEditingProb(null);
    setEditingNp(np);
    setNpPdfRetargetOpen(false);
    setNpForm({
      block_type: String(np.block_type || "CONCEPT_NOTE").toUpperCase(),
      page_number: String(np.page_number || selectedPage || 1),
      sort_order: String(np.sort_order ?? 1),
      title: np.title || "",
      content: np.content || "",
      card_image_url: np.card_image_url || np.image_url || "",
      image_box: np.image_box || null,
    });
  };


  const uploadBoardImageBlob = async (fileOrBlob: Blob, slot: "img1" | "img2" | "np") => {
    setEditUploadingSlot(slot);
    try {
      const base64DataUrl = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ""));
        reader.onerror = reject;
        reader.readAsDataURL(fileOrBlob);
      });
      const ext = fileOrBlob.type.includes("jpeg") ? "jpg" : "png";
      const fileName = `board_edit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}.${ext}`;
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "upload_image",
          imageBase64: base64DataUrl,
          fileName,
          contentType: fileOrBlob.type || "image/png",
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json.publicUrl) {
        throw new Error(json?.error || "이미지 업로드 실패");
      }
      if (slot === "img1") {
        setProbForm((prev) => {
          const wasShared =
            editingProb && prev.image_url
              ? isSlotSharedStemOnPage(
                  {
                    ...editingProb,
                    image_url: prev.image_url || null,
                    image_2_url: prev.image_2_url || null,
                    image_box: prev.image_box,
                    image_2_box: prev.image_2_box,
                  },
                  "img1",
                  problems
                )
              : false;
          const nextBox = prev.image_box
            ? { ...prev.image_box, is_shared_stem: wasShared }
            : { is_shared_stem: wasShared };
          return { ...prev, image_url: json.publicUrl, image_box: nextBox };
        });
      } else if (slot === "img2") {
        setProbForm((prev) => {
          const wasShared =
            editingProb && prev.image_2_url
              ? isSlotSharedStemOnPage(
                  {
                    ...editingProb,
                    image_url: prev.image_url || null,
                    image_2_url: prev.image_2_url || null,
                    image_box: prev.image_box,
                    image_2_box: prev.image_2_box,
                  },
                  "img2",
                  problems
                )
              : false;
          const nextBox = prev.image_2_box
            ? { ...prev.image_2_box, is_shared_stem: wasShared }
            : { is_shared_stem: wasShared };
          return { ...prev, image_2_url: json.publicUrl, image_2_box: nextBox };
        });
      } else {
        setNpForm((prev) => ({ ...prev, card_image_url: json.publicUrl }));
      }
    } catch (e: any) {
      alert(e?.message || "이미지 업로드 중 오류가 발생했습니다.");
    } finally {
      setEditUploadingSlot("");
    }
  };

  const handleModalPaste = (e: React.ClipboardEvent<HTMLDivElement>, defaultSlot: "img1" | "np") => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (let i = 0; i < items.length; i++) {
      if (items[i].type.startsWith("image/")) {
        const blob = items[i].getAsFile();
        if (blob) {
          e.preventDefault();
          const targetSlot =
            defaultSlot === "img1" && probForm.image_url && !probForm.image_2_url ? "img2" : defaultSlot;
          void uploadBoardImageBlob(blob, targetSlot);
          return;
        }
      }
    }
  };

  const parsedFormPageNum = useMemo(() => {
    const n = parseInt(String(probForm.page_number || "").trim(), 10);
    return Number.isFinite(n) && n >= 1 ? n : editingProb?.page_number || 1;
  }, [probForm.page_number, editingProb]);


  const saveProblemEdit = async () => {
    if (!editingProb) return;
    const rawPageTrim = String(probForm.page_number || "").trim();
    const targetPageNum = parseInt(rawPageTrim, 10);
    if (!Number.isFinite(targetPageNum) || targetPageNum < 1 || targetPageNum > 9999) {
      alert("유효한 페이지(쪽) 번호(1~9999)를 입력해 주세요.");
      return;
    }
    const targetQNum = String(probForm.question_number || "").trim();
    if (!targetQNum) {
      alert("메인 문항 번호를 입력해 주세요. (예: 1, 2, 확인1, 도전1)");
      return;
    }
    const rawSubTrim = String(probForm.sub_num || "").trim();
    const targetSubNum = rawSubTrim === "" ? 0 : parseInt(rawSubTrim, 10);
    if (!Number.isFinite(targetSubNum) || targetSubNum < 0 || targetSubNum > 99) {
      alert("서브 번호는 0~99 사이의 숫자로 입력해 주세요. (단일 문항은 비우거나 0)");
      return;
    }

    setEditSaving(true);
    try {
      const nextLeadTrim = probForm.inquiry_lead.trim();
      const origHasSubTopicLg = Boolean(
        editingProb.learning_goal && isNumberedSubTopicText(editingProb.learning_goal)
      );
      const shouldSaveLeadOnProb =
        editingLinkedGoalNps.length === 0 &&
        !origHasSubTopicLg &&
        (Boolean(nextLeadTrim) || Boolean(editingProb.learning_goal));

      const activeGroupSync =
        editingCommonStemGroup &&
        targetSubNum > 0 &&
        editingCommonStemGroup.pageNumber === targetPageNum &&
        editingCommonStemGroup.questionNumber === targetQNum
          ? editingCommonStemGroup
          : null;
      const nextCommonStemTrim = probForm.common_stem.trim();
      const selfSubTopic = editingCommonStemGroup
        ? editingCommonStemGroup.memberOwnById[editingProb.question_id]?.subTopic ?? null
        : null;
      const rawCombinedSelfQuestion = editingCommonStemGroup
        ? buildCombinedMemberQuestion(nextCommonStemTrim, probForm.question, targetSubNum, selfSubTopic)
        : probForm.question;
      const effectiveCorner = editingProb.corner_name || editingProb.sub_unit || "";
      const targetQNumForAuto = probForm.question_number.trim() || editingProb.question_number || "1";
      const effectiveSelfQuestion = applyNumberVisibilityTags(rawCombinedSelfQuestion, {
        hideBadge: probForm.hide_badge,
        checkboxBadge: probForm.checkbox_badge,
        isConceptCheckAuto: isAutoConceptCheckBadgeTarget(effectiveCorner, targetQNumForAuto),
        hideSubNum: targetSubNum > 0 ? probForm.hide_sub_num : false,
      });

      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: editingProb.question_id,
          staging_id: editingProb.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: editingProb.page_number,
          question_number: editingProb.question_number,
          sub_num: editingProb.sub_num || 0,
          next_page_number: targetPageNum,
          next_question_number: targetQNum,
          next_sub_num: targetSubNum,
          question: effectiveSelfQuestion,
          question_2: probForm.question_2 || null,
          answer: probForm.answer || null,
          explanation: probForm.explanation || null,
          difficulty: probForm.difficulty || "중",
          visual_desc: probForm.visual_desc || null,
          ...(shouldSaveLeadOnProb ? { learning_goal: nextLeadTrim || null } : {}),
          image_url: probForm.image_url.trim() || null,
          image_2_url: probForm.image_2_url.trim() || null,
          image_box: probForm.image_url.trim() ? probForm.image_box : null,
          image_2_box: probForm.image_2_url.trim() ? probForm.image_2_box : null,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "문항 저장 실패");
      }

      // 연결된 LEARNING_GOAL(파란 공통 대표발문) 비문항 행이 있는 경우 내용 수정 또는 비움(숨김) 즉시 반영
      if (editingLinkedGoalNps.length > 0) {
        const prevJoinedLead = editingLinkedGoalNps
          .map((n) => String(n.content || "").trim())
          .filter(Boolean)
          .join("\n");
        if (nextLeadTrim !== prevJoinedLead) {
          if (!nextLeadTrim) {
            const hideIds = editingLinkedGoalNps.map((n) => n.non_problem_id);
            const npRes = await fetch("/api/board-preview", {
              method: "PATCH",
              headers: await authHeaders(),
              body: JSON.stringify({
                action: "update_non_problem",
                non_problem_ids: hideIds,
                batch_id: sourceMeta?.batch_id || null,
                is_hidden: true,
              }),
            });
            const npJson = await npRes.json();
            if (npRes.ok && npJson?.success) {
              const hideSet = new Set(hideIds);
              setNonProblems((prev) => prev.map((n) => (hideSet.has(n.non_problem_id) ? { ...n, is_hidden: true } : n)));
            }
          } else {
            const primaryNp = editingLinkedGoalNps[0];
            const extraIds = editingLinkedGoalNps.slice(1).map((n) => n.non_problem_id);
            const npRes = await fetch("/api/board-preview", {
              method: "PATCH",
              headers: await authHeaders(),
              body: JSON.stringify({
                action: "update_non_problem",
                non_problem_id: primaryNp.non_problem_id,
                batch_id: sourceMeta?.batch_id || null,
                content: nextLeadTrim,
                is_hidden: false,
              }),
            });
            const npJson = await npRes.json();
            if (npRes.ok && npJson?.success) {
              if (extraIds.length > 0) {
                await fetch("/api/board-preview", {
                  method: "PATCH",
                  headers: await authHeaders(),
                  body: JSON.stringify({
                    action: "update_non_problem",
                    non_problem_ids: extraIds,
                    batch_id: sourceMeta?.batch_id || null,
                    is_hidden: true,
                  }),
                });
              }
              const extraSet = new Set(extraIds);
              setNonProblems((prev) =>
                prev.map((n) => {
                  if (n.non_problem_id === primaryNp.non_problem_id) {
                    return { ...n, content: nextLeadTrim, is_hidden: false };
                  }
                  if (extraSet.has(n.non_problem_id)) {
                    return { ...n, is_hidden: true };
                  }
                  return n;
                })
              );
            }
          }
        }
      }

      const nextQid = String(json.question_id || editingProb.question_id);
      const appliedPageNum = Number(json.page_number) || targetPageNum;
      const appliedQNum = String(json.question_number || targetQNum).trim();
      const appliedSubNum =
        json.sub_num !== undefined && json.sub_num !== null ? Number(json.sub_num) || 0 : targetSubNum;
      const appliedSortOrder = Number(json.sort_order) || editingProb.sort_order;
      const shiftedMap: Record<string, number> =
        json.shifted_sort_orders && typeof json.shifted_sort_orders === "object"
          ? json.shifted_sort_orders
          : {};

      // 다중 소문항((1), (2), ...)에서 공통 발문(소문항 번호 앞부분) 텍스트·도형 태그 또는 공유 대표 이미지(is_shared_stem)를 수정/전환한 경우 형제 소문항도 함께 동기화
      const siblingUpdates = new Map<
        string,
        {
          nextQid?: string;
          question?: string;
          question_2?: string | null;
          learning_goal?: string | null;
          image_url?: string | null;
          image_box?: Record<string, any> | null;
          image_2_url?: string | null;
          image_2_box?: Record<string, any> | null;
          is_shared_stem?: boolean;
          is_shared_stem_2?: boolean;
        }
      >();
      const oldSubNum = Number(editingProb.sub_num) || 0;
      const nextImg1Trim = probForm.image_url.trim() || null;
      const nextImg2Trim = probForm.image_2_url.trim() || null;
      const wantDetachShared1 = Boolean(probForm.image_box?.user_detached_shared);
      const wantPromoteShared1 = Boolean(
        nextImg1Trim && probForm.image_box?.user_promoted_shared && !wantDetachShared1
      );
      const wasShared1OnPage = isSlotSharedStemOnPage(editingProb, "img1", problems);
      const sharedImg1Changed =
        !wantDetachShared1 &&
        (wantPromoteShared1 || (wasShared1OnPage && nextImg1Trim !== (editingProb.image_url || null)));

      const wantDetachShared2 = Boolean(probForm.image_2_box?.user_detached_shared);
      const wantPromoteShared2 = Boolean(
        nextImg2Trim && probForm.image_2_box?.user_promoted_shared && !wantDetachShared2
      );
      const wasShared2OnPage = isSlotSharedStemOnPage(editingProb, "img2", problems);
      const sharedImg2Changed =
        !wantDetachShared2 &&
        (wantPromoteShared2 || (wasShared2OnPage && nextImg2Trim !== (editingProb.image_2_url || null)));

      const probLeadChanged =
        shouldSaveLeadOnProb && (nextLeadTrim || null) !== (editingProb.learning_goal || null);
      const prevHideBadgeOnGroup = hasHideBadgeTag(editingProb.question);
      const prevCheckboxOnGroup = resolveEffectiveCheckboxBadge(
        editingProb.question,
        editingProb.corner_name || editingProb.sub_unit,
        editingProb.question_number
      );
      const hideBadgeChanged =
        Boolean(probForm.hide_badge) !== prevHideBadgeOnGroup ||
        Boolean(probForm.checkbox_badge) !== prevCheckboxOnGroup;
      const explicitCommonStemSync = Boolean(
        activeGroupSync &&
          (nextCommonStemTrim !== activeGroupSync.initialCommonStem ||
            nextCommonStemTrim.length > 0 ||
            hideBadgeChanged)
      );
      if (appliedSubNum > 0 || wantPromoteShared1 || wantPromoteShared2) {
        const oldMarkerNum = oldSubNum > 0 ? oldSubNum : appliedSubNum;
        const oldMarkerRe = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${oldMarkerNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${oldMarkerNum}\\s*\\])`);
        const newMarkerRe = new RegExp(`(?:^|\\n|\\s)(\\(\\s*${appliedSubNum}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${appliedSubNum}\\s*\\])`);
        const oldOrig = extractLeadingSubTopicHeader(editingProb.question || "").restText || editingProb.question || "";
        const oldM = appliedSubNum > 0 ? oldMarkerRe.exec(oldOrig) : null;
        const newM = appliedSubNum > 0 ? newMarkerRe.exec(effectiveSelfQuestion) : null;
        const oldCut = oldM ? oldM.index + (oldM[0].length - oldM[1].length) : -1;
        const newCut = newM ? newM.index + (newM[0].length - newM[1].length) : -1;
        const oldPrefix = oldCut >= 0 ? oldOrig.slice(0, oldCut).trim() : "";
        const newPrefix = newCut >= 0 ? effectiveSelfQuestion.slice(0, newCut).trim() : "";
        const prefixChanged =
          !activeGroupSync && oldPrefix.length >= 4 && newPrefix.length >= 4 && oldPrefix !== newPrefix;

        const oldOrigQ2 = String(editingProb.question_2 || "").trim();
        const nextFormQ2 = String(probForm.question_2 || "").trim();
        const curSubSub = Number(editingProb.sub_sub_num) || 0;
        const q2SelfMarkerRe =
          curSubSub >= 1 && curSubSub <= 20
            ? new RegExp(`(?:^|\\n|\\s)(${CIRCLED_NUMS[curSubSub - 1]})`)
            : oldMarkerRe;
        const q2NewMarkerRe =
          curSubSub >= 1 && curSubSub <= 20
            ? new RegExp(`(?:^|\\n|\\s)(${CIRCLED_NUMS[curSubSub - 1]})`)
            : newMarkerRe;
        const oldQ2M = appliedSubNum > 0 ? q2SelfMarkerRe.exec(oldOrigQ2) : null;
        const newQ2M = appliedSubNum > 0 ? q2NewMarkerRe.exec(nextFormQ2) : null;
        const oldQ2Cut = oldQ2M ? oldQ2M.index + (oldQ2M[0].length - oldQ2M[1].length) : -1;
        const newQ2Cut = newQ2M ? newQ2M.index + (newQ2M[0].length - newQ2M[1].length) : -1;
        const oldQ2Prefix = oldQ2Cut >= 0 ? oldOrigQ2.slice(0, oldQ2Cut).trim() : "";
        const newQ2Prefix = newQ2Cut >= 0 ? nextFormQ2.slice(0, newQ2Cut).trim() : "";
        const q2PrefixChanged =
          appliedSubNum > 0 &&
          isHoistableCommonQuestion2Prefix(oldQ2Prefix) &&
          newQ2Cut >= 0 &&
          (newQ2Prefix.length === 0 || isHoistableCommonQuestion2Prefix(newQ2Prefix)) &&
          oldQ2Prefix !== newQ2Prefix;

        if (
          explicitCommonStemSync ||
          hideBadgeChanged ||
          prefixChanged ||
          q2PrefixChanged ||
          sharedImg1Changed ||
          sharedImg2Changed ||
          probLeadChanged
        ) {
          const siblings = problems.filter(
            (p) =>
              p.question_id !== editingProb.question_id &&
              p.page_number === appliedPageNum &&
              p.question_number === appliedQNum &&
              (Number(p.sub_num) > 0 || wantPromoteShared1 || wantPromoteShared2)
          );
          for (const sib of siblings) {
            let nextSibQ = sib.question;
            let nextSibQ2 = sib.question_2 || null;
            let didChangeSibQ2 = false;
            const sibSub = Number(sib.sub_num) || 0;
            const sibCircled = sibSub >= 1 && sibSub <= 20 ? `|${CIRCLED_NUMS[sibSub - 1]}` : "";
            const sibRe = new RegExp(
              `(?:^|\\n|\\s)(\\(\\s*${sibSub}\\s*\\)|\\[\\s*(?:방법|규칙|단계|조건)\\s*${sibSub}\\s*\\]${sibCircled})`
            );
            if (activeGroupSync && sibSub > 0) {
              const sibInfo =
                activeGroupSync.memberOwnById[sib.question_id] ||
                extractMemberOwnTextAfterCommonStem(sib.question || "", activeGroupSync.initialCommonStem);
              if (
                nextCommonStemTrim !== activeGroupSync.initialCommonStem ||
                (nextCommonStemTrim.length > 0 && !String(sib.question || "").trim())
              ) {
                nextSibQ = buildCombinedMemberQuestion(
                  nextCommonStemTrim,
                  sibInfo.ownText,
                  sibSub,
                  sibInfo.subTopic
                );
              }
            } else if (prefixChanged && sibSub > 0) {
              const { subTopic: sibTop, restText: sibRest } = extractLeadingSubTopicHeader(sib.question || "");
              const sibM = sibRe.exec(sibRest);
              if (sibM) {
                const sibCut = sibM.index + (sibM[0].length - sibM[1].length);
                const sibPrefix = sibRest.slice(0, sibCut).trim();
                if (normalizeStemForComparison(sibPrefix) === normalizeStemForComparison(oldPrefix)) {
                  const sepBetween = newPrefix.includes("\n") ? "\n" : sibRest.slice(sibPrefix.length, sibCut) || " ";
                  const rebuiltRest = `${newPrefix}${sepBetween}${sibRest.slice(sibCut)}`;
                  nextSibQ = sibTop ? `${sibTop}\n${rebuiltRest}` : rebuiltRest;
                }
              }
            }
            if (q2PrefixChanged && sibSub > 0 && sib.question_2) {
              const sibSubSub = Number(sib.sub_sub_num) || 0;
              if (curSubSub > 0 ? sibSub === appliedSubNum && sibSubSub >= 1 && sibSubSub <= 20 : true) {
                const sibQ2Raw = String(sib.question_2).trim();
                const sibQ2Re =
                  curSubSub > 0 && sibSubSub >= 1 && sibSubSub <= 20
                    ? new RegExp(`(?:^|\\n|\\s)(${CIRCLED_NUMS[sibSubSub - 1]})`)
                    : sibRe;
                const sibQ2M = sibQ2Re.exec(sibQ2Raw);
                if (sibQ2M) {
                  const sibQ2Cut = sibQ2M.index + (sibQ2M[0].length - sibQ2M[1].length);
                  const sibQ2Prefix = sibQ2Raw.slice(0, sibQ2Cut).trim();
                  if (normalizeStemForComparison(sibQ2Prefix) === normalizeStemForComparison(oldQ2Prefix)) {
                    const rebuiltQ2 = newQ2Prefix
                      ? `${newQ2Prefix}${newQ2Prefix.includes("\n") ? "\n" : sibQ2Raw.slice(sibQ2Prefix.length, sibQ2Cut) || " "}${sibQ2Raw.slice(sibQ2Cut)}`
                      : sibQ2Raw.slice(sibQ2Cut).trim();
                    if (rebuiltQ2 !== sibQ2Raw) {
                      nextSibQ2 = rebuiltQ2 || null;
                      didChangeSibQ2 = true;
                    }
                  }
                }
              }
            }
            if (activeGroupSync || hideBadgeChanged) {
              nextSibQ = applyNumberVisibilityTags(nextSibQ || "", {
                hideBadge: probForm.hide_badge,
                checkboxBadge: probForm.checkbox_badge,
                isConceptCheckAuto: isAutoConceptCheckBadgeTarget(
                  sib.corner_name || sib.sub_unit,
                  appliedQNum
                ),
                hideSubNum: hasHideSubNumTag(sib.question) || hasHideSubNumTag(sib.question_2),
              });
            }
            const syncSibSharedImg1 =
              sharedImg1Changed && (wantPromoteShared1 || sib.image_url === editingProb.image_url);
            const syncSibSharedImg2 =
              sharedImg2Changed && (wantPromoteShared2 || sib.image_2_url === editingProb.image_2_url);
            if (
              nextSibQ === sib.question &&
              !didChangeSibQ2 &&
              !syncSibSharedImg1 &&
              !syncSibSharedImg2 &&
              !probLeadChanged
            ) {
              continue;
            }
            try {
              const syncedBox1 = nextImg1Trim
                ? { ...(probForm.image_box || {}), is_shared_stem: true, user_detached_shared: false }
                : null;
              const syncedBox2 = nextImg2Trim
                ? { ...(probForm.image_2_box || {}), is_shared_stem: true, user_detached_shared: false }
                : null;
              const sibBody: Record<string, any> = {
                action: "update_problem",
                question_id: sib.question_id,
                staging_id: sib.staging_id || null,
                book_id: sourceMeta?.book_id || null,
                batch_id: sourceMeta?.batch_id || null,
                page_number: sib.page_number,
                question_number: sib.question_number,
                sub_num: sib.sub_num || 0,
                question: nextSibQ,
              };
              if (didChangeSibQ2) {
                sibBody.question_2 = nextSibQ2;
              }
              if (probLeadChanged) {
                sibBody.learning_goal = nextLeadTrim || null;
              }
              if (syncSibSharedImg1) {
                sibBody.image_url = nextImg1Trim;
                sibBody.image_box = syncedBox1;
              }
              if (syncSibSharedImg2) {
                sibBody.image_2_url = nextImg2Trim;
                sibBody.image_2_box = syncedBox2;
              }
              const sibRes = await fetch("/api/board-preview", {
                method: "PATCH",
                headers: await authHeaders(),
                body: JSON.stringify(sibBody),
              });
              const sibJson = await sibRes.json();
              if (sibRes.ok && sibJson?.success) {
                siblingUpdates.set(sib.question_id, {
                  nextQid: sibJson.question_id ? String(sibJson.question_id) : undefined,
                  question: nextSibQ,
                  ...(didChangeSibQ2 ? { question_2: nextSibQ2 } : {}),
                  ...(probLeadChanged ? { learning_goal: nextLeadTrim || null } : {}),
                  ...(syncSibSharedImg1
                    ? {
                        image_url: nextImg1Trim,
                        image_box: syncedBox1,
                        is_shared_stem: Boolean(nextImg1Trim),
                      }
                    : {}),
                  ...(syncSibSharedImg2
                    ? {
                        image_2_url: nextImg2Trim,
                        image_2_box: syncedBox2,
                        is_shared_stem_2: Boolean(nextImg2Trim),
                      }
                    : {}),
                });
              }
            } catch {
              /* 형제 소문항 동기화 실패 시 화면 공통 발문 병합으로 폴백 */
            }
          }
        }
      }

      const finalBox1 = nextImg1Trim ? probForm.image_box : null;
      const finalBox2 = nextImg2Trim ? probForm.image_2_box : null;
      const finalIsShared1 = Boolean(
        nextImg1Trim &&
          !finalBox1?.user_detached_shared &&
          (finalBox1?.is_shared_stem || wantPromoteShared1)
      );
      const finalIsShared2 = Boolean(
        nextImg2Trim &&
          !finalBox2?.user_detached_shared &&
          (finalBox2?.is_shared_stem || wantPromoteShared2)
      );

      setProblems((prev) =>
        sortClientPreviewProblems(
          prev.map((p) => {
            if (p.question_id === editingProb.question_id) {
              return {
                ...p,
                question_id: nextQid,
                page_number: appliedPageNum,
                final_printed_page: String(appliedPageNum),
                question_number: appliedQNum,
                sub_num: appliedSubNum,
                sort_order: appliedSortOrder,
                question: effectiveSelfQuestion,
                ...(shouldSaveLeadOnProb ? { learning_goal: nextLeadTrim || null } : {}),
                question_2: probForm.question_2.trim() || null,
                answer: probForm.answer.trim() || null,
                explanation: probForm.explanation.trim() || null,
                difficulty: probForm.difficulty || "중",
                visual_desc: probForm.visual_desc.trim() || null,
                image_url: nextImg1Trim,
                image_2_url: nextImg2Trim,
                image_box: finalBox1,
                image_2_box: finalBox2,
                is_shared_stem: finalIsShared1,
                is_shared_stem_2: finalIsShared2,
              };
            }
            const shiftedSort =
              shiftedMap[p.question_id] ??
              (p.staging_id ? shiftedMap[`staging-${p.staging_id}`] : undefined);
            const sibUpd = siblingUpdates.get(p.question_id);
            if (sibUpd || shiftedSort !== undefined) {
              return {
                ...p,
                ...(sibUpd
                  ? {
                      question_id: sibUpd.nextQid || p.question_id,
                      question: sibUpd.question ?? p.question,
                      ...(sibUpd.question_2 !== undefined ? { question_2: sibUpd.question_2 } : {}),
                      ...(sibUpd.learning_goal !== undefined ? { learning_goal: sibUpd.learning_goal } : {}),
                      ...(sibUpd.image_url !== undefined ? { image_url: sibUpd.image_url } : {}),
                      ...(sibUpd.image_box !== undefined ? { image_box: sibUpd.image_box } : {}),
                      ...(sibUpd.image_2_url !== undefined ? { image_2_url: sibUpd.image_2_url } : {}),
                      ...(sibUpd.image_2_box !== undefined ? { image_2_box: sibUpd.image_2_box } : {}),
                      ...(sibUpd.is_shared_stem !== undefined ? { is_shared_stem: sibUpd.is_shared_stem } : {}),
                      ...(sibUpd.is_shared_stem_2 !== undefined
                        ? { is_shared_stem_2: sibUpd.is_shared_stem_2 }
                        : {}),
                    }
                  : {}),
                ...(shiftedSort !== undefined ? { sort_order: shiftedSort } : {}),
              };
            }
            return p;
          })
        )
      );

      // 페이지가 변경되었거나 개편으로 question_id 가 교체된 경우 로컬 수동 구간 플랜(slidePlansByPage)도 즉시 동기화
      if (appliedPageNum !== editingProb.page_number || nextQid !== editingProb.question_id) {
        setSlidePlansByPage((prev) => {
          const copy = { ...prev };
          const oldPk = String(editingProb.page_number);
          const newPk = String(appliedPageNum);
          const oldItemKey = `prob:${editingProb.question_id}`;
          const newItemKey = `prob:${nextQid}`;
          if (appliedPageNum !== editingProb.page_number && Array.isArray(copy[oldPk])) {
            const cleaned = copy[oldPk]
              .map((g) => g.filter((k) => k !== oldItemKey && k !== newItemKey))
              .filter((g) => g.length > 0);
            if (cleaned.length > 0) copy[oldPk] = cleaned;
            else delete copy[oldPk];
          } else if (nextQid !== editingProb.question_id && Array.isArray(copy[newPk])) {
            copy[newPk] = copy[newPk].map((g) => g.map((k) => (k === oldItemKey ? newItemKey : k)));
          }
          return copy;
        });
      }

      setEditingProb(null);
    } catch (e: any) {
      alert(e?.message || "문항 저장 중 오류");
    } finally {
      setEditSaving(false);
    }
  };

  const mergeWithNextNonProblem = async (np1: PreviewNonProblem, np2: PreviewNonProblem) => {
    if (
      !window.confirm(
        "쪼개진 두 개념 노트를 하나로 합치고, 원본 PDF에서 통합 영역을 300dpi로 다시 잘라 반영하시겠습니까?"
      )
    ) {
      return;
    }

    const pgNum = np1.page_number || selectedPage || 1;
    const mergedContent = [String(np1.content || "").trim(), String(np2.content || "").trim()]
      .filter(Boolean)
      .join("\n");

    const b1 = np1.image_box;
    const b2 = np2.image_box;
    const hasValidB1 =
      b1 && Number.isFinite(Number(b1.x1)) && Number.isFinite(Number(b1.y1)) && Number(b1.x2) > Number(b1.x1);
    const hasValidB2 =
      b2 && Number.isFinite(Number(b2.x1)) && Number.isFinite(Number(b2.y1)) && Number(b2.x2) > Number(b2.x1);

    let unionBox: Record<string, any> | null =
      hasValidB1 && hasValidB2
        ? {
            x1: Math.min(Number(b1!.x1), Number(b2!.x1)),
            y1: Math.min(Number(b1!.y1), Number(b2!.y1)),
            x2: Math.max(Number(b1!.x2), Number(b2!.x2)),
            y2: Math.max(Number(b1!.y2), Number(b2!.y2)),
            page: String(pgNum),
          }
        : (b1 || b2 || null);

    let mergedCardUrl = np1.card_image_url || np1.image_url || np2.card_image_url || np2.image_url || "";

    setActionBusy(true);
    try {
      // 원본 벡터 PDF가 연결된 교재/배치이고 두 영역 좌표가 있으면 통합 영역을 자동으로 300dpi 재렌더링
      if (unionBox && (sourceMeta?.book_id || sourceMeta?.batch_id)) {
        try {
          const qs = new URLSearchParams({
            mode: "pdf_crop_context",
            page_number: String(pgNum),
            question_id: np1.non_problem_id,
          });
          if (sourceMeta?.book_id) qs.set("book_id", String(sourceMeta.book_id));
          if (sourceMeta?.batch_id) qs.set("batch_id", String(sourceMeta.batch_id));

          const [ctxRes, pdfjsLib] = await Promise.all([
            fetch(`/api/board-preview?${qs.toString()}`, { headers: await authHeaders() }),
            ensurePdfJs3Loaded(),
          ]);
          const ctxJson = await ctxRes.json();
          if (ctxRes.ok && ctxJson?.success && ctxJson?.pdf_base64) {
            const binStr = atob(ctxJson.pdf_base64);
            const pdfData = new Uint8Array(binStr.length);
            for (let i = 0; i < binStr.length; i++) pdfData[i] = binStr.charCodeAt(i);
            const pdfDoc = await pdfjsLib.getDocument({
              data: pdfData,
              cMapUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/cmaps/",
              cMapPacked: true,
              standardFontDataUrl: "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/standard_fonts/",
            }).promise;
            const page = await pdfDoc.getPage(1);
            const vp1 = page.getViewport({ scale: 1.0 });
            const pw = Number(ctxJson.page_width) || vp1.width || 637.8;
            const ph = Number(ctxJson.page_height) || vp1.height || 850.39;
            const scale300 = 300 / 72;
            const hiVp = page.getViewport({ scale: scale300 });
            const fullCanvas = document.createElement("canvas");
            fullCanvas.width = Math.round(hiVp.width);
            fullCanvas.height = Math.round(hiVp.height);
            const fCtx = fullCanvas.getContext("2d");
            if (fCtx) {
              fCtx.fillStyle = "#ffffff";
              fCtx.fillRect(0, 0, fullCanvas.width, fullCanvas.height);
              await page.render({ canvasContext: fCtx, viewport: hiVp }).promise;

              const sx = Math.max(0, Math.round(Number(unionBox.x1) * scale300));
              const sy = Math.max(0, Math.round(Number(unionBox.y1) * scale300));
              const sw = Math.min(fullCanvas.width - sx, Math.max(16, Math.round((Number(unionBox.x2) - Number(unionBox.x1)) * scale300)));
              const sh = Math.min(fullCanvas.height - sy, Math.max(16, Math.round((Number(unionBox.y2) - Number(unionBox.y1)) * scale300)));

              const cropCanvas = document.createElement("canvas");
              cropCanvas.width = sw;
              cropCanvas.height = sh;
              const cCtx = cropCanvas.getContext("2d");
              if (cCtx) {
                cCtx.fillStyle = "#ffffff";
                cCtx.fillRect(0, 0, sw, sh);
                cCtx.drawImage(fullCanvas, sx, sy, sw, sh, 0, 0, sw, sh);
                const dataUrl = cropCanvas.toDataURL("image/png");
                const upRes = await fetch("/api/board-preview", {
                  method: "PATCH",
                  headers: await authHeaders(),
                  body: JSON.stringify({
                    action: "upload_image",
                    imageBase64: dataUrl,
                    fileName: `recrop_np_merge_p${pgNum}_${Date.now()}.png`,
                    contentType: "image/png",
                    hiDpiIngest: true,
                  }),
                });
                const upJson = await upRes.json();
                if (upRes.ok && upJson?.success && upJson?.publicUrl) {
                  mergedCardUrl = String(upJson.publicUrl);
                  unionBox = {
                    x1: Number(unionBox.x1),
                    y1: Number(unionBox.y1),
                    x2: Number(unionBox.x2),
                    y2: Number(unionBox.y2),
                    page: String(pgNum),
                    width: Math.round((Number(unionBox.x2) - Number(unionBox.x1)) * 100) / 100,
                    height: Math.round((Number(unionBox.y2) - Number(unionBox.y1)) * 100) / 100,
                    page_width: pw,
                    page_height: ph,
                  };
                }
              }
            }
          }
        } catch {
          /* 원본 PDF 자동 크롭 실패 시에도 텍스트 통합 및 수동 타겟팅 가능 */
        }
      }

      const [res1, res2] = await Promise.all([
        fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_non_problem",
            non_problem_id: np1.non_problem_id,
            batch_id: sourceMeta?.batch_id || null,
            content: mergedContent,
            card_image_url: mergedCardUrl || null,
            ...(unionBox ? { image_box: unionBox } : {}),
          }),
        }),
        fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_non_problem",
            non_problem_id: np2.non_problem_id,
            batch_id: sourceMeta?.batch_id || null,
            is_hidden: true,
          }),
        }),
      ]);
      const [j1, j2] = await Promise.all([res1.json(), res2.json()]);
      if (!res1.ok || !j1?.success) throw new Error(j1?.error || "상단 개념 노트 통합 저장 실패");
      if (!res2.ok || !j2?.success) throw new Error(j2?.error || "하단 조각 숨김 처리 실패");

      setNonProblems((prev) =>
        prev.map((item) => {
          if (item.non_problem_id === np1.non_problem_id) {
            return {
              ...item,
              content: mergedContent,
              card_image_url: mergedCardUrl || item.card_image_url || null,
              image_url: mergedCardUrl || item.image_url || null,
              image_box: unionBox || item.image_box || null,
            };
          }
          if (item.non_problem_id === np2.non_problem_id) {
            return { ...item, is_hidden: true };
          }
          return item;
        })
      );
      setSlidePlansByPage((prev) => {
        const pk = String(pgNum);
        if (!prev[pk]) return prev;
        const copy = { ...prev };
        delete copy[pk];
        return copy;
      });
    } catch (e: any) {
      alert(e?.message || "개념 노트 병합 중 오류");
    } finally {
      setActionBusy(false);
    }
  };

  const saveNonProblemEdit = async () => {
    if (!editingNp) return;
    const nextPg = parseInt(String(npForm.page_number || "").trim(), 10);
    if (!Number.isFinite(nextPg) || nextPg < 1 || nextPg > 9999) {
      alert("유효한 쪽(페이지) 번호(1~9999)를 입력해 주세요.");
      return;
    }
    const parsedSort = parseInt(String(npForm.sort_order || "").trim(), 10);
    const nextSort = Number.isFinite(parsedSort) ? parsedSort : editingNp.sort_order;
    setEditSaving(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_non_problem",
          non_problem_id: editingNp.non_problem_id,
          batch_id: sourceMeta?.batch_id || null,
          block_type: npForm.block_type || editingNp.block_type,
          page_number: nextPg,
          sort_order: nextSort,
          title: npForm.title.trim() || null,
          content: npForm.content,
          card_image_url: npForm.card_image_url.trim() || null,
          ...(npForm.image_box ? { image_box: npForm.image_box } : {}),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "비문항 저장 실패");
      }
      setNonProblems((prev) =>
        [...prev]
          .map((n) =>
            n.non_problem_id === editingNp.non_problem_id
              ? {
                  ...n,
                  block_type: npForm.block_type || n.block_type,
                  page_number: nextPg,
                  final_printed_page: String(nextPg),
                  sort_order: nextSort,
                  related_question_number:
                    nextPg !== editingNp.page_number || nextSort !== editingNp.sort_order
                      ? null
                      : n.related_question_number,
                  title: npForm.title.trim() || null,
                  content: npForm.content,
                  card_image_url: npForm.card_image_url.trim() || null,
                  image_url: npForm.card_image_url.trim() || n.image_url || null,
                  image_box: npForm.card_image_url.trim() ? npForm.image_box || n.image_box || null : null,
                }
              : n
          )
          .sort((a, b) => a.page_number - b.page_number || a.sort_order - b.sort_order)
      );
      setNpPdfRetargetOpen(false);
      setEditingNp(null);
    } catch (e: any) {
      alert(e?.message || "비문항 저장 중 오류");
    } finally {
      setEditSaving(false);
    }
  };

  const extractProblemImageToConceptNote = async (slot: "img1" | "img2") => {
    if (!editingProb) return;
    const targetUrl = slot === "img2" ? probForm.image_2_url : probForm.image_url;
    const targetBox = slot === "img2" ? probForm.image_2_box : probForm.image_box;
    if (!targetUrl) return;
    if (
      !window.confirm(
        "이 이미지를 현재 문항에서 떼어내어 문항 바로 아래의 독립된 '개념 노트(핵심 개념 정리)' 카드로 분리하시겠습니까?"
      )
    ) {
      return;
    }

    const pgNum = parsedFormPageNum || editingProb.page_number || 1;
    const sameQGroup = problems.filter(
      (p) => p.page_number === pgNum && p.question_number === editingProb.question_number
    );
    const maxGroupSort = sameQGroup.reduce(
      (mx, p) => Math.max(mx, Number(p.sort_order) || 0),
      Number(editingProb.sort_order) || 10
    );
    const nextProbsAfter = problems
      .filter((p) => p.page_number === pgNum && (Number(p.sort_order) || 0) > maxGroupSort)
      .sort((a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0));
    const nextSortOrder =
      nextProbsAfter.length > 0 && (Number(nextProbsAfter[0].sort_order) || 0) > maxGroupSort + 1
        ? Math.floor((maxGroupSort + (Number(nextProbsAfter[0].sort_order) || 0)) / 2)
        : maxGroupSort + 5;

    setEditSaving(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "extract_image_to_concept_note",
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          question_id: editingProb.question_id,
          slot,
          image_url: targetUrl,
          image_box: targetBox || null,
          page_number: pgNum,
          base_sort_order: maxGroupSort,
          target_sort_order: nextSortOrder,
          title: "핵심 개념 정리",
          corner_name: editingProb.corner_name || "스스로 개념 탐구",
          major_unit: editingProb.major_unit || "",
          sub_unit: editingProb.sub_unit || "",
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success || !json?.non_problem) {
        throw new Error(json?.error || "개념 노트 분리 실패");
      }

      const fieldKey = slot === "img2" ? "image_2_url" : "image_url";
      const boxKey = slot === "img2" ? "image_2_box" : "image_box";
      setProbForm((prev) => ({
        ...prev,
        [fieldKey]: "",
        [boxKey]: null,
      }));
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === editingProb.question_id
            ? { ...p, [fieldKey]: null, [boxKey]: null }
            : p
        )
      );
      setEditingProb((prev) => (prev ? { ...prev, [fieldKey]: null, [boxKey]: null } : null));
      setNonProblems((prev) =>
        [...prev, json.non_problem as PreviewNonProblem].sort(
          (a, b) => a.page_number - b.page_number || a.sort_order - b.sort_order
        )
      );
      setSlidePlansByPage((prev) => {
        const pk = String(pgNum);
        if (!prev[pk]) return prev;
        const copy = { ...prev };
        delete copy[pk];
        return copy;
      });
    } catch (e: any) {
      alert(e?.message || "개념 노트 분리 중 오류");
    } finally {
      setEditSaving(false);
    }
  };

  const canSplitProblemIntoTwoSubproblems = (prob: PreviewProblem | null | undefined): boolean => {
    if (!prob) return false;
    if (Number(prob.sub_num || 0) !== 0) return false;
    const hasTwoImgs = Boolean(prob.image_url && prob.image_2_url);
    if (hasTwoImgs) return true;
    const q = String(prob.question || "");
    if (/\(\s*3\s*\)/.test(q)) return false;
    const m1 = /(?:^|\n|\s)(\(\s*1\s*\))/.exec(q);
    if (!m1) return false;
    const idx1 = m1.index + (m1[0].length - m1[1].length);
    return /(?:^|\n|\s)\(\s*2\s*\)/.test(q.slice(idx1 + m1[1].length));
  };

  const splitProblemIntoTwoSubproblems = async (prob: PreviewProblem) => {
    if (sourceMeta?.edition_status === "PUBLISHED") {
      alert("정식 출간(PUBLISHED)된 교재의 문항은 직접 소문항으로 분리할 수 없습니다. 초안(DRAFT) 판본에서 분리해 주세요.");
      return;
    }
    if (
      !window.confirm(
        `p.${prob.page_number} · ${prob.question_number} 문항을 (1)번과 (2)번 소문항 2개로 분리할까요?\n(분리 후 소문항 간 간격 조절 및 구간 나누기를 바로 사용할 수 있습니다.)`
      )
    ) {
      return;
    }
    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "split_into_subproblems",
          question_id: prob.question_id,
          staging_id: prob.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: prob.page_number,
          question_number: prob.question_number,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "소문항 2개 분리 실패");
      }
      setEditingProb(null);
      if (selectedSourceKey) {
        await loadSourceData(selectedSourceKey, true);
      }
    } catch (e: any) {
      alert(e?.message || "소문항 분리 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const toggleNonProblemHidden = async (np: PreviewNonProblem, nextHidden: boolean) => {
    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_non_problem",
          non_problem_id: np.non_problem_id,
          batch_id: sourceMeta?.batch_id || null,
          is_hidden: nextHidden,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "비문항 표시 상태 변경 실패");
      }
      setNonProblems((prev) =>
        prev.map((item) => (item.non_problem_id === np.non_problem_id ? { ...item, is_hidden: nextHidden } : item))
      );
    } catch (e: any) {
      alert(e?.message || "비문항 숨김 처리 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const openMergeNpSelector = (np: PreviewNonProblem) => {
    if (mergingNpId === np.non_problem_id) {
      setMergingNpId("");
      return;
    }
    const samePage = problems.filter((p) => Number(p.page_number) === Number(np.page_number));
    if (samePage.length === 0) {
      alert("이 쪽에 편입할 대상 문항이 없습니다.");
      return;
    }
    const byRel = np.related_question_number
      ? samePage.find((p) => String(p.question_number).trim() === String(np.related_question_number).trim())
      : undefined;
    const preceding = samePage.filter((p) => (Number(p.sort_order) || 0) <= (Number(np.sort_order) || 9999));
    const defaultTarget = byRel || preceding[preceding.length - 1] || samePage[samePage.length - 1];
    setMergeTargetQid(defaultTarget.question_id);
    setMergeFormat("example_line");
    setMergingNpId(np.non_problem_id);
  };

  const executeMergeNonProblemIntoProblem = async (np: PreviewNonProblem) => {
    const targetProb = problems.find((p) => p.question_id === mergeTargetQid);
    if (!targetProb) {
      alert("편입할 대상 문항을 선택해 주세요.");
      return;
    }
    const rawContent = String(np.content || "").trim().replace(/^\[(예|예시)\]\s*/, "");
    const npImg = np.card_image_url || np.image_url || "";

    let nextQ2 = String(targetProb.question_2 || "").trim();
    let nextImg2 = targetProb.image_2_url || null;

    if (mergeFormat === "image_2" && npImg) {
      nextImg2 = npImg;
    } else if (mergeFormat === "example_line") {
      const exLine = `[예] ${rawContent}`;
      // 대상 문항 발문이 '3가지를 써 보세요', '2가지를 써 보세요' 등이고 아직 언더라인 필기선이 없으면 개수만큼 자동 추가
      const countMatch = String(targetProb.question || "").match(/([2-5])\s*가지(?:를|씩)?\s*써\s*보세요/);
      const alreadyHasUnderlines = /_{3,}|\[(?:언더라인|밑줄|필기선|풀이)/.test(nextQ2);
      const extraLines =
        countMatch && !alreadyHasUnderlines
          ? "\n" + Array.from({ length: Number(countMatch[1]) }, () => "___").join("\n")
          : "";
      nextQ2 = nextQ2 ? `${exLine}\n${nextQ2}` : `${exLine}${extraLines}`;
    } else {
      nextQ2 = nextQ2 ? `${nextQ2}\n${rawContent}` : rawContent;
    }

    setActionBusy(true);
    try {
      const probRes = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: targetProb.question_id,
          staging_id: targetProb.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: targetProb.page_number,
          question_number: targetProb.question_number,
          sub_num: targetProb.sub_num || 0,
          question_2: nextQ2 || null,
          ...(mergeFormat === "image_2" && npImg ? { image_2_url: nextImg2 } : {}),
        }),
      });
      const probJson = await probRes.json();
      if (!probRes.ok || !probJson?.success) {
        throw new Error(probJson?.error || "대상 문항에 내용 편입 실패");
      }

      const npRes = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_non_problem",
          non_problem_id: np.non_problem_id,
          batch_id: sourceMeta?.batch_id || null,
          is_hidden: true,
        }),
      });
      const npJson = await npRes.json();
      if (!npRes.ok || !npJson?.success) {
        throw new Error(npJson?.error || "기존 비문항 숨김 처리 실패");
      }

      const nextQid = String(probJson.question_id || targetProb.question_id);
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === targetProb.question_id
            ? {
                ...p,
                question_id: nextQid,
                question_2: nextQ2 || null,
                ...(mergeFormat === "image_2" && npImg ? { image_2_url: nextImg2 } : {}),
              }
            : p
        )
      );
      setNonProblems((prev) =>
        prev.map((item) => (item.non_problem_id === np.non_problem_id ? { ...item, is_hidden: true } : item))
      );
      setMergingNpId("");
    } catch (e: any) {
      alert(e?.message || "문항 편입 처리 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const isSlotSharedStemOnPage = (prob: PreviewProblem, slot: "img1" | "img2", pool: PreviewProblem[]): boolean => {
    const url = slot === "img1" ? prob.image_url : prob.image_2_url;
    if (!url) return false;
    const box = slot === "img1" ? prob.image_box : prob.image_2_box;
    if (box?.user_detached_shared) return false;
    const siblings = pool.filter(
      (other) =>
        other.question_id !== prob.question_id &&
        other.page_number === prob.page_number &&
        other.question_number === prob.question_number
    );
    if (siblings.length === 0) {
      if (box?.user_promoted_shared) return true;
      if (box && Object.prototype.hasOwnProperty.call(box, "is_shared_stem")) {
        return Boolean(box.is_shared_stem);
      }
      return slot === "img1" ? Boolean(prob.is_shared_stem) : Boolean(prob.is_shared_stem_2);
    }
    if (box?.user_promoted_shared) return true;
    if (siblings.some((s) => Boolean((slot === "img1" ? s.image_box : s.image_2_box)?.user_detached_shared))) {
      return false;
    }
    const nonEmptyUrls = [prob, ...siblings]
      .map((m) => (slot === "img1" ? m.image_url : m.image_2_url))
      .filter(Boolean) as string[];
    const distinctUrls = Array.from(new Set(nonEmptyUrls));
    if (distinctUrls.length !== 1 || nonEmptyUrls.length < 2) return false;
    return siblings.some((other) => (slot === "img1" ? other.image_url === url : other.image_2_url === url));
  };

  const hasOwnNonSharedImage = (prob: PreviewProblem, pool: PreviewProblem[]): boolean => {
    const own1 = Boolean(prob.image_url && !isSlotSharedStemOnPage(prob, "img1", pool));
    const own2 = Boolean(prob.image_2_url && !isSlotSharedStemOnPage(prob, "img2", pool));
    return own1 || own2;
  };

  const openImageMoveBar = (
    sourceProb: PreviewProblem,
    preferredOwnUrl?: string,
    explicitSlot?: "img1" | "img2",
    inModal = false,
    preferredMode?: "move" | "swap" | "copy",
    fromSharedArea = false
  ) => {
    if (
      movingImgState &&
      movingImgState.sourceQid === sourceProb.question_id &&
      Boolean(movingImgState.inModal) === inModal &&
      Boolean(movingImgState.fromSharedArea) === fromSharedArea &&
      (!explicitSlot || movingImgState.sourceSlot === explicitSlot)
    ) {
      setMovingImgState(null);
      return;
    }

    const allOthers = problems.filter((p) => p.question_id !== sourceProb.question_id);
    if (allOthers.length === 0) {
      alert("이 단원에 그림을 붙이거나 옮길 다른 문항/소문항이 없습니다.");
      return;
    }

    const samePagePool = problems.filter((p) => p.page_number === sourceProb.page_number);
    const samePageOthers = samePagePool.filter((p) => p.question_id !== sourceProb.question_id);

    let sourceSlot: "img1" | "img2" = explicitSlot || "img1";
    if (!explicitSlot) {
      if (preferredOwnUrl && sourceProb.image_url === preferredOwnUrl) {
        sourceSlot = "img1";
      } else if (preferredOwnUrl && sourceProb.image_2_url === preferredOwnUrl) {
        sourceSlot = "img2";
      } else if (sourceProb.image_2_url && isSlotSharedStemOnPage(sourceProb, "img1", samePagePool)) {
        sourceSlot = "img2";
      } else if (!sourceProb.image_url && sourceProb.image_2_url) {
        sourceSlot = "img2";
      }
    }

    // 1) 같은 쪽의 형제 소문항 중 개별 그림이 비어 있는 번호 우선 탐색
    const samePageSiblings = samePageOthers.filter((p) => p.question_number === sourceProb.question_number);
    const emptyPrevSib = [...samePageSiblings]
      .filter((p) => (p.sub_num || 0) < (sourceProb.sub_num || 0) && !hasOwnNonSharedImage(p, samePagePool))
      .pop();
    const emptyAnySib = samePageSiblings.find((p) => !hasOwnNonSharedImage(p, samePagePool));
    const prevSib = [...samePageSiblings].filter((p) => (p.sub_num || 0) < (sourceProb.sub_num || 0)).pop();

    // 2) 다른 쪽(특히 바로 다음 쪽 p.88 -> p.89 등)에 이어지는 같은 문항번호 소문항 탐색
    const crossPageSameQ = allOthers
      .filter((p) => p.page_number !== sourceProb.page_number && p.question_number === sourceProb.question_number)
      .sort((a, b) => {
        const distDiff = Math.abs(a.page_number - sourceProb.page_number) - Math.abs(b.page_number - sourceProb.page_number);
        if (distDiff !== 0) return distDiff;
        const aAfter = a.page_number > sourceProb.page_number ? 0 : 1;
        const bAfter = b.page_number > sourceProb.page_number ? 0 : 1;
        if (aAfter !== bAfter) return aAfter - bAfter;
        return (a.sub_num || 0) - (b.sub_num || 0);
      });

    const nextAdjacentOthers = allOthers
      .filter((p) => p.page_number > sourceProb.page_number)
      .sort((a, b) => a.page_number - b.page_number || (a.sort_order || 0) - (b.sort_order || 0));

    let defaultTarget: PreviewProblem;
    if (samePageOthers.length === 0) {
      defaultTarget = crossPageSameQ[0] || nextAdjacentOthers[0] || allOthers[0];
    } else if (preferredMode === "copy" && samePageSiblings.length === 0 && crossPageSameQ.length > 0) {
      defaultTarget = crossPageSameQ[0];
    } else {
      defaultTarget = emptyPrevSib || emptyAnySib || prevSib || samePageSiblings[0] || samePageOthers[0];
    }

    const isCrossPage = defaultTarget.page_number !== sourceProb.page_number;
    const hasMissingSibOnSamePage = Boolean(!isCrossPage && (emptyPrevSib || emptyAnySib));
    const resolvedMode: "move" | "swap" | "copy" =
      preferredMode || (isCrossPage || !hasMissingSibOnSamePage ? "copy" : "move");
    const resolvedTargetSlot: "img1" | "shared_main" | "img2" | "auto" =
      fromSharedArea
        ? "shared_main"
        : resolvedMode === "copy"
          ? "img1"
          : "auto";

    setLastImgTransferNotice(null);
    setMovingImgState({
      sourceQid: sourceProb.question_id,
      sourceSlot,
      targetPage: defaultTarget.page_number,
      targetQid: defaultTarget.question_id,
      targetSlot: resolvedTargetSlot,
      mode: resolvedMode,
      inModal,
      fromSharedArea,
    });
  };

  const executeImageTransferBetweenProblems = async () => {
    if (!movingImgState) return;
    const srcProbBase = problems.find((p) => p.question_id === movingImgState.sourceQid);
    const dstProb = problems.find((p) => p.question_id === movingImgState.targetQid);
    if (!srcProbBase || !dstProb || srcProbBase.question_id === dstProb.question_id) return;

    // 모달 안에서 실행한 경우 현재 편집 폼의 최신 이미지·박스 상태를 기준으로 반영
    const srcProb: PreviewProblem =
      movingImgState.inModal && editingProb && editingProb.question_id === srcProbBase.question_id
        ? {
            ...srcProbBase,
            image_url: probForm.image_url.trim() || null,
            image_2_url: probForm.image_2_url.trim() || null,
            image_box: probForm.image_url.trim() ? probForm.image_box : null,
            image_2_box: probForm.image_2_url.trim() ? probForm.image_2_box : null,
          }
        : srcProbBase;

    const srcUrl = movingImgState.sourceSlot === "img1" ? srcProb.image_url : srcProb.image_2_url;
    const srcBoxRaw = movingImgState.sourceSlot === "img1" ? srcProb.image_box : srcProb.image_2_box;
    if (!srcUrl) {
      alert("붙이거나 이동할 이미지가 비어 있습니다.");
      return;
    }

    const dstPagePool = problems.filter((p) => p.page_number === dstProb.page_number);
    const srcPagePool = problems.filter((p) => p.page_number === srcProb.page_number);
    const dstImg1IsShared = isSlotSharedStemOnPage(dstProb, "img1", dstPagePool);
    const dstImg2IsShared = isSlotSharedStemOnPage(dstProb, "img2", dstPagePool);

    const wantSharedMain = movingImgState.mode !== "swap" && movingImgState.targetSlot === "shared_main";
    const srcBoxPrepared =
      srcBoxRaw && typeof srcBoxRaw === "object"
        ? {
            ...srcBoxRaw,
            is_shared_stem: wantSharedMain,
            user_promoted_shared: wantSharedMain,
            user_detached_shared: !wantSharedMain,
          }
        : {
            is_shared_stem: wantSharedMain,
            user_promoted_shared: wantSharedMain,
            user_detached_shared: !wantSharedMain,
          };

    let nextDstImg1 = dstProb.image_url;
    let nextDstImg2 = dstProb.image_2_url;
    let nextDstBox1: Record<string, any> | null = dstProb.image_box || null;
    let nextDstBox2: Record<string, any> | null = dstProb.image_2_box || null;
    let swappedOutUrl: string | null = null;
    let swappedOutBox: Record<string, any> | null = null;

    const dstLbl = `p.${dstProb.page_number} · ${dstProb.question_number}${dstProb.sub_num ? `(${dstProb.sub_num})` : ""}번`;

    if (movingImgState.mode === "swap") {
      let dstSlot: "img1" | "img2";
      if (!dstImg1IsShared && dstProb.image_url) dstSlot = "img1";
      else if (!dstImg2IsShared && dstProb.image_2_url) dstSlot = "img2";
      else dstSlot = dstImg1IsShared ? "img2" : "img1";

      swappedOutUrl = dstSlot === "img1" ? dstProb.image_url : dstProb.image_2_url;
      const rawSwapBox = dstSlot === "img1" ? dstProb.image_box : dstProb.image_2_box;
      swappedOutBox = rawSwapBox && typeof rawSwapBox === "object" ? { ...rawSwapBox, is_shared_stem: false } : null;

      if (dstSlot === "img1") {
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      } else {
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      }
    } else if (movingImgState.targetSlot === "img1" || movingImgState.targetSlot === "shared_main") {
      // 메인 이미지(상단 1번) 또는 공통발문 대표 이미지로 붙이기:
      // 대상 문항의 1번 슬롯에 이미 다른 개별 그림이 있고 2번 슬롯이 비어 있으면 기존 1번 그림을 2번 슬롯(아래)으로 자동 이동하여 보존!
      if (!dstProb.image_url || dstProb.image_url === srcUrl) {
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      } else if (!dstProb.image_2_url || dstProb.image_2_url === srcUrl) {
        nextDstImg2 = dstProb.image_url;
        nextDstBox2 =
          dstProb.image_box && typeof dstProb.image_box === "object"
            ? { ...dstProb.image_box, is_shared_stem: false, user_detached_shared: true, user_promoted_shared: false }
            : { is_shared_stem: false, user_detached_shared: true };
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      } else {
        if (
          !window.confirm(
            `${dstLbl}의 메인(1번)과 보조(2번) 이미지 자리가 모두 차 있습니다.\n상단 메인(1번) 이미지를 이 그림으로 교체할까요?`
          )
        ) {
          return;
        }
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      }
    } else if (movingImgState.targetSlot === "img2") {
      // 보조 이미지(하단 2번)로 붙이기:
      // 만약 1번이 비어 있고 2번에만 기존 그림이 있다면 기존 2번 그림을 1번(상단)으로 올리고 새 그림을 2번(하단)에 배치해 둘 다 보존
      if (!dstProb.image_2_url || dstProb.image_2_url === srcUrl) {
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      } else if (!dstProb.image_url) {
        nextDstImg1 = dstProb.image_2_url;
        nextDstBox1 = dstProb.image_2_box || null;
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      } else {
        if (
          !window.confirm(
            `${dstLbl}의 보조(2번) 이미지 자리에 이미 다른 그림이 있습니다. 덮어쓸까요?`
          )
        ) {
          return;
        }
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      }
    } else {
      // "auto": 빈 슬롯 자동 선택 (공통발문 슬롯은 덮어쓰지 않음)
      const autoSlot: "img1" | "img2" =
        !dstImg1IsShared && !dstProb.image_url
          ? "img1"
          : !dstImg2IsShared && !dstProb.image_2_url
            ? "img2"
            : dstImg1IsShared
              ? "img2"
              : "img2";
      const existingAutoUrl = autoSlot === "img1" ? dstProb.image_url : dstProb.image_2_url;
      if (existingAutoUrl && existingAutoUrl !== srcUrl) {
        if (
          !window.confirm(
            `${dstLbl}의 ${autoSlot === "img1" ? "메인(1번)" : "보조(2번)"} 이미지 자리에 이미 다른 그림이 있습니다. 덮어쓸까요?`
          )
        ) {
          return;
        }
      }
      if (autoSlot === "img1") {
        nextDstImg1 = srcUrl;
        nextDstBox1 = srcBoxPrepared;
      } else {
        nextDstImg2 = srcUrl;
        nextDstBox2 = srcBoxPrepared;
      }
    }

    const replacementForSrcUrl =
      movingImgState.mode === "copy" ? srcUrl : movingImgState.mode === "swap" ? swappedOutUrl : null;
    const replacementForSrcBox =
      movingImgState.mode === "copy" ? srcBoxRaw || null : movingImgState.mode === "swap" ? swappedOutBox : null;

    let nextSrcImg1 = movingImgState.sourceSlot === "img1" ? replacementForSrcUrl : srcProb.image_url;
    let nextSrcImg2 = movingImgState.sourceSlot === "img2" ? replacementForSrcUrl : srcProb.image_2_url;
    let nextSrcBox1 = movingImgState.sourceSlot === "img1" ? replacementForSrcBox : srcProb.image_box || null;
    let nextSrcBox2 = movingImgState.sourceSlot === "img2" ? replacementForSrcBox : srcProb.image_2_box || null;

    // 원본 문항에서 메인 이미지가 비워졌고 보조 이미지(비공통)만 남은 경우 메인 슬롯으로 자연스럽게 당김
    if (!nextSrcImg1 && nextSrcImg2 && !isSlotSharedStemOnPage(srcProb, "img2", srcPagePool)) {
      nextSrcImg1 = nextSrcImg2;
      nextSrcBox1 = nextSrcBox2;
      nextSrcImg2 = null;
      nextSrcBox2 = null;
    }

    setActionBusy(true);
    try {
      const dstRes = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: dstProb.question_id,
          staging_id: dstProb.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: dstProb.page_number,
          question_number: dstProb.question_number,
          sub_num: dstProb.sub_num || 0,
          image_url: nextDstImg1,
          image_2_url: nextDstImg2,
          image_box: nextDstImg1 ? nextDstBox1 : null,
          image_2_box: nextDstImg2 ? nextDstBox2 : null,
        }),
      });
      const dstJson = await dstRes.json();
      if (!dstRes.ok || !dstJson?.success) {
        throw new Error(dstJson?.error || "대상 문항으로 그림 저장 실패");
      }
      const nextDstQid = String(dstJson.question_id || dstProb.question_id);

      // 공통발문 대표 이미지로 붙인 경우 대상 쪽의 같은 문항번호 형제 소문항들에도 동기화
      const syncedSiblingUpdates = new Map<
        string,
        {
          question_id: string;
          image_url: string | null;
          image_2_url: string | null;
          image_box: Record<string, any> | null;
          image_2_box: Record<string, any> | null;
        }
      >();
      if (wantSharedMain) {
        const dstSamePageSibs = dstPagePool.filter(
          (s) => s.question_id !== dstProb.question_id && s.question_number === dstProb.question_number
        );
        for (const sib of dstSamePageSibs) {
          let sibImg1: string | null = srcUrl;
          let sibBox1: Record<string, any> | null = srcBoxPrepared;
          let sibImg2 = sib.image_2_url;
          let sibBox2: Record<string, any> | null = sib.image_2_box || null;
          if (sib.image_url && sib.image_url !== srcUrl && !sib.image_2_url) {
            sibImg2 = sib.image_url;
            sibBox2 =
              sib.image_box && typeof sib.image_box === "object"
                ? { ...sib.image_box, is_shared_stem: false, user_detached_shared: true }
                : { is_shared_stem: false, user_detached_shared: true };
          }
          const sibRes = await fetch("/api/board-preview", {
            method: "PATCH",
            headers: await authHeaders(),
            body: JSON.stringify({
              action: "update_problem",
              question_id: sib.question_id,
              staging_id: sib.staging_id || null,
              book_id: sourceMeta?.book_id || null,
              batch_id: sourceMeta?.batch_id || null,
              page_number: sib.page_number,
              question_number: sib.question_number,
              sub_num: sib.sub_num || 0,
              image_url: sibImg1,
              image_2_url: sibImg2,
              image_box: sibBox1,
              image_2_box: sibImg2 ? sibBox2 : null,
            }),
          });
          const sibJson = await sibRes.json().catch(() => null);
          if (sibRes.ok && sibJson?.success) {
            syncedSiblingUpdates.set(sib.question_id, {
              question_id: String(sibJson.question_id || sib.question_id),
              image_url: sibImg1,
              image_2_url: sibImg2,
              image_box: sibBox1,
              image_2_box: sibImg2 ? sibBox2 : null,
            });
          }
        }
      }

      let nextSrcQid = srcProb.question_id;
      if (movingImgState.mode !== "copy") {
        const srcRes = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_problem",
            question_id: srcProb.question_id,
            staging_id: srcProb.staging_id || null,
            book_id: sourceMeta?.book_id || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: srcProb.page_number,
            question_number: srcProb.question_number,
            sub_num: srcProb.sub_num || 0,
            image_url: nextSrcImg1,
            image_2_url: nextSrcImg2,
            image_box: nextSrcImg1 ? nextSrcBox1 : null,
            image_2_box: nextSrcImg2 ? nextSrcBox2 : null,
          }),
        });
        const srcJson = await srcRes.json();
        if (!srcRes.ok || !srcJson?.success) {
          throw new Error(srcJson?.error || "원본 문항의 그림 정리 실패");
        }
        nextSrcQid = String(srcJson.question_id || srcProb.question_id);
      }

      const nextDstIsShared1 = Boolean(
        nextDstImg1 && nextDstBox1 && !nextDstBox1.user_detached_shared && Boolean(nextDstBox1.is_shared_stem)
      );
      const nextDstIsShared2 = Boolean(
        nextDstImg2 && nextDstBox2 && !nextDstBox2.user_detached_shared && Boolean(nextDstBox2.is_shared_stem)
      );

      setProblems((prev) =>
        prev.map((p) => {
          if (p.question_id === dstProb.question_id) {
            return {
              ...p,
              question_id: nextDstQid,
              image_url: nextDstImg1,
              image_2_url: nextDstImg2,
              image_box: nextDstImg1 ? nextDstBox1 : null,
              image_2_box: nextDstImg2 ? nextDstBox2 : null,
              is_shared_stem: nextDstIsShared1,
              is_shared_stem_2: nextDstIsShared2,
            };
          }
          const sibUpd = syncedSiblingUpdates.get(p.question_id);
          if (sibUpd) {
            return {
              ...p,
              question_id: sibUpd.question_id,
              image_url: sibUpd.image_url,
              image_2_url: sibUpd.image_2_url,
              image_box: sibUpd.image_box,
              image_2_box: sibUpd.image_2_box,
              is_shared_stem: true,
            };
          }
          if (movingImgState.mode !== "copy" && p.question_id === srcProb.question_id) {
            return {
              ...p,
              question_id: nextSrcQid,
              image_url: nextSrcImg1,
              image_2_url: nextSrcImg2,
              image_box: nextSrcImg1 ? nextSrcBox1 : null,
              image_2_box: nextSrcImg2 ? nextSrcBox2 : null,
              is_shared_stem: Boolean(nextSrcImg1 && nextSrcBox1?.is_shared_stem && !nextSrcBox1?.user_detached_shared),
              is_shared_stem_2: Boolean(
                nextSrcImg2 && nextSrcBox2?.is_shared_stem && !nextSrcBox2?.user_detached_shared
              ),
            };
          }
          return p;
        })
      );

      if (editingProb && editingProb.question_id === srcProb.question_id && movingImgState.mode !== "copy") {
        setEditingProb((prev) =>
          prev
            ? {
                ...prev,
                question_id: nextSrcQid,
                image_url: nextSrcImg1,
                image_2_url: nextSrcImg2,
                image_box: nextSrcImg1 ? nextSrcBox1 : null,
                image_2_box: nextSrcImg2 ? nextSrcBox2 : null,
              }
            : null
        );
        setProbForm((prev) => ({
          ...prev,
          image_url: nextSrcImg1 || "",
          image_2_url: nextSrcImg2 || "",
          image_box: nextSrcImg1 ? nextSrcBox1 : null,
          image_2_box: nextSrcImg2 ? nextSrcBox2 : null,
        }));
      }

      const actionVerb =
        movingImgState.mode === "copy"
          ? wantSharedMain
            ? "공통발문 대표 이미지로 붙였습니다"
            : movingImgState.targetSlot === "img2"
              ? "보조(하단) 이미지로 붙였습니다"
              : "메인(상단) 이미지로 붙였습니다"
          : movingImgState.mode === "swap"
            ? "그림을 맞교환했습니다"
            : "그림을 이동했습니다";

      setLastImgTransferNotice({
        message: `✅ ${dstLbl}에 ${actionVerb}.`,
        targetPage: dstProb.page_number,
      });
      setMovingImgState(null);
    } catch (e: any) {
      alert(e?.message || "문항 간 그림 붙이기/이동 처리 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const openQuickNumEditor = (
    prob: PreviewProblem,
    scope: "header" | "sub" = "header",
    groupProbs?: PreviewProblem[]
  ) => {
    if (sourceMeta?.edition_status === "PUBLISHED") return;
    if (
      quickNumEditState &&
      quickNumEditState.targetQid === prob.question_id &&
      quickNumEditState.scope === scope
    ) {
      setQuickNumEditState(null);
      return;
    }
    const pageProbs = sortClientPreviewProblems(
      problems.filter((p) => p.page_number === prob.page_number)
    );
    const isAnchorCheckOrChallenge = /^(?:확인|도전)/.test(String(prob.question_number || "").trim());
    const naturalPeers = isAnchorCheckOrChallenge
      ? pageProbs
      : pageProbs.filter((p) => !/^(?:확인|도전)/.test(String(p.question_number || "").trim()));
    const defaultBundle =
      naturalPeers.length >= 2
        ? naturalPeers.map((p) => p.question_id)
        : pageProbs.map((p) => p.question_id);
    const grp = groupProbs && groupProbs.length > 0 ? groupProbs : [prob];
    const origSub = Number(prob.sub_num) || 0;
    setQuickNumEditState({
      targetQid: prob.question_id,
      scope,
      groupQids: grp.map((p) => p.question_id),
      page_number: String(prob.page_number || 1),
      question_number: String(prob.question_number || "1"),
      sub_num: origSub > 0 ? String(origSub) : "",
      bundleQids: defaultBundle,
      syncMarkerInText: true,
    });
  };

  const applyQuickPlacementUpdates = async (
    patches: Array<{
      prob: PreviewProblem;
      nextPage: number;
      nextQNum: string;
      nextSub: number;
      nextQuestion?: string;
    }>
  ) => {
    if (patches.length === 0) return;
    setActionBusy(true);
    try {
      const resultsByOldQid = new Map<
        string,
        {
          nextQid: string;
          page_number: number;
          question_number: string;
          sub_num: number;
          sort_order: number;
          nextQuestion?: string;
        }
      >();
      const mergedShifts: Record<string, number> = {};

      for (const item of patches) {
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_problem",
            question_id: item.prob.question_id,
            staging_id: item.prob.staging_id || null,
            book_id: sourceMeta?.book_id || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: item.prob.page_number,
            question_number: item.prob.question_number,
            sub_num: item.prob.sub_num || 0,
            next_page_number: item.nextPage,
            next_question_number: item.nextQNum,
            next_sub_num: item.nextSub,
            ...(item.nextQuestion !== undefined ? { question: item.nextQuestion } : {}),
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "문항 번호 수정에 실패했습니다.");
        }
        const nextQid = String(json.question_id || item.prob.question_id);
        const appliedPage = Number(json.page_number) || item.nextPage;
        const appliedQNum = String(json.question_number || item.nextQNum).trim();
        const appliedSub =
          json.sub_num !== undefined && json.sub_num !== null ? Number(json.sub_num) || 0 : item.nextSub;
        const appliedSort = Number(json.sort_order) || item.prob.sort_order;

        if (json.shifted_sort_orders && typeof json.shifted_sort_orders === "object") {
          for (const [k, v] of Object.entries(json.shifted_sort_orders)) {
            const numV = Number(v);
            if (Number.isFinite(numV)) mergedShifts[k] = numV;
          }
        }
        resultsByOldQid.set(item.prob.question_id, {
          nextQid,
          page_number: appliedPage,
          question_number: appliedQNum,
          sub_num: appliedSub,
          sort_order: appliedSort,
          nextQuestion: item.nextQuestion,
        });
      }

      setProblems((prev) =>
        sortClientPreviewProblems(
          prev.map((pr) => {
            const upd = resultsByOldQid.get(pr.question_id);
            if (upd) {
              const latestShift = mergedShifts[upd.nextQid] ?? mergedShifts[pr.question_id];
              return {
                ...pr,
                question_id: upd.nextQid,
                page_number: upd.page_number,
                final_printed_page: String(upd.page_number),
                question_number: upd.question_number,
                sub_num: upd.sub_num,
                sort_order: latestShift ?? upd.sort_order,
                ...(upd.nextQuestion !== undefined ? { question: upd.nextQuestion } : {}),
              };
            }
            const sh = mergedShifts[pr.question_id];
            if (sh !== undefined) {
              return { ...pr, sort_order: sh };
            }
            return pr;
          })
        )
      );

      const firstTargetPage = patches[0]?.nextPage;
      if (firstTargetPage && firstTargetPage !== selectedPage) {
        setSelectedPage(firstTargetPage);
        setSlideCursor(0);
      }
      setQuickNumEditState(null);
    } catch (e: any) {
      alert(e?.message || "문항 번호 저장 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleSaveQuickNumEdit = async (anchorProb: PreviewProblem) => {
    if (!quickNumEditState) return;
    const nextPage = parseInt(String(quickNumEditState.page_number || "").trim(), 10);
    if (!Number.isFinite(nextPage) || nextPage < 1 || nextPage > 9999) {
      alert("유효한 페이지(쪽) 번호(1~9999)를 입력해 주세요.");
      return;
    }
    const nextQNum = String(quickNumEditState.question_number || "").trim();
    if (!nextQNum) {
      alert("메인 문항 번호를 입력해 주세요. (예: Q, 1, 2, 확인1, 도전1)");
      return;
    }
    const rawSub = String(quickNumEditState.sub_num || "").trim();
    const nextSub = rawSub === "" ? 0 : parseInt(rawSub, 10);
    if (!Number.isFinite(nextSub) || nextSub < 0 || nextSub > 99) {
      alert("서브 번호는 0~99 사이의 숫자로 입력해 주세요. (단일 문항은 비우거나 0)");
      return;
    }

    const groupMembers =
      quickNumEditState.scope === "header" && quickNumEditState.groupQids.length >= 2
        ? sortClientPreviewProblems(
            problems.filter((p) => quickNumEditState.groupQids.includes(p.question_id))
          )
        : [];

    if (groupMembers.length >= 2) {
      await applyQuickPlacementUpdates(
        groupMembers.map((m) => ({
          prob: m,
          nextPage,
          nextQNum,
          nextSub: Number(m.sub_num) || 0,
        }))
      );
      return;
    }

    const origSub = Number(anchorProb.sub_num) || 0;
    let nextQuestionText: string | undefined = undefined;
    if (
      quickNumEditState.syncMarkerInText &&
      origSub > 0 &&
      nextSub > 0 &&
      origSub !== nextSub
    ) {
      const markerRe = new RegExp(`(^|\\n|\\s)\\(\\s*${origSub}\\s*\\)`);
      if (markerRe.test(anchorProb.question || "")) {
        nextQuestionText = (anchorProb.question || "").replace(markerRe, `$1(${nextSub})`);
      }
    }

    await applyQuickPlacementUpdates([
      {
        prob: anchorProb,
        nextPage,
        nextQNum,
        nextSub,
        nextQuestion: nextQuestionText,
      },
    ]);
  };

  const handleQuickBundleOnPage = async (pageNum: number, targetMainQNum: string) => {
    if (!quickNumEditState) return;
    const cleanMain = String(targetMainQNum || "").trim();
    if (!cleanMain) {
      alert("묶을 대표 문항 번호를 입력해 주세요. (예: Q, 1, 확인1)");
      return;
    }
    const pageProbs = sortClientPreviewProblems(problems.filter((p) => p.page_number === pageNum));
    const selected = pageProbs.filter((p) => quickNumEditState.bundleQids.includes(p.question_id));
    if (selected.length < 2) {
      alert("서브 (1), (2)…로 묶을 문항을 2개 이상 선택해 주세요.");
      return;
    }

    let subCounter = 0;
    let prevNestedGroupKey = "";
    const patches = selected.map((pr) => {
      const ssub = Number(pr.sub_sub_num) || 0;
      const curGroupKey = `${pr.question_number}#${pr.sub_num || 0}`;
      if (ssub > 0 && curGroupKey === prevNestedGroupKey && subCounter > 0) {
        return { prob: pr, nextPage: pageNum, nextQNum: cleanMain, nextSub: subCounter };
      }
      subCounter += 1;
      prevNestedGroupKey = ssub > 0 ? curGroupKey : "";
      return { prob: pr, nextPage: pageNum, nextQNum: cleanMain, nextSub: subCounter };
    });

    await applyQuickPlacementUpdates(patches);
  };

  const handleToggleQuestion2BetweenImages = async (prob: PreviewProblem) => {
    if (!prob.image_url || !prob.image_2_url || sourceMeta?.edition_status === "PUBLISHED") return;
    const curBetween = shouldPlaceQuestion2BetweenImages(prob, prob.question_2);
    const nextBetween = !curBetween;
    const nextBox2 = { ...(prob.image_2_box || {}), q2_between_images: nextBetween };
    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: prob.question_id,
          staging_id: prob.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: prob.page_number,
          question_number: prob.question_number,
          sub_num: prob.sub_num || 0,
          image_2_url: prob.image_2_url,
          image_2_box: nextBox2,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "텍스트 배치 위치 변경 실패");
      }
      const nextQid = String(json.question_id || prob.question_id);
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === prob.question_id
            ? { ...p, question_id: nextQid, image_2_box: nextBox2 }
            : p
        )
      );
    } catch (e: any) {
      alert(e?.message || "텍스트 배치 위치 변경 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleDualImagesHorizontal = async (prob: PreviewProblem) => {
    if (!prob.image_url || !prob.image_2_url || sourceMeta?.edition_status === "PUBLISHED") return;
    const curHoriz = shouldPlaceDualImagesHorizontally(prob);
    const nextLayout: "row" | "col" = curHoriz ? "col" : "row";
    const x1a = Number(prob.image_box?.x1);
    const x1b = Number(prob.image_2_box?.x1);
    const shouldAutoSwap =
      nextLayout === "row" &&
      !prob.image_2_box?.user_ordered_dual &&
      Number.isFinite(x1a) &&
      Number.isFinite(x1b) &&
      x1a > x1b + 12;

    const nextImg1 = shouldAutoSwap ? prob.image_2_url : prob.image_url;
    const nextImg2 = shouldAutoSwap ? prob.image_url : prob.image_2_url;
    const baseBox1 = shouldAutoSwap ? { ...(prob.image_2_box || {}) } : prob.image_box;
    const rawBaseBox2 = shouldAutoSwap ? { ...(prob.image_box || {}) } : { ...(prob.image_2_box || {}) };
    if (baseBox1 && typeof baseBox1 === "object") {
      delete (baseBox1 as Record<string, any>).dual_image_layout;
      delete (baseBox1 as Record<string, any>).dual_image_gap_px;
      delete (baseBox1 as Record<string, any>).user_ordered_dual;
    }
    const nextBox2: Record<string, any> = {
      ...rawBaseBox2,
      dual_image_layout: nextLayout,
      ...(nextLayout === "row" ? { q2_between_images: false } : {}),
      ...(shouldAutoSwap ? { user_ordered_dual: true } : {}),
    };

    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: prob.question_id,
          staging_id: prob.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: prob.page_number,
          question_number: prob.question_number,
          sub_num: prob.sub_num || 0,
          image_url: nextImg1,
          image_box: baseBox1 || null,
          image_2_url: nextImg2,
          image_2_box: nextBox2,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "이미지 가로/세로 배치 변경 실패");
      }
      const nextQid = String(json.question_id || prob.question_id);
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === prob.question_id
            ? {
                ...p,
                question_id: nextQid,
                image_url: nextImg1,
                image_box: baseBox1 || null,
                image_2_url: nextImg2,
                image_2_box: nextBox2,
              }
            : p
        )
      );
    } catch (e: any) {
      alert(e?.message || "이미지 가로/세로 배치 변경 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleSwapDualImages = async (prob: PreviewProblem) => {
    if (!prob.image_url || !prob.image_2_url || sourceMeta?.edition_status === "PUBLISHED") return;
    const prevLayout = prob.image_2_box?.dual_image_layout;
    const prevGap = prob.image_2_box?.dual_image_gap_px;
    const prevBetween = prob.image_2_box?.q2_between_images;

    const nextBox1: Record<string, any> | null = prob.image_2_box ? { ...prob.image_2_box } : null;
    if (nextBox1) {
      delete nextBox1.dual_image_layout;
      delete nextBox1.dual_image_gap_px;
      delete nextBox1.user_ordered_dual;
      delete nextBox1.q2_between_images;
    }
    const nextBox2: Record<string, any> = {
      ...(prob.image_box || {}),
      user_ordered_dual: true,
      ...(prevLayout ? { dual_image_layout: prevLayout } : {}),
      ...(prevGap !== undefined ? { dual_image_gap_px: prevGap } : {}),
      ...(typeof prevBetween === "boolean" ? { q2_between_images: prevBetween } : {}),
    };
    const nextImg1 = prob.image_2_url;
    const nextImg2 = prob.image_url;

    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: prob.question_id,
          staging_id: prob.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: prob.page_number,
          question_number: prob.question_number,
          sub_num: prob.sub_num || 0,
          image_url: nextImg1,
          image_box: nextBox1,
          image_2_url: nextImg2,
          image_2_box: nextBox2,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "이미지 순서 변경 실패");
      }
      const nextQid = String(json.question_id || prob.question_id);
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === prob.question_id
            ? {
                ...p,
                question_id: nextQid,
                image_url: nextImg1,
                image_box: nextBox1,
                image_2_url: nextImg2,
                image_2_box: nextBox2,
              }
            : p
        )
      );
    } catch (e: any) {
      alert(e?.message || "이미지 순서 변경 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleCycleDualImagesGap = async (prob: PreviewProblem) => {
    if (!prob.image_url || !prob.image_2_url || sourceMeta?.edition_status === "PUBLISHED") return;
    const curGap = getDualImagesGapPx(prob);
    const nextGap = curGap < 44 ? 64 : curGap < 110 ? 148 : 28;
    const nextBox2: Record<string, any> = {
      ...(prob.image_2_box || {}),
      dual_image_layout: "row",
      dual_image_gap_px: nextGap,
    };
    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "update_problem",
          question_id: prob.question_id,
          staging_id: prob.staging_id || null,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          page_number: prob.page_number,
          question_number: prob.question_number,
          sub_num: prob.sub_num || 0,
          image_2_url: prob.image_2_url,
          image_2_box: nextBox2,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "가로 이미지 간격 변경 실패");
      }
      const nextQid = String(json.question_id || prob.question_id);
      setProblems((prev) =>
        prev.map((p) =>
          p.question_id === prob.question_id
            ? { ...p, question_id: nextQid, image_2_box: nextBox2 }
            : p
        )
      );
    } catch (e: any) {
      alert(e?.message || "가로 이미지 간격 변경 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleQuickUnbundleToSequential = async (pageNum: number, memberQids: string[]) => {
    const targets = sortClientPreviewProblems(
      problems.filter((p) => p.page_number === pageNum && memberQids.includes(p.question_id))
    );
    if (targets.length < 2) return;
    await applyQuickPlacementUpdates(
      targets.map((pr, idx) => ({
        prob: pr,
        nextPage: pageNum,
        nextQNum: String(idx + 1),
        nextSub: 0,
      }))
    );
  };

  const handleToggleHideQuestionNumber = async (
    anchorProb: PreviewProblem,
    target: "badge" | "sub" = "badge"
  ) => {
    if (sourceMeta?.edition_status === "PUBLISHED") return;
    const targets =
      target === "badge"
        ? problems.filter(
            (p) =>
              p.page_number === anchorProb.page_number &&
              String(p.question_number || "").trim() === String(anchorProb.question_number || "").trim()
          )
        : [anchorProb];
    const effTargets = targets.length > 0 ? targets : [anchorProb];
    const currentlyHidden =
      target === "badge"
        ? effTargets.some((p) => hasHideBadgeTag(p.question))
        : effTargets.some((p) => hasHideSubNumTag(p.question) || hasHideSubNumTag(p.question_2));
    const nextHidden = !currentlyHidden;

    setActionBusy(true);
    try {
      const updatedMap = new Map<string, { nextQid: string; question: string; question_2: string | null }>();
      for (const pr of effTargets) {
        const nextQ = applyNumberVisibilityTags(pr.question || "", {
          hideBadge: target === "badge" ? nextHidden : hasHideBadgeTag(pr.question),
          hideSubNum:
            target === "sub" ? nextHidden : hasHideSubNumTag(pr.question) || hasHideSubNumTag(pr.question_2),
        });
        const nextQ2 =
          target === "sub" && pr.question_2 ? stripNumberVisibilityTags(pr.question_2) : pr.question_2;
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_problem",
            question_id: pr.question_id,
            staging_id: pr.staging_id || null,
            book_id: sourceMeta?.book_id || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: pr.page_number,
            question_number: pr.question_number,
            sub_num: pr.sub_num || 0,
            question: nextQ,
            ...(nextQ2 !== pr.question_2 ? { question_2: nextQ2 } : {}),
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "문항 번호 숨김 설정 저장 실패");
        }
        updatedMap.set(pr.question_id, {
          nextQid: String(json.question_id || pr.question_id),
          question: nextQ,
          question_2: nextQ2,
        });
      }
      setProblems((prev) =>
        prev.map((p) => {
          const upd = updatedMap.get(p.question_id);
          return upd
            ? { ...p, question_id: upd.nextQid, question: upd.question, question_2: upd.question_2 }
            : p;
        })
      );
    } catch (e: any) {
      alert(e?.message || "문항 번호 숨김 상태 변경 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleCheckboxBadge = async (anchorProb: PreviewProblem, wholePage = false) => {
    if (sourceMeta?.edition_status === "PUBLISHED") return;
    const targets = wholePage
      ? problems.filter((p) => p.page_number === anchorProb.page_number)
      : problems.filter(
          (p) =>
            p.page_number === anchorProb.page_number &&
            String(p.question_number || "").trim() === String(anchorProb.question_number || "").trim()
        );
    const effTargets = targets.length > 0 ? targets : [anchorProb];
    const currentlyCheckbox = wholePage
      ? effTargets.every((p) =>
          resolveEffectiveCheckboxBadge(p.question, p.corner_name || p.sub_unit, p.question_number)
        )
      : effTargets.some((p) =>
          resolveEffectiveCheckboxBadge(p.question, p.corner_name || p.sub_unit, p.question_number)
        );
    const nextCheckbox = !currentlyCheckbox;

    setActionBusy(true);
    try {
      const updatedMap = new Map<string, { nextQid: string; question: string }>();
      for (const pr of effTargets) {
        const nextQ = applyNumberVisibilityTags(pr.question || "", {
          hideBadge: nextCheckbox ? false : hasHideBadgeTag(pr.question),
          checkboxBadge: nextCheckbox,
          isConceptCheckAuto: isAutoConceptCheckBadgeTarget(
            pr.corner_name || pr.sub_unit,
            pr.question_number
          ),
          hideSubNum: hasHideSubNumTag(pr.question) || hasHideSubNumTag(pr.question_2),
        });
        if (nextQ === (pr.question || "")) continue;
        const res = await fetch("/api/board-preview", {
          method: "PATCH",
          headers: await authHeaders(),
          body: JSON.stringify({
            action: "update_problem",
            question_id: pr.question_id,
            staging_id: pr.staging_id || null,
            book_id: sourceMeta?.book_id || null,
            batch_id: sourceMeta?.batch_id || null,
            page_number: pr.page_number,
            question_number: pr.question_number,
            sub_num: pr.sub_num || 0,
            question: nextQ,
          }),
        });
        const json = await res.json();
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "체크박스 배지 설정 저장 실패");
        }
        updatedMap.set(pr.question_id, {
          nextQid: String(json.question_id || pr.question_id),
          question: nextQ,
        });
      }
      if (updatedMap.size > 0) {
        setProblems((prev) =>
          prev.map((p) => {
            const upd = updatedMap.get(p.question_id);
            return upd ? { ...p, question_id: upd.nextQid, question: upd.question } : p;
          })
        );
      }
    } catch (e: any) {
      alert(e?.message || "체크박스 배지 상태 변경 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const renderQuickNumEditorBar = (anchorProb: PreviewProblem, scope: "header" | "sub" = "header") => (
    <QuickNumEditorBar
      anchorProb={anchorProb}
      scope={scope}
      quickNumEditState={quickNumEditState}
      setQuickNumEditState={setQuickNumEditState}
      problems={problems}
      actionBusy={actionBusy}
      handleSaveQuickNumEdit={handleSaveQuickNumEdit}
      handleQuickBundleOnPage={handleQuickBundleOnPage}
      handleQuickUnbundleToSequential={handleQuickUnbundleToSequential}
      handleToggleHideQuestionNumber={handleToggleHideQuestionNumber}
      handleToggleCheckboxBadge={handleToggleCheckboxBadge}
    />
  );

  const renderImageTransferBar = (anchorProb: PreviewProblem, forModal = false) => (
    <ImageTransferBar
      anchorProb={anchorProb}
      forModal={forModal}
      movingImgState={movingImgState}
      setMovingImgState={setMovingImgState}
      editingProb={editingProb}
      probForm={probForm}
      problems={problems}
      actionBusy={actionBusy}
      executeImageTransferBetweenProblems={executeImageTransferBetweenProblems}
    />
  );

  const setProblemsExcluded = async (targetProbs: PreviewProblem[], excluded: boolean, askConfirm = false) => {
    if (targetProbs.length === 0) return;
    if (sourceMeta?.edition_status === "PUBLISHED") {
      alert("정식 출간(PUBLISHED)된 교재의 문항은 직접 커트할 수 없습니다. 초안(DRAFT) 판본에서 제외해 주세요.");
      return;
    }
    if (askConfirm) {
      const label =
        targetProbs.length === 1
          ? `p.${targetProbs[0].page_number} · ${targetProbs[0].question_number}${targetProbs[0].sub_num ? `(${targetProbs[0].sub_num})` : ""}`
          : `${targetProbs.length}개 문항`;
      if (!window.confirm(`${label}을(를) 이 교재에서 커트(수록 제외)할까요?\n(상단 '커트·숨김 관리'에서 언제든 다시 복구할 수 있습니다.)`)) {
        return;
      }
    }
    setActionBusy(true);
    try {
      const res = await fetch("/api/board-preview", {
        method: "PATCH",
        headers: await authHeaders(),
        body: JSON.stringify({
          action: "set_problem_excluded",
          excluded,
          book_id: sourceMeta?.book_id || null,
          batch_id: sourceMeta?.batch_id || null,
          items: targetProbs.map((p) => ({
            question_id: p.question_id,
            staging_id: p.staging_id || null,
            page_number: p.page_number,
            question_number: p.question_number,
            sub_num: p.sub_num || 0,
          })),
        }),
      });
      const json = await res.json();
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "문항 커트 처리 실패");
      }
      const targetIds = new Set(targetProbs.map((p) => p.question_id));
      if (excluded) {
        const remainingProbs = problems.filter((p) => !targetIds.has(p.question_id));
        setProblems(remainingProbs);
        setCutProblems((prev) => {
          const existingIds = new Set(prev.map((x) => x.question_id));
          return [...prev, ...targetProbs.filter((p) => !existingIds.has(p.question_id))];
        });
        if (editingProb && targetIds.has(editingProb.question_id)) {
          setEditingProb(null);
        }
        const remPages = Array.from(
          new Set(
            [...remainingProbs.map((p) => p.page_number), ...visibleNonProblems.map((n) => n.page_number)].filter(
              (n) => n > 0
            )
          )
        ).sort((a, b) => a - b);
        if (remPages.length > 0 && !remPages.includes(selectedPage)) {
          const nextPg = remPages.find((pg) => pg > selectedPage) ?? remPages[remPages.length - 1];
          setSelectedPage(nextPg);
          setSlideCursor(0);
        }
      } else {
        await loadSourceData(selectedSourceKey, true);
      }
    } catch (e: any) {
      alert(e?.message || "문항 커트/복구 중 오류가 발생했습니다.");
    } finally {
      setActionBusy(false);
    }
  };

  const theme = SERIES_THEMES[themeKey];
  const isDark = themeKey === "CHALK_DARK";
  const pageCornerTitle =
    pageProblems[0]?.corner_name ||
    pageNonProblems[0]?.corner_name ||
    pageProblems[0]?.sub_unit ||
    pageProblems[0]?.major_unit ||
    "본문 수업";
  const pageMajorUnit = pageProblems[0]?.major_unit || pageNonProblems[0]?.major_unit || "";

  return (
    <div className="flex-1 h-full min-h-0 w-full overflow-y-auto custom-scroll bg-slate-900 text-slate-100">
      <div className="max-w-[1680px] mx-auto px-4 py-3 space-y-3">
        <BoardTopControls
          books={books}
          batches={batches}
          selectedSourceKey={selectedSourceKey}
          setSelectedSourceKey={setSelectedSourceKey}
          sourceMeta={sourceMeta}
          loading={loading}
          errorMsg={errorMsg}
          selectedPage={selectedPage}
          setSelectedPage={setSelectedPage}
          setSlideCursor={setSlideCursor}
          splitMode={splitMode}
          setSplitMode={setSplitMode}
          imgScale={imgScale}
          setImgScale={setImgScale}
          themeKey={themeKey}
          setThemeKey={setThemeKey}
          conceptViewMode={conceptViewMode}
          setConceptViewMode={setConceptViewMode}
          npVisibility={npVisibility}
          setNpVisibility={setNpVisibility}
          cutProblems={cutProblems}
          slidePlansByPage={slidePlansByPage}
          slidePlanSaving={slidePlanSaving}
          qCutDrawerOpen={qCutDrawerOpen}
          setQCutDrawerOpen={setQCutDrawerOpen}
          hiddenDrawerOpen={hiddenDrawerOpen}
          setHiddenDrawerOpen={setHiddenDrawerOpen}
          actionBusy={actionBusy}
          pageJumpInput={pageJumpInput}
          setPageJumpInput={setPageJumpInput}
          loadSourceData={loadSourceData}
          toggleNpCategory={toggleNpCategory}
          npCategoryCounts={npCategoryCounts}
          qProblems={qProblems}
          individuallyHiddenNps={individuallyHiddenNps}
          pages={pages}
          pageItemCounts={pageItemCounts}
          prevAvailablePage={prevAvailablePage}
          nextAvailablePage={nextAvailablePage}
          jumpToPageNumber={jumpToPageNumber}
          pageToggleMutedCoreNps={pageToggleMutedCoreNps}
          hasCustomSlidePlan={hasCustomSlidePlan}
          resetCurrentPageSlidePlan={resetCurrentPageSlidePlan}
          toggleNonProblemHidden={toggleNonProblemHidden}
          setProblemsExcluded={setProblemsExcluded}
        />

        {/* 메인 16:9 전자칠판 스테이지 */}
        <BoardImageScaleContext.Provider value={imageScaleCtxValue}>
        <div
          id="board-preview-stage"
          className={`logica-nanum-board relative w-full aspect-[16/9] max-h-[82vh] mx-auto rounded-2xl overflow-hidden shadow-2xl border border-slate-700 flex flex-col select-none ${theme.stageBg}`}
        >
          <BoardStageHeader
            theme={theme}
            sourceMeta={sourceMeta}
            pageMajorUnit={pageMajorUnit}
            twinsByParent={twinsByParent}
            selectedPage={selectedPage}
            setSelectedPage={setSelectedPage}
            setSlideCursor={setSlideCursor}
            imgScale={imgScale}
            setImgScale={setImgScale}
            showAnswers={showAnswers}
            setShowAnswers={setShowAnswers}
            slidePlanSaving={slidePlanSaving}
            setHiddenDrawerOpen={setHiddenDrawerOpen}
            pageJumpInput={pageJumpInput}
            setPageJumpInput={setPageJumpInput}
            pagePickerOpen={pagePickerOpen}
            setPagePickerOpen={setPagePickerOpen}
            qMenuOpen={qMenuOpen}
            setQMenuOpen={setQMenuOpen}
            activeMenuProb={activeMenuProb}
            setActiveMenuProb={setActiveMenuProb}
            setProjectedTwin={setProjectedTwin}
            aiTwinBusy={aiTwinBusy}
            aiTwinType={aiTwinType}
            setAiTwinType={setAiTwinType}
            aiTwinDiff={aiTwinDiff}
            setAiTwinDiff={setAiTwinDiff}
            studentDrawerOpen={studentDrawerOpen}
            setStudentDrawerOpen={setStudentDrawerOpen}
            pages={pages}
            pageItemCounts={pageItemCounts}
            cutOnlyPages={cutOnlyPages}
            prevAvailablePage={prevAvailablePage}
            nextAvailablePage={nextAvailablePage}
            jumpToPageNumber={jumpToPageNumber}
            pageProblems={pageProblems}
            hasCustomSlidePlan={hasCustomSlidePlan}
            slides={slides}
            safeSlideIdx={safeSlideIdx}
            mergeAdjacentSlides={mergeAdjacentSlides}
            resetCurrentPageSlidePlan={resetCurrentPageSlidePlan}
            handleInstantAiGenerate={handleInstantAiGenerate}
          />

          <BoardSlideStageBody
            theme={theme}
            isDark={isDark}
            sourceMeta={sourceMeta}
            problems={problems}
            loading={loading}
            selectedPage={selectedPage}
            setSelectedPage={setSelectedPage}
            setSlideCursor={setSlideCursor}
            imgScale={imgScale}
            conceptViewMode={conceptViewMode}
            showAnswers={showAnswers}
            cutProblems={cutProblems}
            setHiddenDrawerOpen={setHiddenDrawerOpen}
            actionBusy={actionBusy}
            mergingNpId={mergingNpId}
            setMergingNpId={setMergingNpId}
            mergeTargetQid={mergeTargetQid}
            setMergeTargetQid={setMergeTargetQid}
            mergeFormat={mergeFormat}
            setMergeFormat={setMergeFormat}
            movingImgState={movingImgState}
            lastImgTransferNotice={lastImgTransferNotice}
            setLastImgTransferNotice={setLastImgTransferNotice}
            quickNumEditState={quickNumEditState}
            individuallyHiddenNps={individuallyHiddenNps}
            pages={pages}
            prevAvailablePage={prevAvailablePage}
            nextAvailablePage={nextAvailablePage}
            jumpToPageNumber={jumpToPageNumber}
            pageProblems={pageProblems}
            pageNonProblems={pageNonProblems}
            currentSlide={currentSlide}
            isEvenSlideSpacing={isEvenSlideSpacing}
            renderBottomSolvingSpaceControl={renderBottomSolvingSpaceControl}
            renderStackedDivider={renderStackedDivider}
            openProblemEditor={openProblemEditor}
            openNonProblemEditor={openNonProblemEditor}
            mergeWithNextNonProblem={mergeWithNextNonProblem}
            canSplitProblemIntoTwoSubproblems={canSplitProblemIntoTwoSubproblems}
            splitProblemIntoTwoSubproblems={splitProblemIntoTwoSubproblems}
            toggleNonProblemHidden={toggleNonProblemHidden}
            openMergeNpSelector={openMergeNpSelector}
            executeMergeNonProblemIntoProblem={executeMergeNonProblemIntoProblem}
            openImageMoveBar={openImageMoveBar}
            openQuickNumEditor={openQuickNumEditor}
            handleToggleQuestion2BetweenImages={handleToggleQuestion2BetweenImages}
            handleToggleDualImagesHorizontal={handleToggleDualImagesHorizontal}
            handleSwapDualImages={handleSwapDualImages}
            handleCycleDualImagesGap={handleCycleDualImagesGap}
            handleToggleHideQuestionNumber={handleToggleHideQuestionNumber}
            handleToggleCheckboxBadge={handleToggleCheckboxBadge}
            renderQuickNumEditorBar={renderQuickNumEditorBar}
            renderImageTransferBar={renderImageTransferBar}
            setProblemsExcluded={setProblemsExcluded}
          />

          <TwinAndGradingOverlays
            projectedTwin={projectedTwin}
            setProjectedTwin={setProjectedTwin}
            imgScale={imgScale}
            showAnswers={showAnswers}
            studentDrawerOpen={studentDrawerOpen}
            setStudentDrawerOpen={setStudentDrawerOpen}
            selectedPage={selectedPage}
            pageProblems={pageProblems}
            grades={grades}
            markAllStudentsO={markAllStudentsO}
            cycleGradeCell={cycleGradeCell}
          />

          {/* 판서 오버레이 캔버스 */}
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            className={`absolute inset-0 z-20 w-full h-full ${
              inkTool === "pointer" ? "pointer-events-none" : "cursor-crosshair touch-none"
            }`}
          />

          <BoardFloatingFooter
            isDark={isDark}
            inkTool={inkTool}
            setInkTool={setInkTool}
            inkColor={inkColor}
            setInkColor={setInkColor}
            currentSlideKey={currentSlideKey}
            setStrokesBySlide={setStrokesBySlide}
            hasProblemUnitsOnSlide={hasProblemUnitsOnSlide}
            hasStackedItemsOnSlide={hasStackedItemsOnSlide}
            isEvenSlideSpacing={isEvenSlideSpacing}
            baseSlideGapPx={baseSlideGapPx}
            hasAnyCustomGapOnSlide={hasAnyCustomGapOnSlide}
            GAP_STEP={GAP_STEP}
            snapGapStep={snapGapStep}
            adjustSlideWideGap={adjustSlideWideGap}
            toggleEvenSlideSpacing={toggleEvenSlideSpacing}
            resetCurrentSlideGaps={resetCurrentSlideGaps}
            currentSlide={currentSlide}
            slides={slides}
            safeSlideIdx={safeSlideIdx}
            slidePlanSaving={slidePlanSaving}
            hasCustomSlidePlan={hasCustomSlidePlan}
            splitSlideBeforeItemKey={splitSlideBeforeItemKey}
            mergeAdjacentSlides={mergeAdjacentSlides}
            resetCurrentPageSlidePlan={resetCurrentPageSlidePlan}
            selectedPage={selectedPage}
            setSelectedPage={setSelectedPage}
            setSlideCursor={setSlideCursor}
            pages={pages}
            pageItemCounts={pageItemCounts}
            cutOnlyPages={cutOnlyPages}
            prevAvailablePage={prevAvailablePage}
            nextAvailablePage={nextAvailablePage}
            pageJumpInput={pageJumpInput}
            setPageJumpInput={setPageJumpInput}
            pagePickerOpen={pagePickerOpen}
            setPagePickerOpen={setPagePickerOpen}
            setHiddenDrawerOpen={setHiddenDrawerOpen}
            jumpToPageNumber={jumpToPageNumber}
            hasPrevSlideOrPage={hasPrevSlideOrPage}
            hasNextSlideOrPage={hasNextSlideOrPage}
            goPrevSlideOrPage={goPrevSlideOrPage}
            goNextSlideOrPage={goNextSlideOrPage}
          />
        </div>
        </BoardImageScaleContext.Provider>

        <ProblemEditModal
          editingProb={editingProb}
          setEditingProb={setEditingProb}
          probForm={probForm}
          setProbForm={setProbForm}
          editingLinkedGoalNps={editingLinkedGoalNps}
          showInquiryLeadField={showInquiryLeadField}
          setShowInquiryLeadField={setShowInquiryLeadField}
          editingCommonStemGroup={editingCommonStemGroup}
          pdfRetargetSlot={pdfRetargetSlot}
          setPdfRetargetSlot={setPdfRetargetSlot}
          movingImgState={movingImgState}
          lastImgTransferNotice={lastImgTransferNotice}
          setLastImgTransferNotice={setLastImgTransferNotice}
          editSaving={editSaving}
          editUploadingSlot={editUploadingSlot}
          setEditUploadingSlot={setEditUploadingSlot}
          actionBusy={actionBusy}
          sourceMeta={sourceMeta}
          problems={problems}
          selectedPage={selectedPage}
          setSelectedPage={setSelectedPage}
          setSlideCursor={setSlideCursor}
          uploadBoardImageBlob={uploadBoardImageBlob}
          handleModalPaste={handleModalPaste}
          saveProblemEdit={saveProblemEdit}
          extractProblemImageToConceptNote={extractProblemImageToConceptNote}
          canSplitProblemIntoTwoSubproblems={canSplitProblemIntoTwoSubproblems}
          splitProblemIntoTwoSubproblems={splitProblemIntoTwoSubproblems}
          isSlotSharedStemOnPage={isSlotSharedStemOnPage}
          openImageMoveBar={openImageMoveBar}
          renderImageTransferBar={renderImageTransferBar}
          setProblemsExcluded={setProblemsExcluded}
        />

        <NonProblemEditModal
          editingNp={editingNp}
          setEditingNp={setEditingNp}
          npForm={npForm}
          setNpForm={setNpForm}
          npPdfRetargetOpen={npPdfRetargetOpen}
          setNpPdfRetargetOpen={setNpPdfRetargetOpen}
          editSaving={editSaving}
          editUploadingSlot={editUploadingSlot}
          sourceMeta={sourceMeta}
          problems={problems}
          uploadBoardImageBlob={uploadBoardImageBlob}
          handleModalPaste={handleModalPaste}
          saveNonProblemEdit={saveNonProblemEdit}
        />
      </div>
    </div>
  );
}

export default function BoardPreviewPage() {
  const router = useRouter();
  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);

  useEffect(() => {
    const role = (localStorage.getItem("logica_instructor_role") || "").toUpperCase();
    const pos = localStorage.getItem("logica_instructor_position") || "";
    const isStrictSuperAdmin =
      role === "SUPER_ADMIN" ||
      pos.includes("최고관리자") ||
      pos.includes("대장");

    if (isStrictSuperAdmin) {
      setIsAuthorized(true);
    } else {
      setIsAuthorized(false);
      alert("⛔ 전자칠판 가로 재배치(임시)는 최고관리자 전용 메뉴입니다.");
      router.replace("/home");
    }
  }, [router]);

  if (!isAuthorized) {
    return (
      <div className="p-10 text-center font-bold text-slate-400">
        {isAuthorized === null ? "접근 권한을 확인하는 중..." : "권한이 없습니다."}
      </div>
    );
  }

  return (
    <Suspense fallback={<div className="p-10 text-center font-bold text-slate-400">가로 칠판 미리보기 로딩 중...</div>}>
      <BoardPreviewInner />
    </Suspense>
  );
}
