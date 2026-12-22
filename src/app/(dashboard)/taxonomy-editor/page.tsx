// src/app/(dashboard)/taxonomy-editor/page.tsx
"use client";

import React from "react";
import Link from "next/link";
import { useTaxonomy } from "./useTaxonomy";
import { formatQNum, getCleanUrl } from "./taxonomyUtils";
import { isConfidentialExamText } from "@/lib/confidentialExamGuard";
import { isDraftEditionBookName } from "@/lib/questionLatestVersionFilter";
import {
  hasAnyDuplicateSuspect,
  type QuestionDuplicateFlag,
  type WorkbookDuplicateSummary,
} from "@/lib/questionDuplicateAnalyzer";
import { normalizeLogicaSvgTypographyAndStyle } from "@/lib/logicaPublisherImageStyle";

// 🌟 [핵심] 이 함수가 누락되어 에러가 났습니다. 여기에 안전하게 선언해둡니다!
const getBoxWidth = (box: any) => {
  if (!box || box === 'null' || box === 'undefined') return 'auto';
  let parsed = box;
  for (let i = 0; i < 3; i++) {
    if (typeof parsed === 'string') {
      try { parsed = JSON.parse(parsed); } catch(e) { break; }
    } else {
      break;
    }
  }
  if (parsed && typeof parsed === 'object' && parsed.width) {
    return `${parsed.width}%`;
  }
  return 'auto';
};

export default function TaxonomyEditorPage() {
  const {
    isAuthorized, perms, isTaxonomyLoading, isWorkbooksLoading, workbookScanProgress,
    isDeepDupScanned, isScanningDuplicates,
    isFetchingQuestions, fetchStepMessage, loadWorkbooks,
    workbooks, questionDbBookSet, workbookMetaMap, duplicateQuestionMap,
    selectedBook, questions, selectedQuestion, isLoading,
    showLegacyDuplicates, setShowLegacyDuplicates, hiddenLegacyCount,
    isEditingContent, editForm, cropImageSrc, cropTargetField, hasCropArea, imgRef, selectionBoxRef,
    selD1, selD2, selD3, selD4, selD5, selD6, selD7, selD8,
    isGeneratingTwins, generatedTwins, isTwinModalOpen, isCloneModalOpen, cloneForm, twinTargetBook, similarTargetBook,
    isFixingLatex, twinAiModel, setTwinAiModel,
    twinImageStyleMode, setTwinImageStyleMode, regeneratingIllustIdx, handleRegenerateTwinIllustration,
    d1Options, d2Options, d3Options, d4Options, d5Options, d6Options, d7Options, d8Options, finalCalculatedTaxId,
    normalRoots, trueOrphans, getDescendants, activeParentQuestion,
    setSelectedBook, setEditForm, setIsEditingContent, setCropImageSrc, setCropTargetField, setHasCropArea,
    setSelD8, setIsTwinModalOpen, setCloneForm, setIsCloneModalOpen, setTwinTargetBook, setSimilarTargetBook,
    handleRenameBook, fetchQuestions, getKoreanPath, handleAutoFillTaxonomy, handleD1Change, handleD2Change, handleD3Change, handleD4Change, handleD5Change, handleD6Change, handleD7Change,
    handleQuestionClick, saveTaxonomy, createNewQuestion, deleteQuestion, executeClone, handleImageInput, handlePaste, handleDrop, handleCropMouseDown, handleCropMouseMove, handleCropMouseUp, handleCropUpload,
    handleCropExisting, handleDeleteImage,
    openTwinGeneratorModal, handleGenerateTwins, saveTwinsToDB, handleTwinChange, handleFixLatex, saveQuestionContent
  } = useTaxonomy() as any;

  const [bookFilter, setBookFilter] = React.useState("");
  const [gradeFilter, setGradeFilter] = React.useState<string>("ALL");
  const [typeFilter, setTypeFilter] = React.useState<string>("ALL");
  const [onlyDupBundles, setOnlyDupBundles] = React.useState(false);
  const [onlyDupQuestions, setOnlyDupQuestions] = React.useState(false);
  const [isBookPickerOpen, setIsBookPickerOpen] = React.useState(false);
  const [pickerLimit, setPickerLimit] = React.useState(500);
  const [autoFetchOnSelect, setAutoFetchOnSelect] = React.useState(true);
  const [recentBooks, setRecentBooks] = React.useState<string[]>([]);
  const [questionTextFilter, setQuestionTextFilter] = React.useState("");
  const [isStrictSuperAdminViewer, setIsStrictSuperAdminViewer] = React.useState(false);
  const pickerRef = React.useRef<HTMLDivElement>(null);
  const deepLinkHandledRef = React.useRef(false);
  const pendingDeepLinkQidRef = React.useRef<string>("");

  React.useEffect(() => {
    try {
      const role = (localStorage.getItem("logica_instructor_role") || "").trim().toUpperCase();
      const pos = (localStorage.getItem("logica_instructor_position") || "").trim();
      setIsStrictSuperAdminViewer(
        role !== "TEACHER" &&
          (role === "SUPER_ADMIN" || pos.includes("최고관리자") || pos.includes("대장"))
      );
    } catch {}
  }, []);

  React.useEffect(() => {
    if (deepLinkHandledRef.current || !isAuthorized) return;
    try {
      const sp = new URLSearchParams(window.location.search);
      const qBook = sp.get("book")?.trim() || "";
      const qId = sp.get("qid")?.trim() || "";
      deepLinkHandledRef.current = true;
      if (qBook) {
        pendingDeepLinkQidRef.current = qId;
        setSelectedBook(qBook);
        fetchQuestions(qBook);
      }
    } catch {}
  }, [isAuthorized, setSelectedBook, fetchQuestions]);

  React.useEffect(() => {
    const targetQid = pendingDeepLinkQidRef.current;
    if (!targetQid || !Array.isArray(questions) || questions.length === 0) return;
    const hit = questions.find(
      (q: any) => String(q?.question_id || "").trim().toLowerCase() === targetQid.toLowerCase()
    );
    if (hit) {
      pendingDeepLinkQidRef.current = "";
      handleQuestionClick(hit);
      setTimeout(() => {
        const el = document.getElementById(`q-list-${hit.question_id}`);
        if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
      }, 120);
    }
  }, [questions, handleQuestionClick]);

  React.useEffect(() => {
    setOnlyDupQuestions(false);
  }, [selectedBook]);

  React.useEffect(() => {
    try {
      const saved = JSON.parse(localStorage.getItem("logica_taxonomy_recent_books") || "[]");
      if (Array.isArray(saved)) {
        const cleaned = saved
          .filter((b: any) => typeof b === "string" && !isConfidentialExamText(b) && !isDraftEditionBookName(b))
          .slice(0, 6);
        setRecentBooks(cleaned);
        if (cleaned.length !== saved.length) {
          localStorage.setItem("logica_taxonomy_recent_books", JSON.stringify(cleaned));
        }
      }
    } catch (e) {}
  }, []);

  React.useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (pickerRef.current && !pickerRef.current.contains(e.target as Node)) {
        setIsBookPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const recordRecentBook = (bookName: string) => {
    if (!bookName || isConfidentialExamText(bookName) || isDraftEditionBookName(bookName)) return;
    setRecentBooks((prev) => {
      const next = [bookName, ...prev.filter((b) => b !== bookName)].slice(0, 6);
      try {
        localStorage.setItem("logica_taxonomy_recent_books", JSON.stringify(next));
      } catch (e) {}
      return next;
    });
  };

  const isTwinBundle = (name: string): boolean => {
    const s = String(name || "");
    return s.includes("쌍둥이") || /TWIN/i.test(s);
  };

  const isSimilarBundle = (name: string): boolean => {
    const s = String(name || "");
    return s.includes("유사") || /SIMILAR/i.test(s);
  };

  // question_db에 존재하는 '평가' / '테스트' 묶음 판별 (진단평가·입학테스트는 원천 배제)
  const isTestOrEvalBundle = (name: string): boolean => {
    const s = String(name || "");
    if (!s || isConfidentialExamText(s)) return false;
    return /(?:평가|테스트)/i.test(s);
  };

  const isWeeklyTestBundle = (name: string): boolean => {
    const s = String(name || "");
    if (!s || isConfidentialExamText(s)) return false;
    return /주간\s*(?:테스트|평가)/i.test(s);
  };

  // 정기평가: '분기 평가'(분기평가/분기테스트) 및 '중간 평가'(중간평가/중간테스트)
  const isRegularEvalBundle = (name: string): boolean => {
    const s = String(name || "");
    if (!s || isConfidentialExamText(s)) return false;
    return /(?:분기|중간)\s*(?:평가|테스트)/i.test(s);
  };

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

  const matchesBookTypeFilter = (name: string, filter: string, inQdb: boolean): boolean => {
    if (filter === "ALL") return true;
    if (filter === "MAIN") return !isTestOrEvalBundle(name) && !isTwinBundle(name) && !isSimilarBundle(name);
    if (filter === "TWIN") return isTwinBundle(name);
    if (filter === "SIMILAR") return isSimilarBundle(name);
    if (filter === "WEEKLY_TEST") return isWeeklyTestBundle(name) && inQdb;
    if (filter === "REGULAR_EVAL") return isRegularEvalBundle(name) && inQdb;
    return true;
  };

  const dupWorkbookCount = React.useMemo(() => {
    const metaMap = (workbookMetaMap || {}) as Record<string, WorkbookDuplicateSummary>;
    return (workbooks || []).filter((b: string) => b && !isConfidentialExamText(b) && hasAnyDuplicateSuspect(metaMap[b])).length;
  }, [workbooks, workbookMetaMap]);

  const filteredWorkbooks = React.useMemo(() => {
    const lowerKw = bookFilter.trim().toLowerCase().replace(/\s+/g, "");
    const qdbSet = questionDbBookSet as Set<string> | undefined;
    const metaMap = (workbookMetaMap || {}) as Record<string, WorkbookDuplicateSummary>;

    return (workbooks || []).filter((b: string) => {
      if (!b || isConfidentialExamText(b)) return false;
      const inQdb = !qdbSet || qdbSet.size === 0 || qdbSet.has(b);

      if (gradeFilter === "TEST") {
        // 학년 빠른필터 '테스트': question_db의 book_name / source_book_name 중 '평가' 또는 '테스트'가 포함된 묶음만 표시
        if (!inQdb || !isTestOrEvalBundle(b)) return false;
      } else if (gradeFilter !== "ALL") {
        // 일반 학년(초1~고등, 기타) 탭에서는 중간평가/분기평가/주간테스트 등이 섞여 나오지 않도록 차단
        // (단, 교재 유형에서 주간테스트/정기평가를 직접 함께 누른 경우에만 해당 학년 평가를 허용)
        const allowTestInGrade = typeFilter === "WEEKLY_TEST" || typeFilter === "REGULAR_EVAL";
        if (!allowTestInGrade && isTestOrEvalBundle(b)) return false;
        if (detectBookGrade(b) !== gradeFilter) return false;
      }

      if (!matchesBookTypeFilter(b, typeFilter, inQdb)) return false;
      if (onlyDupBundles && !hasAnyDuplicateSuspect(metaMap[b])) return false;
      if (lowerKw && !b.toLowerCase().replace(/\s+/g, "").includes(lowerKw)) return false;
      return true;
    });
  }, [workbooks, bookFilter, gradeFilter, typeFilter, onlyDupBundles, questionDbBookSet, workbookMetaMap]);

  const selectedBookDupMeta: WorkbookDuplicateSummary | undefined = selectedBook
    ? (workbookMetaMap || {})[selectedBook]
    : undefined;

  const handleSelectBookFast = (bookName: string, shouldFetch: boolean = autoFetchOnSelect) => {
    setSelectedBook(bookName);
    setIsBookPickerOpen(false);
    if (bookName) {
      recordRecentBook(bookName);
      if (shouldFetch) {
        fetchQuestions(bookName);
      }
    }
  };

  const isItemInSelectedBook = React.useCallback(
    (item: any): boolean => {
      if (!item || !selectedBook) return false;
      if (item._linkedToSelectedBook) return true;
      const target = String(selectedBook).normalize("NFC").trim();
      const sb = String(item.source_book_name || "").normalize("NFC").trim();
      const bn = String(item.book_name || "").normalize("NFC").trim();
      return sb === target || bn === target;
    },
    [selectedBook]
  );

  const renderGroups = React.useMemo(() => {
    if (!selectedBook || questions.length === 0) return [];

    // 🌟 O(N^2) questions.indexOf 호출을 O(1) Map 조회로 최적화
    const qIndexMap = new Map<any, number>();
    for (let i = 0; i < questions.length; i++) {
      qIndexMap.set(questions[i], i);
    }

    const groups: any[] = [];
    const allRoots = [...normalRoots, ...trueOrphans];

    for (const root of allRoots) {
      const descendants = getDescendants(String(root.question_id).trim().toLowerCase());
      const family = [root, ...descendants];
      
      const currentBookItems = family.filter((item: any) => isItemInSelectedBook(item));

      if (currentBookItems.length > 0) {
        const sortedCurrent = [...currentBookItems].sort((a, b) => {
           return (qIndexMap.get(a) ?? 999999) - (qIndexMap.get(b) ?? 999999);
        });

        groups.push({
          root,
          descendants,
          repIndex: qIndexMap.get(sortedCurrent[0]) ?? 999999
        });
      }
    }

    groups.sort((a, b) => a.repIndex - b.repIndex);
    const dupMap = duplicateQuestionMap as Map<string, QuestionDuplicateFlag> | undefined;
    const kw = questionTextFilter.trim().toLowerCase();

    return groups.filter((group: any) => {
      const family = [group.root, ...(group.descendants || [])];
      if (onlyDupQuestions && dupMap) {
        const hasDupInFamily = family.some((item: any) => dupMap.has(String(item.question_id)));
        if (!hasDupInFamily) return false;
      }
      if (!kw) return true;
      return family.some((item: any) => {
        const qText = String(item.question || item.text_question || "").toLowerCase();
        const ans = String(item.answer || "").toLowerCase();
        const qNum = String(formatQNum(item.question_number, item.sub_num) || "").toLowerCase();
        const page = String(item.final_printed_page || item.detected_page_num || "").toLowerCase();
        const book = String(item.source_book_name || item.book_name || "").toLowerCase();
        const tax = String(item.taxonomy_id || "").toLowerCase();
        const subTax = String(item.sub_taxonomy_id || "").toLowerCase();
        const taxName = String(item.taxonomy_name || "").toLowerCase();
        const subTaxName = String(item.sub_taxonomy_name || "").toLowerCase();
        return qText.includes(kw) || ans.includes(kw) || qNum.includes(kw) || page.includes(kw) || book.includes(kw) || tax.includes(kw) || subTax.includes(kw) || taxName.includes(kw) || subTaxName.includes(kw);
      });
    });
  }, [normalRoots, trueOrphans, selectedBook, getDescendants, questions, questionTextFilter, onlyDupQuestions, duplicateQuestionMap, isItemInSelectedBook]);

  const renderImageBox = (label: string, fieldKey: string, boxFieldKey: string | null, colorTheme: 'indigo' | 'emerald') => {
    const rawValue = editForm[fieldKey as keyof typeof editForm] as string;
    const displayUrl = getCleanUrl(rawValue); 
    const colorClasses = colorTheme === 'indigo' ? "border-indigo-300 bg-indigo-50/30 hover:bg-indigo-50 focus:ring-indigo-500 text-indigo-800" : "border-emerald-300 bg-emerald-50/30 hover:bg-emerald-50 focus:ring-emerald-500 text-emerald-800";
    const sliderColor = colorTheme === 'indigo' ? "accent-indigo-600" : "accent-emerald-600";

    const parseBoxObj = (raw: any): Record<string, any> => {
      if (!raw || raw === 'null' || raw === 'undefined') return {};
      let parsed = raw;
      for (let i = 0; i < 4; i++) {
        if (typeof parsed === 'string') {
          try { parsed = JSON.parse(parsed); } catch(e) { break; }
        } else { break; }
      }
      if (Array.isArray(parsed)) return { bbox: parsed };
      if (parsed && typeof parsed === 'object') return { ...parsed };
      return {};
    };

    const rawBoxObj = boxFieldKey ? parseBoxObj(editForm[boxFieldKey as keyof typeof editForm]) : {};
    const currentWidth = (rawBoxObj.width !== undefined && rawBoxObj.width !== null && !isNaN(Number(rawBoxObj.width)))
      ? Math.max(20, Math.min(100, Math.round(Number(rawBoxObj.width))))
      : 100;
    const boxData = { ...rawBoxObj, width: currentWidth };

    const handleWidthChange = (w: number) => {
      if (!boxFieldKey) return;
      const newData = JSON.stringify({ ...rawBoxObj, width: w });
      setEditForm((prev: any) => ({ ...prev, [boxFieldKey]: newData }));
    };

    return (
      <div className="flex flex-col gap-1.5 bg-white p-3 rounded-xl border border-slate-200 shadow-sm relative">
        <label className="text-xs font-bold text-slate-500 flex justify-between items-center mb-1">
          <span>{label}</span>
          {rawValue && (
            <div className="flex items-center gap-2">
              <a href={displayUrl} target="_blank" className="text-blue-500 hover:text-blue-700 underline tracking-tighter" rel="noreferrer">원본 보기 ↗</a>
              <span className="text-slate-200">|</span>
              <button type="button" onClick={() => handleCropExisting(rawValue, fieldKey)} className="text-emerald-500 hover:text-emerald-700 underline tracking-tighter">자르기 ✂️</button>
              <span className="text-slate-200">|</span>
              <button type="button" onClick={() => handleDeleteImage(fieldKey, boxFieldKey)} className="text-rose-500 hover:text-rose-700 underline tracking-tighter">삭제 🗑️️</button>
            </div>
          )}
        </label>
        <div 
          onDrop={(e) => handleDrop(e, fieldKey)} onDragOver={(e) => e.preventDefault()} onPaste={(e) => handlePaste(e, fieldKey)} tabIndex={0}
          className={`w-full border-2 border-dashed rounded-lg text-center cursor-pointer focus:ring-2 outline-none transition-all flex flex-col items-center justify-center relative group overflow-hidden ${colorClasses}`}
          style={{ height: boxFieldKey && rawValue ? '140px' : '112px' }}
          onClick={(e) => { 
            if ((e.target as HTMLElement).tagName === 'INPUT') return; 
            setCropTargetField(fieldKey); document.getElementById('globalFileInput')?.click(); 
          }}
        >
          {rawValue && <img src={displayUrl} className="absolute inset-0 w-full h-full object-contain opacity-30 group-hover:opacity-10 transition-opacity" alt="" />}
          <span className="text-2xl mb-1 relative z-10 group-hover:scale-110 transition-transform">📸</span>
          <span className="text-xs font-bold relative z-10">클릭, 드래그 또는 붙여넣기(Ctrl+V)</span>
        </div>
        <input type="text" value={rawValue} onChange={e => setEditForm({ ...editForm, [fieldKey]: e.target.value })} className="w-full p-2 border border-slate-200 rounded-lg focus:border-blue-400 outline-none text-xs text-slate-500 bg-slate-50 mt-1" placeholder="직접 URL 입력..." />
        
        {/* 🌟 크기 조절 슬라이더 UI */}
        {boxFieldKey && rawValue && (
          <div className="mt-2 flex items-center gap-3 bg-slate-50 p-2.5 rounded-lg border border-slate-200">
            <span className={`text-xs font-bold w-14 ${colorTheme === 'indigo' ? 'text-indigo-600' : 'text-emerald-600'}`}>너비 {boxData.width}%</span>
            <input 
              type="range" min="20" max="100" step="5" value={boxData.width} 
              onChange={e => handleWidthChange(parseInt(e.target.value))} 
              className={`flex-1 h-1.5 bg-slate-300 rounded-lg appearance-none cursor-pointer ${sliderColor}`} 
            />
          </div>
        )}
      </div>
    );
  };

  React.useEffect(() => {
    if (cropImageSrc) {
      window.addEventListener('mousemove', handleCropMouseMove as any);
      window.addEventListener('mouseup', handleCropMouseUp);
      return () => {
        window.removeEventListener('mousemove', handleCropMouseMove as any);
        window.removeEventListener('mouseup', handleCropMouseUp);
      };
    }
  }, [cropImageSrc, handleCropMouseMove, handleCropMouseUp]);

  if (isAuthorized === null) {
    return (
      <div className="flex flex-col h-full bg-slate-50 font-pretendard p-6 overflow-hidden">
        <div className="bg-white rounded-2xl p-6 border border-slate-200 shadow-sm flex justify-between items-center mb-4 shrink-0">
          <div>
            <h1 className="text-2xl font-bold text-brand flex items-center gap-2">
              <span>⚙️</span> 문제 교정 및 쌍둥이/유사 문제 생성
            </h1>
            <p className="text-sm font-bold text-slate-400 mt-1">
              사용 권한 확인 및 에디터 워크스페이스를 준비하고 있습니다...
            </p>
          </div>
          <div className="flex items-center gap-2 px-3.5 py-2 bg-blue-50 text-brand rounded-xl border border-blue-200 text-xs font-bold">
            <span className="w-3.5 h-3.5 border-2 border-brand border-t-transparent rounded-full animate-spin" />
            <span>초기화 중...</span>
          </div>
        </div>
        <div className="flex-1 bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col items-center justify-center gap-4 p-10">
          <div className="w-12 h-12 border-4 border-brand border-t-transparent rounded-full animate-spin" />
          <p className="text-base font-bold text-slate-700">
            문제 교정 및 쌍둥이/유사 생성 페이지를 불러오는 중입니다...
          </p>
          <p className="text-xs font-bold text-slate-400">
            잠시만 기다려주세요. 권한 확인 직후 분류 데이터와 교재 목록이 열립니다.
          </p>
        </div>
      </div>
    );
  }
  if (isAuthorized === false) return null;

  return (
    <div className="flex flex-col h-full bg-slate-50 font-pretendard p-6 overflow-hidden relative">
      
      <input id="globalFileInput" type="file" accept="image/*" onChange={(e) => { if(e.target.files?.[0] && cropTargetField) handleImageInput(e.target.files[0], cropTargetField); e.target.value = ''; }} className="hidden" />

      {/* 문항 복제 모달 */}
      {isCloneModalOpen && (
        <div className="fixed inset-0 z-[100] bg-slate-900/60 flex flex-col items-center justify-center p-6 animate-in fade-in backdrop-blur-sm">
          <div className="bg-white w-full max-w-md rounded-3xl shadow-2xl flex flex-col overflow-hidden border border-slate-200">
            <div className="p-5 bg-gradient-to-r from-emerald-600 to-teal-600 flex justify-between items-center shrink-0">
              <div>
                <h2 className="text-xl font-bold text-white flex items-center gap-2">
                  <span>📋</span> 문항 복제 (다른 교재로)
                </h2>
              </div>
              <button onClick={() => setIsCloneModalOpen(false)} className="text-white hover:text-emerald-200 bg-white/10 hover:bg-white/20 px-3 py-1.5 rounded-lg text-sm font-bold transition-colors">
                닫기 ✕
              </button>
            </div>
            
            <div className="p-6 flex flex-col gap-5 bg-slate-50">
              <div className="flex flex-col gap-1.5">
                <label className="text-xs font-bold text-slate-500">타겟 교재 이름 (기존 선택 또는 새 이름 입력)</label>
                <input 
                  type="text" 
                  list="workbook-options"
                  value={cloneForm.targetBookName} 
                  onChange={(e) => setCloneForm((prev: any) => ({...prev, targetBookName: e.target.value}))} 
                  className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-emerald-500 outline-none shadow-sm bg-white" 
                  placeholder="새로운 교재 이름 입력..."
                />
                <datalist id="workbook-options">
                  {workbooks.map((b: string) => <option key={b} value={b} />)}
                </datalist>
              </div>
              
              <div className="flex gap-4">
                <div className="flex flex-col gap-1.5 flex-1">
                  <label className="text-xs font-bold text-slate-500">새 페이지 번호</label>
                  <input 
                    type="number" 
                    value={cloneForm.pageNumber} 
                    onChange={(e) => setCloneForm((prev: any) => ({...prev, pageNumber: e.target.value}))} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-emerald-500 outline-none shadow-sm bg-white" 
                    placeholder="ex) 12"
                  />
                </div>
                <div className="flex flex-col gap-1.5 flex-1">
                  <label className="text-xs font-bold text-slate-500">새 문항 번호</label>
                  <input 
                    type="text" 
                    value={cloneForm.questionNumber} 
                    onChange={(e) => setCloneForm((prev: any) => ({...prev, questionNumber: e.target.value}))} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-emerald-500 outline-none shadow-sm bg-white" 
                    placeholder="ex) 15"
                  />
                </div>
                <div className="flex flex-col gap-1.5 flex-1">
                  <label className="text-xs font-bold text-slate-500">새 서브 번호</label>
                  <input 
                    type="number" 
                    value={cloneForm.subNumber} 
                    onChange={(e) => setCloneForm((prev: any) => ({...prev, subNumber: e.target.value}))} 
                    className="w-full px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-emerald-500 outline-none shadow-sm bg-white" 
                    placeholder="ex) 0"
                  />
                </div>
              </div>
            </div>

            <div className="p-5 bg-white border-t border-slate-200 flex justify-end shrink-0">
              <button 
                onClick={executeClone} 
                disabled={isLoading || !cloneForm.targetBookName}
                className="px-6 py-2.5 bg-emerald-600 hover:bg-emerald-700 disabled:bg-slate-300 text-white font-bold rounded-xl shadow-md transition-colors flex items-center gap-2"
              >
                {isLoading ? "복제 중..." : "🚀 복제 실행"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 크롭퍼 모달 */}
      {cropImageSrc && (
        <div className="fixed inset-0 z-[100] bg-slate-900/90 flex flex-col items-center justify-center p-10 animate-in fade-in">
          <div className="text-center mb-6 pointer-events-none">
            <h3 className="text-2xl font-bold text-white">✂️ 영역을 드래그해서 자르세요</h3>
            <p className="text-slate-400 font-medium mt-2">필요한 수식이나 그림 영역만 마우스로 덮으세요.</p>
          </div>
          <div className="relative max-w-full max-h-[65vh] select-none bg-slate-800 rounded-xl shadow-2xl border border-slate-700" style={{ touchAction: 'none' }}>
            <img 
              ref={imgRef} src={cropImageSrc} alt="Crop target" 
              className="max-w-full max-h-[65vh] object-contain select-none cursor-crosshair" draggable={false}
              onMouseDown={handleCropMouseDown} 
            />
            <div ref={selectionBoxRef} style={{ display: 'none', position: 'absolute', border: '2px dashed #0ea5e9', backgroundColor: 'rgba(14, 165, 233, 0.2)', pointerEvents: 'none' }} />
          </div>
          <div className="flex gap-4 mt-8 relative z-50">
            <button onClick={() => { setCropImageSrc(null); setHasCropArea(false); }} className="px-6 py-3 bg-slate-700 hover:bg-slate-600 text-white font-bold rounded-xl transition-colors cursor-pointer">취소</button>
            <button onClick={() => handleCropUpload(true)} className="px-6 py-3 bg-slate-600 hover:bg-slate-500 text-slate-300 font-bold rounded-xl transition-colors cursor-pointer">자르지 않고 원본 통째로 업로드</button>
            <button onClick={() => handleCropUpload(false)} disabled={!hasCropArea || isLoading} className="px-8 py-3 bg-blue-600 hover:bg-blue-500 disabled:bg-blue-800 disabled:text-blue-400 text-white font-bold rounded-xl transition-colors shadow-lg cursor-pointer">
              {isLoading ? '업로드 중...' : '✂️ 선택 영역 자르기 및 업로드'}
            </button>
          </div>
        </div>
      )}

      {/* AI 쌍둥이/유사 문항 모달 */}
      {isTwinModalOpen && (
        <div className="fixed inset-0 z-[100] bg-slate-900/60 flex flex-col items-center justify-center p-6 sm:p-10 animate-in fade-in backdrop-blur-sm">
          <div id="taxonomy-twin-modal" className="bg-white w-full max-w-6xl h-full max-h-[92vh] rounded-3xl shadow-2xl flex flex-col overflow-hidden border border-slate-200">
            <div className="p-5 bg-gradient-to-r from-fuchsia-600 to-indigo-600 flex flex-wrap justify-between items-center gap-3 shrink-0">
              <div>
                <h2 className="text-xl font-bold text-white flex items-center gap-2">
                  <span>👯</span> AI 쌍둥이/유사 문항 생성기 (로지카 본교재 스타일 · 나눔스퀘어 이미지 조판)
                </h2>
                <p className="text-fuchsia-100 font-bold text-xs mt-1">
                  본교재 색상 팔레트·선 두께 및 나눔스퀘어(NanumSquare) 폰트를 자동 임베딩하며, 캐릭터·사물 문항은 플랫 2D 삽화 하이브리드로 합성합니다.
                </p>
                {selectedQuestion?.parent_question_id && (
                  <div className="mt-2 inline-flex items-center gap-1.5 bg-white/20 text-white px-2.5 py-1 rounded-lg text-xs font-bold border border-white/30">
                    <span>🔗 형제 문항 생성 모드:</span>
                    <span>
                      저장 시 부모 문항
                      {activeParentQuestion
                        ? ` ([${activeParentQuestion.source_book_name || activeParentQuestion.book_name} p.${activeParentQuestion.final_printed_page || activeParentQuestion.detected_page_num || '?'}] ${formatQNum(activeParentQuestion.question_number, activeParentQuestion.sub_num)})`
                        : ''}
                      의 쌍둥이/유사 문항으로 편입됩니다.
                    </span>
                  </div>
                )}
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <div className="flex items-center bg-black/20 p-1 rounded-xl border border-white/20 flex-wrap gap-0.5">
                  <button
                    type="button"
                    disabled={isGeneratingTwins}
                    onClick={() => setTwinAiModel("gemini-3.8-flash")}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                      twinAiModel === "gemini-3.8-flash"
                        ? "bg-white text-indigo-700 shadow-sm"
                        : "text-white/80 hover:text-white"
                    }`}
                    title="빠른 생성 속도, 일반 문항 및 기본 도형/그래프용"
                  >
                    ⚡ Gemini 3.8 Flash
                  </button>
                  <button
                    type="button"
                    disabled={isGeneratingTwins}
                    onClick={() => setTwinAiModel("gemini-4-neon")}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                      twinAiModel === "gemini-4-neon"
                        ? "bg-cyan-300 text-slate-900 shadow-sm"
                        : "text-white/80 hover:text-white"
                    }`}
                    title="균형 잡힌 추론 및 깔끔한 변형 문항 생성용 상위 모델"
                  >
                    ✨ Gemini 4 Neon
                  </button>
                  <button
                    type="button"
                    disabled={isGeneratingTwins}
                    onClick={() => setTwinAiModel("gemini-4-carbon")}
                    className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                      twinAiModel === "gemini-4-carbon"
                        ? "bg-emerald-300 text-slate-900 shadow-sm"
                        : "text-white/80 hover:text-white"
                    }`}
                    title="최상위 심화 추론·정밀 수학 논리 및 복합 조건 변형 모델"
                  >
                    💎 Gemini 4 Carbon
                  </button>
                </div>
                <div
                  className="flex items-center bg-black/20 p-1 rounded-xl border border-white/20 flex-wrap gap-0.5"
                  title="이미지 생성 스타일 모드 선택"
                >
                  {(
                    [
                      {
                        id: "auto",
                        label: "🤖 자동 스타일",
                        tip: "도형·표는 본교재 벡터 SVG로, 캐릭터·사물 장면은 플랫 삽화+나눔스퀘어로 자동 판별",
                      },
                      {
                        id: "vector",
                        label: "📐 도식·벡터",
                        tip: "추가 이미지 토큰 없이 본교재 색상·선두께·나눔스퀘어 SVG 벡터만으로 생성",
                      },
                      {
                        id: "hybrid_illustration",
                        label: "🎨 출판사 삽화",
                        tip: "로지카 본교재 플랫 2D 캐릭터·사물 AI 삽화 + 나눔스퀘어 말풍선/라벨 합성",
                      },
                    ] as const
                  ).map((sm) => (
                    <button
                      key={sm.id}
                      type="button"
                      disabled={isGeneratingTwins}
                      onClick={() => setTwinImageStyleMode(sm.id)}
                      title={sm.tip}
                      className={`px-2.5 py-1.5 rounded-lg text-xs font-bold transition-all whitespace-nowrap cursor-pointer ${
                        twinImageStyleMode === sm.id
                          ? "bg-pink-200 text-slate-900 shadow-sm"
                          : "text-white/80 hover:text-white"
                      }`}
                    >
                      {sm.label}
                    </button>
                  ))}
                </div>
                <button
                  type="button"
                  disabled={isGeneratingTwins}
                  onClick={() => handleGenerateTwins(twinAiModel, twinImageStyleMode)}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-extrabold transition-all disabled:opacity-50 whitespace-nowrap cursor-pointer shadow-sm ${
                    generatedTwins.length === 0
                      ? "bg-amber-300 hover:bg-amber-200 text-slate-900"
                      : "text-white bg-white/15 hover:bg-white/25 border border-white/25"
                  }`}
                >
                  {generatedTwins.length === 0 ? "🚀 AI 생성 시작" : "🔄 다시 생성"}
                </button>
                <button onClick={() => { setIsTwinModalOpen(false); setTwinAiModel("gemini-3.8-flash"); }} className="text-white hover:text-fuchsia-200 bg-white/10 hover:bg-white/20 px-3 py-1.5 rounded-lg text-sm font-bold transition-colors whitespace-nowrap cursor-pointer">
                  닫기 ✕
                </button>
              </div>
            </div>
            
            <div className="flex-1 overflow-y-auto p-6 bg-slate-50 custom-scroll">
              {isGeneratingTwins ? (
                <div className="h-full flex flex-col items-center justify-center text-slate-500 gap-4">
                  <span className="text-5xl animate-spin">🌀</span>
                  <p className="font-bold text-lg">
                    AI({twinAiModel})가 원본 도형·그래프와 문제를 분석하여 쌍둥이/유사 문항을 조판하고 있습니다...
                  </p>
                  <p className="text-sm font-bold text-slate-400">
                    수식, 4단계 해설, 그리고 새 문제에 맞춘 벡터 도형/그래프 이미지를 함께 생성 중입니다 (약 8~15초 소요).
                  </p>
                </div>
              ) : generatedTwins.length > 0 ? (
                <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
                  {generatedTwins.map((twin: any, idx: number) => (
                    <div key={idx} className={`bg-white border rounded-2xl p-5 shadow-sm transition-all flex flex-col gap-3 ${twin.isSelected === false ? 'border-slate-200 opacity-60 grayscale-[50%]' : 'border-indigo-300 hover:shadow-md'}`}>
                      <div className="flex justify-between items-center border-b border-slate-100 pb-2">
                        
                        <label className="flex items-center gap-2 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={twin.isSelected !== false}
                            onChange={(e) => handleTwinChange(idx, 'isSelected', e.target.checked)}
                            className="w-4 h-4 text-indigo-600 rounded border-slate-300 focus:ring-indigo-500 cursor-pointer"
                          />
                          <span className={`px-2 py-1 rounded text-xs font-bold transition-colors ${twin.isSelected === false ? 'text-slate-400 bg-slate-100' : (twin.question_type === '유사' ? 'bg-amber-100 text-amber-700' : 'bg-indigo-100 text-indigo-700')}`}>
                            {twin.question_type === '유사' ? '💡 유사 문항' : '👯 쌍둥이 문항'}
                          </span>
                          {twin.svg_code && twin.svg_code.includes('<svg') && (
                            <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-emerald-50 text-emerald-700 border border-emerald-200">
                              {twin.has_hybrid_illustration
                                ? '🎨 출판사 플랫 삽화 + 나눔스퀘어'
                                : '📐 본교재 스타일 · 나눔스퀘어'}
                            </span>
                          )}
                        </label>
                        
                        <button
                          onClick={() => handleTwinChange(idx, 'isPreviewMode', !twin.isPreviewMode)}
                          className={`flex items-center gap-1 px-2 py-1 rounded text-xs font-bold transition-colors shadow-sm ${twin.isPreviewMode ? 'bg-amber-100 text-amber-700 hover:bg-amber-200' : 'bg-blue-50 text-blue-600 hover:bg-blue-100'}`}
                        >
                          {twin.isPreviewMode ? <><span>✏️</span> 텍스트 편집 모드</> : <><span>👀</span> 수식 미리보기</>}
                        </button>
                      </div>
                      
                      <div className="flex flex-col gap-1.5 mt-1">
                        <label className="text-xs font-bold text-slate-500">문제 텍스트 (상단)</label>
                        {twin.isPreviewMode ? (
                          <div className="w-full min-h-[4.5rem] p-3 text-sm border border-slate-200 rounded-lg bg-white overflow-x-auto shadow-inner whitespace-pre-wrap font-medium text-slate-800">
                            {twin.question || <span className="text-slate-400 italic text-xs">텍스트가 없습니다.</span>}
                          </div>
                        ) : (
                          <textarea value={twin.question} onChange={(e) => handleTwinChange(idx, 'question', e.target.value)} className="w-full h-24 p-3 text-sm border border-slate-300 rounded-lg bg-yellow-50/30 resize-none outline-none focus:ring-2 focus:ring-indigo-400" />
                        )}
                      </div>

                      {/* 🌟 새로 생성된 SVG 도형/그래프/삽화 이미지 실시간 미리보기 및 코드 편집 */}
                      {(twin.svg_code || selectedQuestion?.image_url || selectedQuestion?.image_2_url) && (
                        <div className="flex flex-col gap-1.5 mt-1 bg-slate-50 p-3 rounded-xl border border-slate-200">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <span className="text-xs font-bold text-slate-600">
                              🖼️ 생성된 문제 이미지 {twin.svg_code?.includes('<svg') ? '(로지카 본교재 스타일 · 나눔스퀘어)' : '(원본 이미지 유지)'}
                            </span>
                            <button
                              type="button"
                              disabled={regeneratingIllustIdx !== null}
                              onClick={() => void handleRegenerateTwinIllustration(idx)}
                              className="px-2.5 py-1 rounded-lg text-[11px] font-extrabold bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-700 border border-fuchsia-200 transition-colors disabled:opacity-50 cursor-pointer"
                              title="문항 텍스트는 유지한 채 로지카 플랫 2D 화풍 AI 삽화를 새로 그려 나눔스퀘어 레이어와 합성합니다"
                            >
                              {regeneratingIllustIdx === idx
                                ? '⏳ 출판사 삽화 그리는 중...'
                                : twin.has_hybrid_illustration
                                ? '🎨 삽화만 다시 그리기'
                                : '🎨 출판사 화풍 AI 삽화로 그리기'}
                            </button>
                          </div>
                          {twin.svg_code && twin.svg_code.includes('<svg') ? (
                            <div
                              className="w-full bg-white rounded-lg border border-slate-200 p-2 flex items-center justify-center overflow-hidden shadow-inner logica-nanum-board"
                              dangerouslySetInnerHTML={{
                                __html: normalizeLogicaSvgTypographyAndStyle(twin.svg_code),
                              }}
                            />
                          ) : (
                            <div className="w-full bg-white rounded-lg border border-slate-200 p-2 flex items-center justify-center">
                              <img
                                src={getCleanUrl(selectedQuestion?.image_url || selectedQuestion?.image_2_url)}
                                alt="원본 이미지"
                                className="max-h-48 object-contain"
                              />
                            </div>
                          )}
                          <details className="mt-1">
                            <summary className="text-[11px] font-bold text-slate-500 cursor-pointer hover:text-indigo-600 select-none">
                              🛠️ 삽화 프롬프트 및 벡터 코드(SVG) 직접 다듬기
                            </summary>
                            <div className="mt-1.5 flex flex-col gap-1.5">
                              <input
                                type="text"
                                value={twin.illustration_prompt || ''}
                                onChange={(e) => handleTwinChange(idx, 'illustration_prompt', e.target.value)}
                                placeholder="출판사 화풍 삽화 장면 지시어 (예: Two cute flat-style baskets with red and green apples, no text) — 입력 후 위 [출판사 화풍 AI 삽화] 클릭"
                                className="w-full px-2.5 py-1.5 text-[11px] font-medium border border-fuchsia-200 rounded-lg bg-white outline-none focus:ring-2 focus:ring-fuchsia-400"
                              />
                              <textarea
                                value={twin.svg_code || ''}
                                onChange={(e) => handleTwinChange(idx, 'svg_code', e.target.value)}
                                placeholder="<svg ...>...</svg> 코드를 수정하면 위 미리보기에 즉시 반영되며 저장 시 나눔스퀘어가 자동 임베딩됩니다."
                                className="w-full h-28 p-2 font-mono text-[11px] border border-slate-300 rounded-lg bg-white outline-none focus:ring-2 focus:ring-indigo-400"
                              />
                            </div>
                          </details>
                        </div>
                      )}

                      {(twin.question_2 || selectedQuestion?.question_2) && (
                        <div className="flex flex-col gap-1.5 mt-1">
                          <label className="text-xs font-bold text-slate-500">문제 텍스트 2 (이미지 하단 질문)</label>
                          {twin.isPreviewMode ? (
                            <div className="w-full min-h-[2.75rem] p-2.5 text-sm border border-slate-200 rounded-lg bg-white overflow-x-auto shadow-inner whitespace-pre-wrap font-medium text-slate-800">
                              {twin.question_2 || <span className="text-slate-400 italic text-xs">하단 질문 없음</span>}
                            </div>
                          ) : (
                            <textarea
                              value={twin.question_2 || ''}
                              onChange={(e) => handleTwinChange(idx, 'question_2', e.target.value)}
                              className="w-full h-16 p-2.5 text-sm border border-slate-300 rounded-lg bg-yellow-50/30 resize-none outline-none focus:ring-2 focus:ring-indigo-400"
                            />
                          )}
                        </div>
                      )}

                      <div className="flex flex-col gap-1.5 mt-2">
                        <label className="text-xs font-bold text-slate-500">정답</label>
                        {twin.isPreviewMode ? (
                          <div className="w-full min-h-[38px] p-2 px-3 text-sm border border-slate-200 rounded-lg bg-white overflow-x-auto shadow-inner font-bold text-emerald-800 flex items-center">
                            {twin.answer || <span className="text-slate-400 italic text-xs">정답이 없습니다.</span>}
                          </div>
                        ) : (
                          <input type="text" value={twin.answer} onChange={(e) => handleTwinChange(idx, 'answer', e.target.value)} className="w-full p-2 px-3 text-sm font-bold border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-indigo-400" />
                        )}
                      </div>

                      {twin.answer_svg_code && twin.answer_svg_code.includes('<svg') && (
                        <div className="flex flex-col gap-1.5 mt-1 bg-emerald-50/50 p-3 rounded-xl border border-emerald-200">
                          <span className="text-xs font-bold text-emerald-700">✅ 생성된 해설/정답 이미지 (나눔스퀘어)</span>
                          <div
                            className="w-full bg-white rounded-lg border border-emerald-200 p-2 flex items-center justify-center overflow-hidden shadow-inner logica-nanum-board"
                            dangerouslySetInnerHTML={{
                              __html: normalizeLogicaSvgTypographyAndStyle(twin.answer_svg_code),
                            }}
                          />
                        </div>
                      )}

                      <details className="group mt-2">
                        <summary className="text-xs font-bold text-indigo-500 cursor-pointer hover:text-indigo-700 outline-none select-none flex items-center gap-1">
                          <span>▶</span> 상세 해설 (4단계) 보기 및 수정
                        </summary>
                        <div className="mt-3 flex flex-col gap-2 p-3 bg-slate-50 rounded-xl border border-slate-200">
                          {twin.isPreviewMode ? (
                            <div className="flex flex-col gap-2">
                              {twin.step_1_concept && <div className="text-xs text-slate-800 bg-white p-2 rounded border border-slate-200 shadow-inner"><span className="font-bold text-indigo-600 mr-2">1. 개념</span>{twin.step_1_concept}</div>}
                              {twin.step_2_approach && <div className="text-xs text-slate-800 bg-white p-2 rounded border border-slate-200 shadow-inner"><span className="font-bold text-indigo-600 mr-2">2. 접근</span>{twin.step_2_approach}</div>}
                              {twin.step_3_process && <div className="text-xs text-slate-800 bg-white p-2 rounded border border-slate-200 shadow-inner whitespace-pre-wrap"><span className="font-bold text-indigo-600 mr-2">3. 과정</span>{twin.step_3_process}</div>}
                              {twin.step_4_conclusion && <div className="text-xs text-slate-800 bg-white p-2 rounded border border-slate-200 shadow-inner"><span className="font-bold text-indigo-600 mr-2">4. 결론</span>{twin.step_4_conclusion}</div>}
                            </div>
                          ) : (
                            <>
                              <textarea value={twin.step_1_concept} onChange={(e) => handleTwinChange(idx, 'step_1_concept', e.target.value)} placeholder="1. 개념" className="w-full text-xs p-2 border border-slate-300 rounded resize-none h-12 outline-none focus:border-indigo-400" />
                              <textarea value={twin.step_2_approach} onChange={(e) => handleTwinChange(idx, 'step_2_approach', e.target.value)} placeholder="2. 접근" className="w-full text-xs p-2 border border-slate-300 rounded resize-none h-12 outline-none focus:border-indigo-400" />
                              <textarea value={twin.step_3_process} onChange={(e) => handleTwinChange(idx, 'step_3_process', e.target.value)} placeholder="3. 과정" className="w-full text-xs p-2 border border-slate-300 rounded resize-none h-16 outline-none focus:border-indigo-400" />
                              <textarea value={twin.step_4_conclusion} onChange={(e) => handleTwinChange(idx, 'step_4_conclusion', e.target.value)} placeholder="4. 결론" className="w-full text-xs p-2 border border-slate-300 rounded resize-none h-12 outline-none focus:border-indigo-400" />
                            </>
                          )}
                        </div>
                      </details>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="h-full min-h-[340px] flex flex-col items-center justify-center text-center py-12 px-6">
                  <div className="bg-white border border-indigo-100 rounded-3xl p-8 max-w-xl w-full shadow-sm flex flex-col items-center gap-4">
                    <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-fuchsia-100 to-indigo-100 flex items-center justify-center text-3xl">
                      👯
                    </div>
                    <div>
                      <h3 className="text-base font-extrabold text-slate-800">
                        모델과 이미지 스타일을 확인한 뒤 생성을 시작하세요
                      </h3>
                      <p className="text-xs font-medium text-slate-500 mt-1">
                        상단 바에서 원하는 AI 모델과 이미지 스타일 모드를 미리 고를 수 있습니다.
                      </p>
                    </div>
                    <div className="flex flex-wrap items-center justify-center gap-2 text-xs font-bold">
                      <span className="px-3 py-1 rounded-full bg-indigo-50 text-indigo-700 border border-indigo-200">
                        선택 모델:{" "}
                        {twinAiModel === "gemini-4-carbon"
                          ? "💎 Gemini 4 Carbon"
                          : twinAiModel === "gemini-4-neon"
                          ? "✨ Gemini 4 Neon"
                          : "⚡ Gemini 3.8 Flash"}
                      </span>
                      <span className="px-3 py-1 rounded-full bg-fuchsia-50 text-fuchsia-700 border border-fuchsia-200">
                        이미지 모드:{" "}
                        {twinImageStyleMode === "vector"
                          ? "📐 도식·벡터"
                          : twinImageStyleMode === "hybrid_illustration"
                          ? "🎨 출판사 삽화"
                          : "🤖 자동 스타일"}
                      </span>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleGenerateTwins(twinAiModel, twinImageStyleMode)}
                      className="mt-1 px-7 py-3 rounded-xl bg-gradient-to-r from-fuchsia-600 to-indigo-600 hover:from-fuchsia-500 hover:to-indigo-500 text-white text-sm font-extrabold shadow-md transition-all cursor-pointer flex items-center gap-2"
                    >
                      <span>🚀</span>
                      <span>AI 쌍둥이 · 유사 문항 생성 시작</span>
                    </button>
                  </div>
                </div>
              )}
            </div>

            {/* 2개로 분리된 드롭다운 영역 */}
            <div className="p-5 bg-white border-t border-slate-200 flex justify-between items-center shrink-0">
              <div className="flex items-center gap-6">
                
                <div className="flex flex-col gap-1">
                  <label className="text-xs font-bold text-slate-500">👯 쌍둥이 문항 저장 대상:</label>
                  <select
                    value={twinTargetBook}
                    onChange={(e) => setTwinTargetBook(e.target.value)}
                    className="px-3 py-1.5 border border-slate-300 rounded-lg font-bold text-indigo-700 bg-indigo-50 outline-none focus:ring-2 focus:ring-indigo-500 shadow-sm cursor-pointer text-sm"
                  >
                    <option value="문제은행 (파생)">문제은행 (파생)</option>
                    <option value={`${selectedBook.replace(/\s*(?:쌍둥이|유사|추가문제)\s*$/i, "").trim()} 추가문제`}>
                      {selectedBook.replace(/\s*(?:쌍둥이|유사|추가문제)\s*$/i, "").trim()} 추가문제
                    </option>
                    <option value="주간테스트">주간테스트</option>
                    <option value="중간평가">중간평가</option>
                    <option value="분기평가">분기평가</option>
                  </select>
                </div>

                <div className="flex flex-col gap-1">
                  <label className="text-xs font-bold text-slate-500">💡 유사 문항 저장 대상:</label>
                  <select
                    value={similarTargetBook}
                    onChange={(e) => setSimilarTargetBook(e.target.value)}
                    className="px-3 py-1.5 border border-slate-300 rounded-lg font-bold text-amber-700 bg-amber-50 outline-none focus:ring-2 focus:ring-amber-500 shadow-sm cursor-pointer text-sm"
                  >
                    <option value="문제은행 (파생)">문제은행 (파생)</option>
                    <option value={`${selectedBook.replace(/\s*(?:쌍둥이|유사|추가문제)\s*$/i, "").trim()} 추가문제`}>
                      {selectedBook.replace(/\s*(?:쌍둥이|유사|추가문제)\s*$/i, "").trim()} 추가문제
                    </option>
                    <option value="주간테스트">주간테스트</option>
                    <option value="중간평가">중간평가</option>
                    <option value="분기평가">분기평가</option>
                  </select>
                </div>

              </div>
              <button 
                onClick={saveTwinsToDB} 
                disabled={isGeneratingTwins || generatedTwins.length === 0 || isLoading}
                className="px-8 py-3 bg-brand hover:bg-blue-900 disabled:bg-slate-300 text-white font-bold rounded-xl shadow-lg transition-colors flex items-center gap-2"
              >
                {isLoading ? "저장 중..." : `💾 선택된 ${generatedTwins.filter((t: any) => t.isSelected !== false).length}개 문항 저장`}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 메인 UI */}
      <div className="bg-white rounded-2xl p-6 border border-slate-200 shadow-sm flex flex-col md:flex-row justify-between items-center mb-4 shrink-0 gap-4 relative overflow-hidden">
        {(isTaxonomyLoading || isWorkbooksLoading || isFetchingQuestions) && (
          <div className="absolute top-0 left-0 right-0 h-1 bg-slate-100 overflow-hidden">
            <div className="h-full bg-gradient-to-r from-brand via-indigo-500 to-fuchsia-500 animate-pulse w-full" />
          </div>
        )}
        <div>
          <h1 className="text-2xl font-bold text-brand flex items-center gap-2">
            <span>⚙️</span> 문제 교정 및 쌍둥이/유사 문제 생성
          </h1>
          <p className="text-sm font-bold text-slate-500 mt-1">AI 자동 분류가 미흡한 문제를 확인하고, 정확한 8단계 뎁스로 업데이트 하거나 문항을 직접 수정합니다.</p>
        </div>
        <div className="flex items-center gap-2 shrink-0 flex-wrap">
          {isStrictSuperAdminViewer && (
            <Link
              href={
                selectedBook &&
                !(
                  /(?:로지카|LOGICA)/i.test(selectedBook) &&
                  !/(?:추가\s*문제|추가\s*문항|_추가|추가_|쌍둥이|TWIN|유사|SIMILAR|파생|테스트|평가)/i.test(
                    selectedBook
                  )
                )
                  ? `/taxonomy-workbench?book=${encodeURIComponent(selectedBook)}${
                      selectedQuestion?.question_id
                        ? `&qid=${encodeURIComponent(String(selectedQuestion.question_id))}`
                        : ""
                    }`
                  : "/taxonomy-workbench"
              }
              className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-extrabold bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 transition-colors shadow-2xs"
            >
              <span>🧭</span>
              <span>분류 정밀 워크벤치 ↗</span>
            </Link>
          )}
          <Link
            href="/recent-questions"
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 transition-colors shadow-2xs"
          >
            <span>🆕</span>
            <span>신규 생성·추가 문항 ↗</span>
          </Link>
          <Link
            href="/twin-review"
            className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl text-xs font-bold bg-fuchsia-50 hover:bg-fuchsia-100 text-fuchsia-700 border border-fuchsia-200 transition-colors shadow-2xs"
          >
            <span>👯</span>
            <span>쌍둥이·유사 검수 페이지 ↗</span>
          </Link>
          {isTaxonomyLoading && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-indigo-50 text-indigo-700 border border-indigo-200">
              <span className="w-3 h-3 border-2 border-indigo-600 border-t-transparent rounded-full animate-spin" />
              8단계 분류 체계 로딩 중...
            </span>
          )}
          {isWorkbooksLoading && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-amber-50 text-amber-700 border border-amber-200">
              <span className="w-3 h-3 border-2 border-amber-600 border-t-transparent rounded-full animate-spin" />
              교재 목록 스캔 중{workbookScanProgress > 0 ? ` (${workbookScanProgress}%)` : "..."}
            </span>
          )}
          {isFetchingQuestions && (
            <span className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-bold bg-blue-50 text-brand border border-blue-200">
              <span className="w-3 h-3 border-2 border-brand border-t-transparent rounded-full animate-spin" />
              {fetchStepMessage || "문항 로딩 중..."}
            </span>
          )}
        </div>
      </div>

      <div className="bg-white px-6 py-3.5 border border-slate-200 rounded-xl flex flex-col gap-2.5 mb-4 shrink-0 shadow-sm">
        {/* 1단: 원클릭 학년 필터 + 교재 유형 필터 + 중복 의심 필터 */}
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-100 pb-2.5">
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
                onClick={() => { setGradeFilter(g.id); setPickerLimit(500); setIsBookPickerOpen(true); }}
                title={
                  g.id === "TEST"
                    ? "question_db의 book_name / source_book_name에 '평가' 또는 '테스트'가 포함된 묶음 표시 (진단평가·입학테스트 제외)"
                    : undefined
                }
                className={`px-2 py-1 rounded-md text-xs font-bold transition-all ${
                  gradeFilter === g.id
                    ? "bg-brand text-white shadow-sm"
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
              { id: "ALL", label: "전체 유형" },
              { id: "MAIN", label: "📘 본교재/일반" },
              { id: "TWIN", label: "👯 쌍둥이" },
              { id: "SIMILAR", label: "💡 유사" },
              { id: "WEEKLY_TEST", label: "📝 주간테스트" },
              { id: "REGULAR_EVAL", label: "📅 정기평가" },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => { setTypeFilter(t.id); setPickerLimit(500); setIsBookPickerOpen(true); }}
                title={
                  t.id === "REGULAR_EVAL"
                    ? "분기 평가(분기평가) 및 중간 평가(중간평가) 묶음 표시"
                    : t.id === "WEEKLY_TEST"
                    ? "주간테스트 묶음 표시"
                    : undefined
                }
                className={`px-2.5 py-1 rounded-md text-xs font-bold transition-all ${
                  typeFilter === t.id
                    ? "bg-indigo-600 text-white shadow-sm"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                {t.label}
              </button>
            ))}
            <button
              type="button"
              disabled={isScanningDuplicates}
              onClick={() => {
                const nextActive = !onlyDupBundles;
                setOnlyDupBundles(nextActive);
                setPickerLimit(500);
                setIsBookPickerOpen(true);
                if (nextActive && !isDeepDupScanned && !isScanningDuplicates) {
                  loadWorkbooks(false, true);
                }
              }}
              className={`ml-1 px-2.5 py-1 rounded-md text-xs font-bold border transition-all ${
                onlyDupBundles
                  ? "bg-rose-600 text-white border-rose-600 shadow-sm"
                  : dupWorkbookCount > 0
                  ? "bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100"
                  : "bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100"
              }`}
              title="묶음 내부 중복 문항, book_name≠source_book_name 별칭 중복, 또는 타 묶음과 동일 문제가 2중 적재된 의심 묶음만 모아서 봅니다."
            >
              {isScanningDuplicates
                ? "⏳ 중복 정밀검사 중..."
                : isDeepDupScanned
                ? `⚠️ 중복 의심 묶음 (${dupWorkbookCount})`
                : dupWorkbookCount > 0
                ? `⚠️ 중복 의심 묶음 (${dupWorkbookCount}+)`
                : "⚠️ 중복 의심 묶음 검사"}
            </button>
          </div>
        </div>

        {/* 최근 작업 교재 퀵바 (있을 때만 표시) */}
        {recentBooks.length > 0 && (
          <div className="flex items-center gap-1.5 overflow-x-auto no-scrollbar pb-0.5">
            <span className="text-[11px] font-bold text-slate-400 shrink-0">🕒 최근 교재:</span>
            {recentBooks.map((rb) => (
              <button
                key={rb}
                type="button"
                onClick={() => handleSelectBookFast(rb, true)}
                className={`px-2.5 py-1 rounded-full text-xs font-bold border transition-all shrink-0 max-w-[240px] truncate ${
                  selectedBook === rb
                    ? "bg-blue-50 border-brand text-brand shadow-sm"
                    : "bg-slate-50 border-slate-200 text-slate-600 hover:bg-slate-100"
                }`}
                title={`${rb} 즉시 조회`}
              >
                {rb}
              </button>
            ))}
          </div>
        )}

        {/* 2단: 키워드 검색 + 지연 없는 커스텀 교재 선택창 + 버튼 */}
        <div className="flex items-center gap-3">
          <div className="relative w-64 shrink-0">
            <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-slate-400">🔍</span>
            <input
              type="text"
              placeholder="교재 키워드 검색 (예: 디딤돌, 쎈)"
              value={bookFilter}
              onChange={(e) => { setBookFilter(e.target.value); setPickerLimit(500); setIsBookPickerOpen(true); }}
              onFocus={() => setIsBookPickerOpen(true)}
              className="w-full pl-9 pr-7 py-2 border border-slate-300 rounded-lg text-sm font-bold outline-none focus:ring-2 focus:ring-brand transition-all bg-white shadow-sm"
            />
            {bookFilter && (
              <button onClick={() => setBookFilter("")} className="absolute inset-y-0 right-0 flex items-center pr-2.5 text-slate-400 hover:text-rose-500 font-bold">✕</button>
            )}
          </div>

          {/* 커스텀 고속 교재 선택 드롭다운 (수백 개 옵션을 한번에 렌더링하지 않아 클릭 즉시 열림) */}
          <div ref={pickerRef} className="relative flex-1 min-w-0 max-w-xl">
            <button
              type="button"
              onClick={() => { setPickerLimit(500); setIsBookPickerOpen((v) => !v); }}
              className="w-full px-3.5 py-2 border border-slate-300 rounded-lg font-bold text-left bg-slate-50 hover:bg-white text-sm shadow-sm outline-none focus:ring-2 focus:ring-brand flex items-center justify-between gap-2 transition-colors"
            >
              <span className={`truncate ${selectedBook ? "text-brand" : "text-slate-500"}`}>
                {selectedBook ||
                  (isWorkbooksLoading && workbooks.length === 0
                    ? `교재 목록을 불러오는 중입니다... (${workbookScanProgress}%)`
                    : `교재를 선택하세요... (조건 일치: ${filteredWorkbooks.length}건)`)}
              </span>
              <span className="flex items-center gap-1.5 shrink-0">
                {isWorkbooksLoading && (
                  <span className="w-3 h-3 border-2 border-brand border-t-transparent rounded-full animate-spin" />
                )}
                <span className="text-[11px] bg-blue-50 text-brand border border-blue-200 px-1.5 py-0.5 rounded font-bold">
                  {filteredWorkbooks.length}건
                </span>
                <span className="text-slate-400 text-xs">{isBookPickerOpen ? "▲" : "▼"}</span>
              </span>
            </button>

            {isBookPickerOpen && (
              <div className="absolute left-0 right-0 top-full mt-1.5 bg-white border border-slate-200 rounded-xl shadow-2xl z-50 overflow-hidden flex flex-col max-h-[380px]">
                <div className="px-3.5 py-2 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs font-bold text-slate-500 shrink-0">
                  <span>
                    조건 일치 교재 <strong className="text-brand">{filteredWorkbooks.length}</strong>건
                    {(gradeFilter !== "ALL" || typeFilter !== "ALL" || onlyDupBundles || bookFilter.trim()) && (
                      <button
                        type="button"
                        onClick={() => { setGradeFilter("ALL"); setTypeFilter("ALL"); setOnlyDupBundles(false); setBookFilter(""); }}
                        className="ml-2 text-rose-500 hover:underline"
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
                  {isScanningDuplicates && filteredWorkbooks.length === 0 ? (
                    <div className="py-10 text-center text-rose-600 font-bold text-sm flex items-center justify-center gap-2">
                      <span className="w-4 h-4 border-2 border-rose-600 border-t-transparent rounded-full animate-spin" />
                      <span>전체 묶음의 2중 적재·복제 여부를 정밀 분석하고 있습니다...</span>
                    </div>
                  ) : filteredWorkbooks.length === 0 ? (
                    <div className="py-10 text-center text-slate-400 font-bold text-sm">
                      선택한 필터 조건에 맞는 교재가 없습니다.
                    </div>
                  ) : (
                    <>
                      {filteredWorkbooks.slice(0, pickerLimit).map((b: string) => {
                        const bGrade = detectBookGrade(b);
                        const isSel = selectedBook === b;
                        const meta = (workbookMetaMap || {})[b] as WorkbookDuplicateSummary | undefined;
                        return (
                          <button
                            key={b}
                            type="button"
                            onClick={() => handleSelectBookFast(b, autoFetchOnSelect)}
                            className={`w-full px-3.5 py-2.5 text-left text-sm font-bold flex items-center justify-between gap-2 transition-colors ${
                              isSel ? "bg-blue-50 text-brand" : "hover:bg-slate-50 text-slate-700"
                            }`}
                          >
                            <span className="truncate">{b}</span>
                            <span className="flex items-center gap-1 shrink-0 flex-wrap justify-end">
                              {meta && meta.count > 0 && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-50 text-slate-500 border border-slate-200">
                                  {meta.count}문항
                                </span>
                              )}
                              {meta && meta.internalDupCount > 0 && (
                                <span
                                  className="text-[10px] px-1.5 py-0.5 rounded bg-rose-50 text-rose-700 border border-rose-200"
                                  title={`묶음 내부에 동일 지문·정답(또는 동일 번호·정답) 중복 의심 문항 ${meta.internalDupCount}개`}
                                >
                                  ⚠️ 내부중복 {meta.internalDupCount}
                                </span>
                              )}
                              {meta?.aliasBook && (meta.aliasSharedPct || 0) >= 70 && (
                                <span
                                  className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-800 border border-amber-200"
                                  title={`'${meta.aliasBook}' 묶음과 동일한 question_id를 ${meta.aliasSharedPct}% 공유 (book_name ≠ source_book_name 별칭 중복)`}
                                >
                                  🔗 별칭중복 {meta.aliasSharedPct}%
                                </span>
                              )}
                              {meta?.crossDupBook && (meta.crossDupPct || 0) >= 60 && (
                                <span
                                  className="text-[10px] px-1.5 py-0.5 rounded bg-orange-50 text-orange-700 border border-orange-200"
                                  title={`'${meta.crossDupBook}' 묶음과 동일 지문·정답 문항이 ${meta.crossDupPct}% 겹침 (타 묶음 복제 적재 의심)`}
                                >
                                  📑 복제중복 {meta.crossDupPct}%
                                </span>
                              )}
                              {bGrade !== "기타" && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 border border-slate-200">
                                  {bGrade}
                                </span>
                              )}
                              {isTwinBundle(b) && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-fuchsia-50 text-fuchsia-700 border border-fuchsia-200">
                                  쌍둥이
                                </span>
                              )}
                              {isSimilarBundle(b) && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200">
                                  유사
                                </span>
                              )}
                              {isWeeklyTestBundle(b) && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-sky-50 text-sky-700 border border-sky-200">
                                  주간테스트
                                </span>
                              )}
                              {isRegularEvalBundle(b) && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-indigo-50 text-indigo-700 border border-indigo-200">
                                  정기평가
                                </span>
                              )}
                              {isTestOrEvalBundle(b) && !isWeeklyTestBundle(b) && !isRegularEvalBundle(b) && (
                                <span className="text-[10px] px-1.5 py-0.5 rounded bg-teal-50 text-teal-700 border border-teal-200">
                                  테스트
                                </span>
                              )}
                            </span>
                          </button>
                        );
                      })}
                      {filteredWorkbooks.length > pickerLimit && (
                        <button
                          type="button"
                          onClick={() => setPickerLimit((prev) => prev + 100)}
                          className="w-full py-2.5 text-center text-xs font-bold text-brand bg-blue-50/60 hover:bg-blue-100/70 transition-colors"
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
            onClick={() => loadWorkbooks(true)}
            disabled={isWorkbooksLoading}
            className="whitespace-nowrap shrink-0 px-3 py-2 bg-white hover:bg-slate-100 text-slate-600 font-bold rounded-lg shadow-sm border border-slate-300 transition-colors disabled:opacity-50 text-xs"
            title="외부에서 새 교재를 업로드한 경우 전체 문제은행 교재 목록을 새로 스캔합니다."
          >
            {isWorkbooksLoading ? `🔄 스캔중(${workbookScanProgress}%)` : "🔄 목록 갱신"}
          </button>

          <button onClick={handleRenameBook} disabled={!selectedBook || isLoading || !perms.edit} className="whitespace-nowrap shrink-0 px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-bold rounded-lg shadow-sm border border-slate-300 transition-colors disabled:opacity-50 disabled:cursor-not-allowed" title={!perms.edit ? "문항 수정 권한이 없습니다." : "선택한 문제지 덩어리의 이름을 통째로 변경합니다."}>
            ✏️ 이름 일괄 변경
          </button>

          <button
            onClick={() => {
              if (selectedBook) recordRecentBook(selectedBook);
              fetchQuestions();
            }}
            disabled={!selectedBook || isLoading || isFetchingQuestions}
            className="px-6 py-2 bg-brand hover:bg-blue-900 text-white font-bold rounded-lg shadow-sm disabled:opacity-50 transition-colors whitespace-nowrap shrink-0 flex items-center gap-1.5"
          >
            {isFetchingQuestions ? (
              <>
                <span className="w-3.5 h-3.5 border-2 border-white border-t-transparent rounded-full animate-spin" />
                <span>로딩 중...</span>
              </>
            ) : (
              "조회하기"
            )}
          </button>
        </div>

        {/* 선택한 묶음의 2중 중복 진단 안내 배너 */}
        {selectedBook &&
          (hasAnyDuplicateSuspect(selectedBookDupMeta) ||
            (duplicateQuestionMap && duplicateQuestionMap.size > 0)) && (
            <div className="flex flex-wrap items-center justify-between gap-2 px-3.5 py-2 rounded-lg bg-rose-50/70 border border-rose-200 text-xs font-bold text-rose-800">
              <div className="flex flex-wrap items-center gap-2">
                <span>🔎 중복 적재 진단:</span>
                {duplicateQuestionMap && duplicateQuestionMap.size > 0 && (
                  <span className="px-2 py-0.5 rounded bg-white border border-rose-200 text-rose-700">
                    묶음 내 동일 문항 2중 적재 의심 <strong>{duplicateQuestionMap.size}</strong>개
                  </span>
                )}
                {selectedBookDupMeta?.aliasBook && (selectedBookDupMeta.aliasSharedPct || 0) >= 70 && (
                  <span className="px-2 py-0.5 rounded bg-white border border-amber-200 text-amber-800">
                    🔗 별칭 중복: <strong>{selectedBookDupMeta.aliasBook}</strong> 묶음과 같은 문항 ID를{" "}
                    {selectedBookDupMeta.aliasSharedPct}% 공유 (이름 일괄 변경 시 하나로 통합됨)
                  </span>
                )}
                {selectedBookDupMeta?.crossDupBook && (selectedBookDupMeta.crossDupPct || 0) >= 60 && (
                  <span className="px-2 py-0.5 rounded bg-white border border-orange-200 text-orange-800">
                    📑 복제 중복: <strong>{selectedBookDupMeta.crossDupBook}</strong> 묶음과 동일 지문·정답이{" "}
                    {selectedBookDupMeta.crossDupPct}% 겹침
                    <button
                      type="button"
                      onClick={() => handleSelectBookFast(selectedBookDupMeta.crossDupBook!, true)}
                      className="ml-1.5 underline text-brand hover:text-blue-900"
                    >
                      비교 묶음 열기 ↗
                    </button>
                  </span>
                )}
              </div>
              {duplicateQuestionMap && duplicateQuestionMap.size > 0 && (
                <button
                  type="button"
                  onClick={() => setOnlyDupQuestions((prev) => !prev)}
                  className={`px-2.5 py-1 rounded-md border transition-colors ${
                    onlyDupQuestions
                      ? "bg-rose-600 text-white border-rose-600"
                      : "bg-white text-rose-700 border-rose-300 hover:bg-rose-100"
                  }`}
                >
                  {onlyDupQuestions ? "전체 문항 보기" : `중복 의심 문항만 보기 (${duplicateQuestionMap.size})`}
                </button>
              )}
            </div>
          )}
      </div>

      <div className="flex-1 flex gap-4 overflow-hidden min-h-0">
        
        {/* 좌측: 문제 리스트 */}
        <div className="w-[400px] bg-white border border-slate-200 rounded-2xl shadow-sm flex flex-col overflow-hidden shrink-0">
          <div className="p-3 bg-slate-100/80 border-b border-slate-200 flex flex-col gap-2 shrink-0">
            <div className="flex justify-between items-center gap-1.5 flex-wrap">
              <h2 className="font-bold text-slate-800 text-sm">
                📋 전체 문항 리스트 ({questionTextFilter.trim() || onlyDupQuestions ? `${renderGroups.length}/${questions.length}` : `${questions.length}`}개)
              </h2>
              <div className="flex items-center gap-1.5 flex-wrap">
                {hiddenLegacyCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowLegacyDuplicates((prev: boolean) => !prev)}
                    className={`text-[11px] px-2 py-1 rounded font-bold border transition-colors ${
                      showLegacyDuplicates
                        ? "bg-amber-600 text-white border-amber-600 shadow-sm"
                        : "bg-emerald-50 text-emerald-700 border-emerald-200 hover:bg-emerald-100"
                    }`}
                    title={
                      showLegacyDuplicates
                        ? "구버전·구판·중복·숨김 보관 문항을 다시 숨기고 최신 버전만 표시합니다."
                        : `구판·재업로드 이전 버전·초안 고아·보관 문항 ${hiddenLegacyCount}건이 자동 숨김 처리되어 최신 버전만 표시 중입니다. 클릭 시 구버전을 함께 봅니다.`
                    }
                  >
                    {showLegacyDuplicates
                      ? `최신 버전만 보기 (구버전 ${hiddenLegacyCount}건 표시중)`
                      : `✨ 최신만 (구버전 ${hiddenLegacyCount}건 숨김)`}
                  </button>
                )}
                {duplicateQuestionMap && duplicateQuestionMap.size > 0 && (
                  <button
                    type="button"
                    onClick={() => setOnlyDupQuestions((prev) => !prev)}
                    className={`text-[11px] px-2 py-1 rounded font-bold border transition-colors ${
                      onlyDupQuestions
                        ? "bg-rose-600 text-white border-rose-600 shadow-sm"
                        : "bg-rose-50 text-rose-700 border-rose-200 hover:bg-rose-100"
                    }`}
                    title="이 묶음 안에서 지문·정답 또는 번호·정답이 동일하게 2중 적재된 의심 문항만 추려 봅니다."
                  >
                    ⚠️ 중복만 ({duplicateQuestionMap.size})
                  </button>
                )}
                <button onClick={createNewQuestion} disabled={!selectedBook || isLoading || !perms.add} className={`text-xs text-white px-2.5 py-1.5 rounded font-bold shadow-sm flex items-center gap-1 transition-colors ${perms.add ? 'bg-brand hover:bg-blue-800' : 'bg-slate-300 cursor-not-allowed'}`} title={!perms.add ? "새 문항 추가 권한이 없습니다." : ""}>
                  <span>➕</span> 새 문항 추가
                </button>
              </div>
            </div>
            <div className="relative">
              <input
                type="text"
                value={questionTextFilter}
                onChange={(e) => setQuestionTextFilter(e.target.value)}
                placeholder="🔍 문제 텍스트, 정답, 번호, 페이지 검색..."
                className="w-full px-3 py-1.5 pr-8 bg-white border border-slate-300 rounded-lg text-xs font-bold text-slate-700 outline-none focus:border-brand focus:ring-1 focus:ring-brand shadow-sm"
              />
              {questionTextFilter && (
                <button
                  onClick={() => setQuestionTextFilter("")}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-xs font-bold"
                  title="검색어 지우기"
                >
                  ✕
                </button>
              )}
            </div>
          </div>
          <div className="flex-1 overflow-y-auto p-3 custom-scroll bg-slate-50/50 relative">
            {isFetchingQuestions && questions.length > 0 && (
              <div className="sticky top-0 left-0 right-0 z-30 mb-3 p-3 rounded-xl bg-white/95 backdrop-blur-sm border border-blue-200 shadow-md flex items-center gap-2.5 text-xs font-bold text-brand">
                <span className="w-4 h-4 border-2 border-brand border-t-transparent rounded-full animate-spin shrink-0" />
                <span className="truncate">{fetchStepMessage || "교재 문항을 불러오는 중입니다..."}</span>
              </div>
            )}
            {isFetchingQuestions && questions.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center gap-3 p-6 text-center">
                <div className="w-10 h-10 border-4 border-brand border-t-transparent rounded-full animate-spin" />
                <p className="font-bold text-slate-700 text-sm">
                  {fetchStepMessage || "선택하신 교재의 문항을 불러오고 있습니다..."}
                </p>
                <div className="w-full space-y-2.5 mt-2">
                  {[1, 2, 3, 4].map((idx) => (
                    <div key={idx} className="h-16 bg-white rounded-xl border border-slate-200 p-3 animate-pulse flex flex-col justify-between">
                      <div className="h-3 bg-slate-200 rounded w-1/3" />
                      <div className="h-2.5 bg-slate-100 rounded w-4/5" />
                    </div>
                  ))}
                </div>
              </div>
            ) : questions.length === 0 ? (
              <div className="h-full flex flex-col items-center justify-center text-center gap-2.5 p-6">
                {isWorkbooksLoading || isTaxonomyLoading ? (
                  <>
                    <div className="w-8 h-8 border-3 border-indigo-500 border-t-transparent rounded-full animate-spin" />
                    <p className="text-slate-600 font-bold text-sm">
                      초기 교재 목록 및 분류 체계를 불러오는 중입니다...
                    </p>
                    {isWorkbooksLoading && workbookScanProgress > 0 && (
                      <div className="w-48 bg-slate-200 h-2 rounded-full overflow-hidden mt-1">
                        <div
                          className="h-full bg-indigo-600 transition-all duration-200"
                          style={{ width: `${workbookScanProgress}%` }}
                        />
                      </div>
                    )}
                    <p className="text-xs text-slate-400 font-medium">
                      상단에 이미 로드된 교재는 지금 바로 선택하여 조회하실 수 있습니다.
                    </p>
                  </>
                ) : (
                  <p className="text-slate-400 font-bold text-sm">상단에서 교재를 선택해 조회해주세요.</p>
                )}
              </div>
            ) : (
              <div className="flex flex-col gap-3">
                {renderGroups.map((group: any, gIdx: number) => {
                  const { root, descendants } = group;
                  const isRootCurrent = isItemInSelectedBook(root);
                  const rootDupFlag = (duplicateQuestionMap as Map<string, QuestionDuplicateFlag> | undefined)?.get(
                    String(root.question_id)
                  );

                  return (
                    <div key={`group-${root.question_id}-${gIdx}`} className="flex flex-col relative">
                      
                      {/* ROOT 렌더링 */}
                      <div 
                        id={`q-list-${root.question_id}`} 
                        onClick={() => handleQuestionClick(root)} 
                        className={`transition-all cursor-pointer shadow-sm relative flex flex-col p-2.5 z-10
                          ${selectedQuestion?.question_id === root.question_id 
                              ? (isRootCurrent ? 'ring-2 ring-brand bg-blue-50/50' : 'ring-2 ring-slate-400 bg-slate-100') 
                              : (isRootCurrent ? 'hover:border-blue-300 hover:shadow-md bg-white' : 'hover:border-slate-400 bg-slate-50')
                          }
                          ${isRootCurrent 
                            ? `ml-6 rounded-xl border-2 ${rootDupFlag ? 'border-rose-300' : 'border-slate-200'}` 
                            : 'ml-0 rounded-lg border border-slate-300 border-dashed opacity-90' 
                          }
                        `}
                      >
                        {isRootCurrent ? (
                          <>
                            {selectedQuestion?.question_id === root.question_id && <div className="absolute left-0 top-0 w-1.5 h-full bg-brand rounded-l-xl"></div>}
                            <div className="flex justify-between items-start gap-2">
                              <div className="flex items-center gap-2 flex-1 flex-wrap leading-tight">
                                {root.derivation_type === '유사' ? (
                                  <span className="font-bold px-1.5 py-0.5 rounded shadow-sm border text-xs text-amber-700 bg-amber-100 border-amber-200 whitespace-nowrap">💡 유사</span>
                                ) : root.derivation_type === 'TWIN' || root.derivation_type === '쌍둥이' ? (
                                  <span className="font-bold px-1.5 py-0.5 rounded shadow-sm border text-xs text-fuchsia-700 bg-fuchsia-100 border-fuchsia-200 whitespace-nowrap">👯 쌍둥이</span>
                                ) : (
                                  <span className="font-bold px-1.5 py-0.5 rounded shadow-sm border text-xs text-slate-400 bg-slate-100 border-slate-200 whitespace-nowrap">미배정</span>
                                )}
                                <span className="text-xs font-bold text-slate-500 whitespace-nowrap">p.{root.final_printed_page || root.detected_page_num || '?'}</span>
                                <span className="font-bold text-sm text-slate-800 whitespace-nowrap">{formatQNum(root.question_number, root.sub_num)}</span>
                                {rootDupFlag && (
                                  <span
                                    className="font-bold px-1.5 py-0.5 rounded border text-[11px] text-rose-700 bg-rose-50 border-rose-300 whitespace-nowrap"
                                    title={`묶음 내부 중복 의심 (${rootDupFlag.reason}, ${rootDupFlag.dupCount}개 중 ${rootDupFlag.dupOrder}번째)`}
                                  >
                                    ⚠️ 2중중복 ({rootDupFlag.dupOrder}/{rootDupFlag.dupCount})
                                  </span>
                                )}
                              </div>
                              <div className="shrink-0 pt-0.5">
                                 {(root.taxonomy_id && root.taxonomy_id !== '미분류') ? (
                                    <span className="text-xs font-bold text-emerald-600 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">분류됨</span>
                                 ) : (
                                    <span className="text-xs font-bold text-rose-600 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded animate-pulse">수정필요</span>
                                 )}
                              </div>
                            </div>
                            <div className="font-medium text-xs text-slate-700 line-clamp-2 leading-relaxed whitespace-pre-wrap mt-1">
                              {root.question}
                            </div>
                          </>
                        ) : (
                          <>
                            {selectedQuestion?.question_id === root.question_id && <div className="absolute left-0 top-0 w-1 h-full bg-slate-400 rounded-l-lg"></div>}
                            <div className="flex justify-between items-start opacity-80 hover:opacity-100 transition-opacity gap-2">
                              <div className="flex items-center gap-1.5 flex-wrap flex-1 leading-tight">
                                <span className="font-bold text-xs text-slate-500 whitespace-nowrap">{formatQNum(root.question_number, root.sub_num)}</span>
                                <span className="text-xs font-bold text-slate-400 break-all">[{root.source_book_name} p.{root.final_printed_page || root.detected_page_num || '?'}] 부모</span>
                              </div>
                              <div className="shrink-0">
                                 {(root.taxonomy_id && root.taxonomy_id !== '미분류') ? (
                                    <span className="text-[8px] font-bold text-emerald-600 bg-emerald-50 border border-emerald-200 px-1 rounded">분류됨</span>
                                 ) : (
                                    <span className="text-[8px] font-bold text-rose-600 bg-rose-50 border border-rose-200 px-1 rounded">수정필요</span>
                                 )}
                              </div>
                            </div>
                            <div className="font-medium text-xs text-slate-400 line-clamp-1 truncate mt-1">
                              {root.question}
                            </div>
                          </>
                        )}
                      </div>

                      {/* DESCENDANTS 렌더링 */}
                      {descendants.length > 0 && (
                        <div className="flex flex-col gap-1.5 relative mt-1.5">
                          {!isRootCurrent && (
                            <div className="absolute top-[-10px] left-[11px] w-[18px] border-l-2 border-b-2 border-slate-200 rounded-bl-lg h-[24px] z-0"></div>
                          )}
                          
                          {descendants.map((desc: any) => {
                            const isDescCurrent = isItemInSelectedBook(desc);
                            const descDupFlag = (duplicateQuestionMap as Map<string, QuestionDuplicateFlag> | undefined)?.get(
                              String(desc.question_id)
                            );
                            return (
                              <div 
                                id={`q-list-${desc.question_id}`} 
                                key={desc.question_id}
                                onClick={() => handleQuestionClick(desc)} 
                                className={`transition-all cursor-pointer shadow-sm relative flex flex-col p-2.5 z-10
                                  ${selectedQuestion?.question_id === desc.question_id 
                                      ? (isDescCurrent ? 'ring-2 ring-brand bg-blue-50/50' : 'ring-2 ring-slate-400 bg-slate-100') 
                                      : (isDescCurrent ? 'hover:border-blue-300 hover:shadow-md bg-white' : 'hover:border-slate-400 bg-slate-50')
                                  }
                                  ${isDescCurrent 
                                    ? `ml-6 rounded-xl border-2 ${descDupFlag ? 'border-rose-300' : 'border-slate-200'}` 
                                    : 'ml-12 rounded-lg border border-slate-300 border-dashed opacity-90' 
                                  }
                                `}
                              >
                                {isDescCurrent ? (
                                  <>
                                    {selectedQuestion?.question_id === desc.question_id && <div className="absolute left-0 top-0 w-1.5 h-full bg-brand rounded-l-xl"></div>}
                                    <div className="flex justify-between items-start gap-2">
                                      <div className="flex items-center gap-2 flex-1 flex-wrap leading-tight">
                                        {desc.derivation_type === '유사' ? (
                                          <span className="font-bold px-1.5 py-0.5 rounded shadow-sm border text-xs text-amber-700 bg-amber-100 border-amber-200 whitespace-nowrap">💡 유사</span>
                                        ) : desc.derivation_type === 'TWIN' || desc.derivation_type === '쌍둥이' ? (
                                          <span className="font-bold px-1.5 py-0.5 rounded shadow-sm border text-xs text-fuchsia-700 bg-fuchsia-100 border-fuchsia-200 whitespace-nowrap">👯 쌍둥이</span>
                                        ) : (
                                          <span className="font-bold px-1.5 py-0.5 rounded shadow-sm border text-xs text-slate-400 bg-slate-100 border-slate-200 whitespace-nowrap">미배정</span>
                                        )}
                                        <span className="text-xs font-bold text-slate-500 whitespace-nowrap">p.{desc.final_printed_page || desc.detected_page_num || '?'}</span>
                                        <span className="font-bold text-sm text-slate-800 whitespace-nowrap">{formatQNum(desc.question_number, desc.sub_num)}</span>
                                        {descDupFlag && (
                                          <span
                                            className="font-bold px-1.5 py-0.5 rounded border text-[11px] text-rose-700 bg-rose-50 border-rose-300 whitespace-nowrap"
                                            title={`묶음 내부 중복 의심 (${descDupFlag.reason}, ${descDupFlag.dupCount}개 중 ${descDupFlag.dupOrder}번째)`}
                                          >
                                            ⚠️ 2중중복 ({descDupFlag.dupOrder}/{descDupFlag.dupCount})
                                          </span>
                                        )}
                                      </div>
                                      <div className="shrink-0 pt-0.5">
                                         {(desc.taxonomy_id && desc.taxonomy_id !== '미분류') ? (
                                            <span className="text-xs font-bold text-emerald-600 bg-emerald-50 border border-emerald-200 px-1.5 py-0.5 rounded">분류됨</span>
                                         ) : (
                                            <span className="text-xs font-bold text-rose-600 bg-rose-50 border border-rose-200 px-1.5 py-0.5 rounded animate-pulse">수정필요</span>
                                         )}
                                      </div>
                                    </div>
                                    <div className="font-medium text-xs text-slate-700 line-clamp-2 leading-relaxed whitespace-pre-wrap mt-1">
                                      {desc.question}
                                    </div>
                                  </>
                                ) : (
                                  <>
                                    <div className="flex justify-between items-start opacity-80 hover:opacity-100 transition-opacity gap-2">
                                      <div className="flex items-center gap-1.5 flex-wrap flex-1 leading-tight">
                                        <span className="font-bold text-xs text-slate-500 whitespace-nowrap">{formatQNum(desc.question_number, desc.sub_num)}</span>
                                        <span className="text-xs font-bold text-slate-400 break-all">[{desc.source_book_name} p.{desc.final_printed_page || desc.detected_page_num || '?'}] 연결됨</span>
                                      </div>
                                    </div>
                                    <div className="font-medium text-xs text-slate-400 line-clamp-1 truncate mt-1">
                                      {desc.question}
                                    </div>
                                  </>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}

                {trueOrphans.length > 0 && !onlyDupQuestions && (
                  <div className="pt-4 mt-4 border-t border-slate-200">
                    <div className="text-xs font-bold text-rose-500 mb-2 px-2 bg-rose-50 py-1 rounded-md border border-rose-100 inline-block">⚠️ 원본이 완전히 유실된 문항</div>
                    <div className="flex flex-col gap-2">
                      {trueOrphans.map((q: any) => {
                        const isSelected = selectedQuestion?.question_id === q.question_id;
                        const isSimilar = q.derivation_type === '유사';
                        const myTwins = getDescendants(String(q.question_id).trim().toLowerCase());
                        const isCurrentBook = q.source_book_name === selectedBook;
                        const pageStr = q.final_printed_page || q.detected_page_num || '?';

                        return (
                          <React.Fragment key={q.question_id}>
                            <div id={`q-list-${q.question_id}`} onClick={() => handleQuestionClick(q)} 
                              className={`transition-all cursor-pointer shadow-sm relative overflow-hidden flex flex-col gap-1.5 
                                ${isSelected ? 'border-rose-500 bg-rose-50/50 ring-1 ring-rose-500' : 'hover:border-rose-300'}
                                ${isCurrentBook ? 'p-3 rounded-xl border-2 mt-1 ml-6' : 'p-2.5 rounded-lg border border-dashed opacity-90 ml-0'}
                                ${!isSelected && isCurrentBook ? 'border-slate-200 bg-white' : ''}
                                ${!isSelected && !isCurrentBook ? 'border-slate-300 bg-slate-50' : ''}
                              `}
                            >
                              <div className="flex justify-between items-start">
                                <div className="flex items-center gap-1.5 flex-wrap flex-1 pr-2 leading-tight">
                                  <span className={`font-bold px-1.5 py-0.5 rounded shadow-sm border ${isSimilar ? 'text-amber-700 bg-amber-100 border-amber-200' : 'text-fuchsia-700 bg-fuchsia-100 border-fuchsia-200'} ${isCurrentBook ? 'text-xs' : 'text-xs'}`}>
                                    {q.derivation_type || '쌍둥이'}
                                  </span>
                                  
                                  {isCurrentBook ? (
                                    <>
                                      <span className="text-xs font-bold text-slate-500">p.{pageStr}</span>
                                      <span className="font-bold text-sm text-slate-800">
                                        {formatQNum(q.question_number, q.sub_num)}
                                      </span>
                                    </>
                                  ) : (
                                    <>
                                      <span className="font-bold text-xs text-slate-700">
                                        {formatQNum(q.question_number, q.sub_num)}
                                      </span>
                                      <span className="text-xs font-bold text-slate-400 ml-1 break-all">
                                        [{q.source_book_name} p.{pageStr}]
                                      </span>
                                    </>
                                  )}
                                </div>
                              </div>
                              <div className={`font-medium whitespace-pre-wrap ${isCurrentBook ? 'text-xs text-slate-700 line-clamp-3' : 'text-xs text-slate-600 line-clamp-1 truncate'}`}>
                                {q.question}
                              </div>
                            </div>
                            
                            {myTwins.length > 0 && (
                              <div className="pl-5 ml-3 my-1 border-l-2 border-indigo-200 flex flex-col gap-1.5 relative">
                                <div className="absolute top-0 left-0 w-3 border-t-2 border-indigo-200 mt-4"></div>
                                {myTwins.map((twin: any) => {
                                  const isTwinSelected = selectedQuestion?.question_id === twin.question_id;
                                  const isTwinCurrentBook = twin.source_book_name === selectedBook;
                                  const twinPageStr = twin.final_printed_page || twin.detected_page_num || '?';

                                  return (
                                    <div id={`q-list-${twin.question_id}`} key={twin.question_id} onClick={() => handleQuestionClick(twin)} 
                                      className={`transition-all cursor-pointer shadow-sm relative overflow-hidden flex flex-col gap-1.5 
                                        ${isTwinSelected ? 'border-indigo-500 bg-indigo-50/50 ring-1 ring-indigo-500' : 'hover:border-indigo-300'}
                                        ${isTwinCurrentBook ? 'p-3 rounded-xl border-2 mt-1 ml-6' : 'p-2.5 rounded-lg border ml-12'}
                                        ${!isTwinSelected && isTwinCurrentBook ? 'border-slate-200 bg-white' : ''}
                                        ${!isTwinSelected && !isTwinCurrentBook ? 'border-slate-200 bg-white' : ''}
                                      `}
                                    >
                                      <div className="flex justify-between items-start">
                                        <div className="flex items-center gap-1.5 flex-wrap flex-1 pr-2 leading-tight">
                                          <span className={`font-bold px-1.5 py-0.5 rounded shadow-sm border text-fuchsia-700 bg-fuchsia-100 border-fuchsia-200 ${isTwinCurrentBook ? 'text-xs' : 'text-xs'}`}>
                                            {twin.derivation_type || '쌍둥이'}
                                          </span>
                                          
                                          {isTwinCurrentBook ? (
                                            <>
                                              <span className="text-xs font-bold text-slate-500">p.{twinPageStr}</span>
                                              <span className="font-bold text-sm text-slate-800">
                                                {formatQNum(twin.question_number, twin.sub_num)}
                                              </span>
                                            </>
                                          ) : (
                                            <>
                                              <span className="font-bold text-xs text-slate-700">
                                                {formatQNum(twin.question_number, twin.sub_num)}
                                              </span>
                                              <span className="text-xs font-bold text-slate-400 ml-1 break-all">
                                                [{twin.source_book_name} p.{twinPageStr}]
                                              </span>
                                            </>
                                          )}
                                        </div>
                                      </div>
                                      <div className={`font-medium whitespace-pre-wrap ${isTwinCurrentBook ? 'text-xs text-slate-700 line-clamp-3' : 'text-xs text-slate-600 line-clamp-1 truncate'}`}>
                                        {twin.question}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </React.Fragment>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* 우측: 뷰어 & 수정 에디터 */}
        <div id="taxonomy-question-viewer" className="flex-1 bg-white border border-slate-200 rounded-2xl shadow-sm flex flex-col overflow-hidden relative">
          
          {isFetchingQuestions && !selectedQuestion ? (
            <div className="h-full flex flex-col items-center justify-center text-slate-600 font-bold gap-3 p-8">
              <div className="w-12 h-12 border-4 border-brand border-t-transparent rounded-full animate-spin" />
              <p className="text-base">{fetchStepMessage || "선택하신 교재의 문항 데이터를 불러오고 있습니다..."}</p>
              <p className="text-xs text-slate-400 font-medium">문항 로드가 완료되면 좌측 리스트에서 바로 선택하실 수 있습니다.</p>
            </div>
          ) : !selectedQuestion ? (
            <div className="h-full flex flex-col items-center justify-center text-slate-400 font-bold opacity-75 gap-2 p-8 text-center">
              {isTaxonomyLoading || isWorkbooksLoading ? (
                <>
                  <div className="w-10 h-10 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin mb-2" />
                  <p className="text-slate-600 text-base">
                    에디터 분류 체계 및 교재 인덱스를 준비하고 있습니다...
                  </p>
                  <p className="text-xs text-slate-400 font-medium">
                    첫 로드 이후에는 캐시되어 대기 시간 없이 즉시 열립니다.
                  </p>
                </>
              ) : (
                <>
                  <span className="text-5xl mb-2">👈</span>
                  <p>{questions.length > 0 ? "좌측에서 수정할 문제를 선택해주세요." : "상단에서 작업할 교재를 먼저 선택해주세요."}</p>
                </>
              )}
            </div>
          ) : (
            <>
              {/* 상단 뷰어 및 문제 수정 영역 */}
              <div className={`p-6 overflow-y-auto custom-scroll border-b-4 border-slate-100 bg-white flex flex-col transition-all ${isEditingContent ? 'flex-1' : 'flex-[2]'}`}>
                <div className="flex items-start justify-between gap-3 mb-4 shrink-0">
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="bg-brand text-white px-3 py-1 rounded-lg text-sm font-bold shadow-sm w-max">
                        {selectedQuestion.final_printed_page || selectedQuestion.detected_page_num || '?'}p - {formatQNum(selectedQuestion.question_number, selectedQuestion.sub_num)}
                      </span>
                      <span className="bg-fuchsia-50 border border-fuchsia-200 text-fuchsia-700 px-2.5 py-1 rounded-lg text-xs font-bold shadow-sm">
                        난이도: {selectedQuestion.difficulty || '미지정'}
                      </span>
                      <span className="bg-sky-50 border border-sky-200 text-sky-700 px-2.5 py-1 rounded-lg text-xs font-bold shadow-sm">
                        정답률: {selectedQuestion.solving_probability !== null && selectedQuestion.solving_probability !== undefined ? `${selectedQuestion.solving_probability}%` : '미입력'}
                      </span>
                    </div>
                    
                    <div className="flex flex-wrap items-stretch gap-2 mt-1">
                      <button 
                        type="button"
                        onClick={() => handleAutoFillTaxonomy(selectedQuestion.taxonomy_id)}
                        className="text-xs font-bold text-slate-500 bg-slate-50 hover:bg-indigo-50 border border-slate-200 hover:border-indigo-300 px-3 py-1.5 rounded-lg flex flex-col leading-snug text-left transition-colors cursor-pointer group shadow-sm"
                      >
                        <span className="text-xs text-slate-400 mb-0.5 group-hover:text-indigo-500 transition-colors flex items-center gap-2">
                          <span>🪄 현재 분류 (클릭 시 하단 자동 세팅)</span>
                          <span className="ml-auto font-mono text-xs bg-white px-1 py-0.5 rounded border border-slate-200">{selectedQuestion.taxonomy_id || '미분류'}</span>
                        </span>
                        <span className={selectedQuestion.taxonomy_id && selectedQuestion.taxonomy_id !== '미분류' ? 'text-emerald-700' : 'text-rose-500'}>
                          {getKoreanPath(selectedQuestion.taxonomy_id, selectedQuestion.taxonomy_name)}
                        </span>
                      </button>

                      {selectedQuestion.sub_taxonomy_id &&
                        selectedQuestion.sub_taxonomy_id !== '미분류' &&
                        selectedQuestion.sub_taxonomy_id !== 'None' &&
                        selectedQuestion.sub_taxonomy_id !== 'null' && (
                          <button
                            type="button"
                            onClick={() => handleAutoFillTaxonomy(selectedQuestion.sub_taxonomy_id)}
                            className="text-xs font-bold text-slate-500 bg-violet-50/60 hover:bg-violet-100/70 border border-violet-200 hover:border-violet-300 px-3 py-1.5 rounded-lg flex flex-col leading-snug text-left transition-colors cursor-pointer group shadow-sm"
                          >
                            <span className="text-xs text-violet-500 mb-0.5 group-hover:text-violet-700 transition-colors flex items-center gap-2">
                              <span>🧭 서브 분류 (클릭 시 하단 자동 세팅)</span>
                              <span className="ml-auto font-mono text-xs bg-white text-violet-700 px-1 py-0.5 rounded border border-violet-200">{selectedQuestion.sub_taxonomy_id}</span>
                            </span>
                            <span className="text-violet-800">
                              {getKoreanPath(selectedQuestion.sub_taxonomy_id, selectedQuestion.sub_taxonomy_name)}
                            </span>
                          </button>
                        )}
                    </div>
                  </div>
                  
                  {!isEditingContent ? (
                    <div className="flex gap-2 shrink-0">
                      <button
                        onClick={openTwinGeneratorModal}
                        disabled={!perms.twin}
                        className={`px-3 py-2 font-bold text-xs rounded-lg transition-colors shadow-md flex items-center gap-1.5 ${
                          perms.twin
                            ? 'bg-gradient-to-r from-fuchsia-600 to-indigo-600 hover:from-fuchsia-500 hover:to-indigo-500 text-white cursor-pointer'
                            : 'bg-slate-100 text-slate-400 cursor-not-allowed'
                        }`}
                        title={
                          !perms.twin
                            ? "생성 권한이 없습니다."
                            : selectedQuestion.parent_question_id
                            ? "현재 쌍둥이 문항을 바탕으로 부모 문항에 소속될 새로운 형제(쌍둥이/유사) 문항을 생성합니다."
                            : "현재 문항의 쌍둥이/유사 문항을 생성합니다."
                        }
                      >
                        <span>👯</span>
                        <span>{selectedQuestion.parent_question_id ? "AI 형제/유사생성" : "AI 유사생성"}</span>
                      </button>

                      <button 
                        onClick={() => {
                          setCloneForm({ 
                            targetBookName: selectedBook, 
                            pageNumber: selectedQuestion.final_printed_page || '', 
                            questionNumber: selectedQuestion.question_number || '',
                            subNumber: selectedQuestion.sub_num || ''
                          });
                          setIsCloneModalOpen(true);
                        }} 
                        disabled={!perms.add} 
                        className={`px-3 py-2 font-bold text-xs rounded-lg transition-colors border shadow-sm flex items-center gap-1.5 ${perms.add ? 'bg-slate-100 hover:bg-slate-200 text-emerald-700 border-emerald-200' : 'bg-slate-50 text-slate-300 border-slate-100 cursor-not-allowed'}`} 
                        title={!perms.add ? "새 문항 추가 권한이 없습니다." : "현재 문제를 다른 교재로 복제합니다."}
                      >
                        <span>📋</span> 타 교재로 복제
                      </button>

                      <button 
                        onClick={handleFixLatex} 
                        disabled={!perms.edit || isFixingLatex} 
                        className={`px-3 py-2 font-bold text-xs rounded-lg transition-colors border shadow-sm flex items-center gap-1.5 ${perms.edit && !isFixingLatex ? 'bg-blue-50 hover:bg-blue-100 text-blue-700 border-blue-200' : 'bg-slate-50 text-slate-300 border-slate-100 cursor-not-allowed'}`} 
                        title="AI를 사용하여 깨진 텍스트 수식을 정교한 LaTeX로 일괄 복구합니다."
                      >
                        {isFixingLatex ? <><span>🪄</span> 복구 중...</> : <><span>🪄</span> AI 수식 자동 복구</>}
                      </button>
                      
                      <button onClick={() => setIsEditingContent(true)} disabled={!perms.edit} className={`px-3 py-2 font-bold text-xs rounded-lg transition-colors border shadow-sm flex items-center gap-1.5 ${perms.edit ? 'bg-slate-100 hover:bg-slate-200 text-slate-700 border-slate-300' : 'bg-slate-50 text-slate-300 border-slate-100 cursor-not-allowed'}`} title={!perms.edit ? "수정 권한이 없습니다." : ""}>
                        <span>✏️</span> 문항 수정
                      </button>

                      <button onClick={deleteQuestion} disabled={!perms.delete} className={`px-3 py-2 font-bold text-xs rounded-lg transition-colors border shadow-sm flex items-center gap-1.5 ${perms.delete ? 'bg-rose-50 hover:bg-rose-100 text-rose-600 border-rose-200' : 'bg-slate-50 text-slate-300 border-slate-100 cursor-not-allowed'}`} title={!perms.delete ? "삭제 권한이 없습니다." : ""}>
                        <span>🗑️</span> 삭제
                      </button>
                    </div>
                  ) : (
                    <div className="flex gap-2 shrink-0">
                      <button onClick={saveQuestionContent} disabled={isLoading} className="px-5 py-2.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold text-xs rounded-lg transition-colors shadow-sm">
                        저장하기
                      </button>
                      <button onClick={() => { setIsEditingContent(false); handleQuestionClick(selectedQuestion); }} className="px-4 py-2.5 bg-white hover:bg-slate-50 text-slate-600 border border-slate-300 font-bold text-xs rounded-lg transition-colors">
                        취소
                      </button>
                    </div>
                  )}
                </div>
                
                {!isEditingContent ? (
                  <div key={`view-wrapper-${selectedQuestion.question_id}`} className="flex flex-col">
                    <div className="text-base font-medium text-slate-800 leading-relaxed whitespace-pre-wrap p-4 bg-slate-50 rounded-xl border border-slate-200 shadow-inner mt-2">
                      {selectedQuestion.question}
                    </div>
                    
                    {/* 🌟 원본 이미지 1, 2 모두 출력 및 너비 비율(width %) 적용 */}
                    {(selectedQuestion.image_url || selectedQuestion.image_2_url) && (
                      <div className="mt-4 flex flex-col gap-4">
                        {selectedQuestion.image_url && (
                          <div className="w-full flex justify-center">
                             <img src={getCleanUrl(selectedQuestion.image_url)} alt="문제 이미지 1" 
                                  className="rounded-lg border border-slate-200 shadow-sm mix-blend-multiply" 
                                  style={{ width: getBoxWidth(selectedQuestion.image_box), maxHeight: '400px', objectFit: 'contain' }} />
                          </div>
                        )}
                        {selectedQuestion.image_2_url && (
                           <div className="w-full flex justify-center">
                             <img src={getCleanUrl(selectedQuestion.image_2_url)} alt="문제 이미지 2" 
                                  className="rounded-lg border border-slate-200 shadow-sm mix-blend-multiply" 
                                  style={{ width: getBoxWidth(selectedQuestion.image_2_box), maxHeight: '400px', objectFit: 'contain' }} />
                           </div>
                        )}
                      </div>
                    )}

                    {selectedQuestion.question_2 && String(selectedQuestion.question_2).trim() !== '' && (
                      <div className="text-base font-medium text-slate-800 leading-relaxed whitespace-pre-wrap p-4 bg-slate-50 rounded-xl border border-slate-200 shadow-inner mt-4">
                        {selectedQuestion.question_2}
                      </div>
                    )}

                    {selectedQuestion.answer && (
                      <div className="mt-6 text-sm font-bold text-blue-700 bg-blue-50 p-3 rounded-xl border border-blue-100">
                        정답: {selectedQuestion.answer}
                      </div>
                    )}

                    {(selectedQuestion.step_1_concept || selectedQuestion.step_2_approach || selectedQuestion.step_3_process || selectedQuestion.step_4_conclusion) && (
                      <div className="mt-4 p-4 border border-emerald-200 bg-emerald-50/30 rounded-xl space-y-3">
                        <h4 className="text-xs font-bold text-emerald-700 border-b border-emerald-200 pb-2 mb-3">📝 단계별 풀이</h4>
                        {selectedQuestion.step_1_concept && <div className="text-[13px] text-slate-700"><span className="font-bold text-emerald-600 w-16 inline-block">1. 개념</span>{selectedQuestion.step_1_concept}</div>}
                        {selectedQuestion.step_2_approach && <div className="text-[13px] text-slate-700"><span className="font-bold text-emerald-600 w-16 inline-block">2. 접근</span>{selectedQuestion.step_2_approach}</div>}
                        {selectedQuestion.step_3_process && <div className="text-[13px] text-slate-700"><span className="font-bold text-emerald-600 w-16 inline-block">3. 과정</span>{selectedQuestion.step_3_process}</div>}
                        {selectedQuestion.step_4_conclusion && <div className="text-[13px] text-slate-700"><span className="font-bold text-emerald-600 w-16 inline-block">4. 결론</span>{selectedQuestion.step_4_conclusion}</div>}
                      </div>
                    )}

                    {/* 🌟 정답 이미지 출력 및 너비 비율(width %) 적용 */}
                    {(selectedQuestion.answer_image_url || selectedQuestion.answer_image_2_url) && (
                      <div className="mt-4 flex flex-col gap-4 w-full">
                        {selectedQuestion.answer_image_url && (
                           <div className="w-full flex justify-center">
                             <img src={getCleanUrl(selectedQuestion.answer_image_url)} alt="정답 이미지 1" 
                                  className="rounded-lg border border-emerald-200 shadow-sm mix-blend-multiply object-contain" 
                                  style={{ width: getBoxWidth(selectedQuestion.answer_image_box), maxHeight: '400px' }} draggable="false" />
                           </div>
                        )}
                        {selectedQuestion.answer_image_2_url && (
                           <div className="w-full flex justify-center">
                             {/* answer_image_2_box는 DB에 없으므로 기본 너비 100% 적용 */}
                             <img src={getCleanUrl(selectedQuestion.answer_image_2_url)} alt="정답 이미지 2" 
                                  className="rounded-lg border border-emerald-200 shadow-sm mix-blend-multiply object-contain" 
                                  style={{ width: '100%', maxHeight: '400px' }} draggable="false" />
                           </div>
                        )}
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="flex flex-col gap-4 flex-1 pb-10 mt-2">
                    
                    <div className="flex gap-4 p-4 bg-slate-100 rounded-xl border border-slate-200 flex-wrap">
                      <div className="flex flex-col gap-1.5 flex-1 min-w-[100px]">
                        <label className="text-xs font-bold text-slate-500">페이지 번호</label>
                        <input type="text" value={editForm.page_number} onChange={e => setEditForm({...editForm, page_number: e.target.value})} className="px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-brand outline-none shadow-sm bg-white" />
                      </div>
                      <div className="flex flex-col gap-1.5 flex-1 min-w-[100px]">
                        <label className="text-xs font-bold text-slate-500">문항 번호</label>
                        <input type="text" value={editForm.question_number} onChange={e => setEditForm({...editForm, question_number: e.target.value})} className="px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-brand outline-none shadow-sm bg-white" />
                      </div>
                      <div className="flex flex-col gap-1.5 flex-1 min-w-[100px]">
                        <label className="text-xs font-bold text-slate-500">서브 번호(꼬리)</label>
                        <input type="number" value={editForm.sub_num} onChange={e => setEditForm({...editForm, sub_num: e.target.value})} className="px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-brand outline-none shadow-sm bg-white" />
                      </div>
                      <div className="flex flex-col gap-1.5 flex-1 min-w-[100px]">
                        <label className="text-xs font-bold text-slate-500">난이도</label>
                        <select value={editForm.difficulty || '미지정'} onChange={e => setEditForm({...editForm, difficulty: e.target.value})} className="px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-brand outline-none shadow-sm bg-white">
                          <option value="최상">최상</option>
                          <option value="상">상</option>
                          <option value="중">중</option>
                          <option value="하">하</option>
                          <option value="최하">최하</option>
                          <option value="미지정">미지정</option>
                        </select>
                      </div>
                      <div className="flex flex-col gap-1.5 flex-1 min-w-[100px]">
                        <label className="text-xs font-bold text-slate-500">예상 정답률(%)</label>
                        <input type="number" step="0.1" value={editForm.solving_probability} onChange={e => setEditForm({...editForm, solving_probability: e.target.value})} placeholder="빈칸 가능" className="px-3 py-2 border border-slate-300 rounded-lg text-sm font-bold focus:ring-2 focus:ring-brand outline-none shadow-sm bg-white" />
                      </div>
                    </div>

                    <div className="flex flex-col gap-1.5">
                      <label className="text-xs font-bold text-slate-500">
                        문제 텍스트 (LaTeX 수식은 <code className="font-mono text-indigo-500 bg-indigo-50 px-1 py-0.5 rounded border border-indigo-100">$</code> 기호 또는 <code className="font-mono text-indigo-500 bg-indigo-50 px-1 py-0.5 rounded border border-indigo-100">$$</code> 기호로 양끝을 감싸서 사용)
                      </label>
                      <textarea value={editForm.question} onChange={e => setEditForm({ ...editForm, question: e.target.value })} className="w-full min-h-[300px] p-3 border border-slate-300 rounded-xl focus:ring-2 focus:ring-brand outline-none text-sm font-medium leading-relaxed resize-y bg-yellow-50/30" />
                    </div>
                    
                    <div className="grid grid-cols-2 gap-4 mt-2">
                      {/* 🌟 슬라이더가 추가된 renderImageBox 호출 부분 */}
                      {renderImageBox("문제 이미지 1", "image_url", "image_box", "indigo")}
                      {renderImageBox("문제 이미지 2", "image_2_url", "image_2_box", "indigo")}
                    </div>

                    <div className="flex flex-col gap-1.5 mt-2">
                      <label className="text-xs font-bold text-slate-500">
                        문제 텍스트 2 — 이미지 하단 출력 (선택, <code className="font-mono text-indigo-500 bg-indigo-50 px-1 py-0.5 rounded border border-indigo-100">question_2</code>)
                      </label>
                      <textarea
                        value={editForm.question_2 || ''}
                        onChange={e => setEditForm({ ...editForm, question_2: e.target.value })}
                        placeholder="문제 이미지 1 / 2 아래에 이어서 출력될 텍스트가 있는 경우 입력하세요."
                        className="w-full min-h-[110px] p-3 border border-slate-300 rounded-xl focus:ring-2 focus:ring-brand outline-none text-sm font-medium leading-relaxed resize-y bg-yellow-50/20"
                      />
                    </div>
                    
                    <div className="flex flex-col gap-1.5 mt-4">
                      <label className="text-xs font-bold text-slate-500">정답 텍스트</label>
                      <input type="text" value={editForm.answer} onChange={e => setEditForm({ ...editForm, answer: e.target.value })} className="w-full p-3 border border-slate-300 rounded-xl focus:ring-2 focus:ring-brand outline-none text-sm font-bold" />
                    </div>

                    <div className="border-t border-slate-200 my-2 pt-4">
                      <h4 className="text-sm font-bold text-emerald-700 mb-3">📝 4단계 풀이 과정</h4>
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        <div className="flex flex-col gap-1">
                          <label className="text-xs font-bold text-slate-500">Step 1. 개념</label>
                          <textarea value={editForm.step_1_concept} onChange={e => setEditForm({ ...editForm, step_1_concept: e.target.value })} className="w-full h-20 p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500 outline-none text-[13px] resize-none" />
                        </div>
                        <div className="flex flex-col gap-1">
                          <label className="text-xs font-bold text-slate-500">Step 2. 접근</label>
                          <textarea value={editForm.step_2_approach} onChange={e => setEditForm({ ...editForm, step_2_approach: e.target.value })} className="w-full h-20 p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500 outline-none text-[13px] resize-none" />
                        </div>
                        <div className="flex flex-col gap-1">
                          <label className="text-xs font-bold text-slate-500">Step 3. 과정</label>
                          <textarea value={editForm.step_3_process} onChange={e => setEditForm({ ...editForm, step_3_process: e.target.value })} className="w-full h-20 p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500 outline-none text-[13px] resize-none" />
                        </div>
                        <div className="flex flex-col gap-1">
                          <label className="text-xs font-bold text-slate-500">Step 4. 결론</label>
                          <textarea value={editForm.step_4_conclusion} onChange={e => setEditForm({ ...editForm, step_4_conclusion: e.target.value })} className="w-full h-20 p-2.5 border border-slate-300 rounded-lg focus:ring-2 focus:ring-emerald-500 outline-none text-[13px] resize-none" />
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 gap-4 mt-2 mb-4">
                      {renderImageBox("정답 이미지 1", "answer_image_url", "answer_image_box", "emerald")}
                      {renderImageBox("정답 이미지 2", "answer_image_2_url", null, "emerald")}
                    </div>

                  </div>
                )}
              </div>

              {/* 하단: 8단계 Taxonomy 에디터 */}
              {!isEditingContent && (
                <div className="flex-1 p-6 bg-slate-50/50 overflow-y-auto custom-scroll flex flex-col shrink-0">
                  <h3 className="font-bold text-slate-800 mb-4 flex items-center gap-2">
                    <span>🎯</span> Taxonomy 강제 지정 (8-Depth) 
                    <span className="text-xs font-bold bg-indigo-100 text-indigo-700 px-2 py-0.5 rounded ml-2 shadow-sm">선택 상태 유지됨</span>
                    {isTaxonomyLoading && <span className="text-xs text-rose-500 animate-pulse ml-2 font-bold">분류 데이터 로딩중...</span>}
                  </h3>

                  <div className="grid grid-cols-2 xl:grid-cols-4 gap-4 mb-6">
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-bold text-slate-500">Depth 1 (학교)</label>
                      <select value={selD1} onChange={e => handleD1Change(e.target.value)} className="p-2 text-xs font-bold border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-brand shadow-sm bg-white">
                        <option value="">선택</option>{d1Options.map((o: string) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-bold text-slate-500">Depth 2 (학년/학기)</label>
                      <select value={selD2} onChange={e => handleD2Change(e.target.value)} disabled={!selD1 || d2Options.length === 0} className="p-2 text-xs font-bold border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-brand shadow-sm disabled:bg-slate-100 bg-white">
                        <option value="">{d2Options.length === 0 && selD1 ? '옵션 없음' : '선택'}</option>{d2Options.map((o: string) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-bold text-slate-500">Depth 3 (대단원)</label>
                      <select value={selD3} onChange={e => handleD3Change(e.target.value)} disabled={!selD2 || d3Options.length === 0} className="p-2 text-xs font-bold border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-brand shadow-sm disabled:bg-slate-100 bg-white">
                        <option value="">{d3Options.length === 0 && selD2 ? '옵션 없음' : '선택'}</option>{d3Options.map((o: string) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-bold text-slate-500">Depth 4 (중단원)</label>
                      <select value={selD4} onChange={e => handleD4Change(e.target.value)} disabled={!selD3 || d4Options.length === 0} className="p-2 text-xs font-bold border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-brand shadow-sm disabled:bg-slate-100 bg-white">
                        <option value="">{d4Options.length === 0 && selD3 ? '옵션 없음' : '선택'}</option>{d4Options.map((o: string) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-bold text-slate-500">Depth 5 (소단원)</label>
                      <select value={selD5} onChange={e => handleD5Change(e.target.value)} disabled={!selD4 || d5Options.length === 0} className="p-2 text-xs font-bold border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-brand shadow-sm disabled:bg-slate-100 bg-white">
                        <option value="">{d5Options.length === 0 && selD4 ? '옵션 없음' : '선택'}</option>{d5Options.map((o: string) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-bold text-slate-500">Depth 6 (유형)</label>
                      <select value={selD6} onChange={e => handleD6Change(e.target.value)} disabled={!selD5 || d6Options.length === 0} className="p-2 text-xs font-bold border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-brand shadow-sm disabled:bg-slate-100 bg-white">
                        <option value="">{d6Options.length === 0 && selD5 ? '옵션 없음' : '선택'}</option>{d6Options.map((o: string) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-bold text-slate-500">Depth 7 (개념)</label>
                      <select value={selD7} onChange={e => handleD7Change(e.target.value)} disabled={!selD6 && (!selD5 || d6Options.length > 0)} className="p-2 text-xs font-bold border border-slate-300 rounded-lg outline-none focus:ring-2 focus:ring-emerald-500 shadow-sm disabled:bg-slate-100 bg-emerald-50 text-emerald-900">
                        <option value="">{d7Options.length === 0 && (selD6 || (selD5 && d6Options.length===0)) ? '옵션 없음' : '선택'}</option>{d7Options.map((o: string) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-xs font-bold text-rose-500">Depth 8 (문항유형 - 아이템)</label>
                      <select value={selD8} onChange={e => setSelD8(e.target.value)} disabled={d8Options.length === 0} className="p-2 text-xs font-bold border border-rose-300 rounded-lg outline-none focus:ring-2 focus:ring-rose-500 shadow-sm disabled:bg-slate-100 bg-rose-50 text-rose-900">
                        <option value="">{d8Options.length === 0 ? '마지막 뎁스 없음' : '선택'}</option>
                        {d8Options.map((o: any) => {
                          const leafName = o.depth8 || o.depth7 || o.depth6 || '기본 유형';
                          return <option key={o.item_id} value={o.item_id}>{leafName}</option>;
                        })}
                      </select>
                    </div>
                  </div>

                  <div className="mt-auto flex justify-end">
                    <button 
                      onClick={saveTaxonomy} 
                      disabled={!finalCalculatedTaxId || isLoading || !perms.edit} 
                      title={!perms.edit ? "문항 & 해설 & 이미지 수정 권한이 없습니다." : ""}
                      className="px-8 py-3 bg-brand hover:bg-blue-900 disabled:bg-slate-300 disabled:cursor-not-allowed text-white font-bold rounded-xl shadow-md transition-colors flex items-center gap-2"
                    >
                      {isLoading ? "저장 중..." : "💾 DB 강제 업데이트 (Save & Next)"}
                    </button>
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}