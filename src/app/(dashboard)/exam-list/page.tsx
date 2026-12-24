// src/app/(dashboard)/exam-list/page.tsx
"use client";

import { useEffect, useState, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { getExamsAction, deleteExamAction } from "@/app/actions/examActions";
import { sanitizeExamItemsAction } from "@/app/actions/clinicActions";
import { supabase } from "@/lib/supabase"; 
import { ensureInstructorSession } from "@/lib/session";
import {
  clearExamBuilderSessionKeys,
  dedupeExamItems,
  fetchQuestionsWithFallback,
  resolveQuestionOrPlaceholder,
} from "@/lib/examItemIntegrity";

// 분리된 모달 컴포넌트 임포트
import PublishModal from "@/components/exam/PublishModal";
import GradingModal from "@/components/exam/GradingModal";
import { compareSubQuestions, buildMergedQuestionGroups, getCleanUrl } from "@/app/exam/step2/examUtils";
import { MATHJAX_FONT_INIT_SCRIPT } from "@/lib/mathJaxFontConfig";
import { getExamLineage } from "@/lib/examLineage";

type MainTabType = 'ALL' | 'EXAM' | 'WEEKLY' | 'HOMEWORK' | 'OVERDUE' | 'INCORRECT' | 'SIMILAR';
type ExamBucket = 'EXAM' | 'WEEKLY' | 'HOMEWORK' | 'OVERDUE' | 'INCORRECT' | 'SIMILAR' | 'OTHER';

const VALID_MAIN_TABS: MainTabType[] = [
  'ALL',
  'WEEKLY',
  'INCORRECT',
  'OVERDUE',
  'HOMEWORK',
  'SIMILAR',
  'EXAM',
];

function classifyExamItem(exam: any): {
  bucket: ExamBucket;
  badgeLabel: string;
  badgeColorClass: string;
  searchKeywords: string;
} {
  const rawType = String(exam?.exam_type || '').normalize('NFC').trim();
  const typeStr = rawType || '평가';
  const titleStr = String(exam?.title || '').normalize('NFC').trim();
  const subTitleStr = String(exam?.sub_title || '').normalize('NFC').trim();
  const tagsStr = String(exam?.exam_tags || '').normalize('NFC').trim();

  // 1. 미완료과제 (클리닉실·회차 이관 등으로 생성된 미완료 과제/프린트 최우선 분리)
  if (
    typeStr === '미완료과제' ||
    /^\[미완료\s*과제\]/.test(titleStr) ||
    /미완료\s*프린트/.test(titleStr)
  ) {
    return {
      bucket: 'OVERDUE',
      badgeLabel: '미완료과제',
      badgeColorClass: 'bg-rose-50 text-rose-600 border-rose-200',
      searchKeywords: '미완료과제 미완료 프린트',
    };
  }

  // 2. 쌍둥이/유사 프린트
  if (['오답유사', '과제오답유사'].includes(typeStr)) {
    return {
      bucket: 'SIMILAR',
      badgeLabel: typeStr,
      badgeColorClass: 'bg-violet-50 text-violet-600 border-violet-200',
      searchKeywords: `${typeStr} 쌍둥이 유사`,
    };
  }

  // 3. 오답 복습 프린트 (주차 오답 프린트가 주간테스트 탭에 섞이지 않도록 선분류)
  const isWeeklyWrongTitle =
    /([0-9xX]+\s*주차|주차)/.test(titleStr) && /오답\s*(프린트)?/.test(titleStr);
  if (['오답프린트', '오답'].includes(typeStr) || isWeeklyWrongTitle) {
    const label = ['오답프린트', '오답'].includes(typeStr) ? typeStr : '오답프린트';
    return {
      bucket: 'INCORRECT',
      badgeLabel: label,
      badgeColorClass: 'bg-emerald-50 text-emerald-600 border-emerald-200',
      searchKeywords: `${label} 오답 복습`,
    };
  }

  // 4. 정규 시험: 입학테스트 · 진단평가 · 중간평가 · 분기평가
  const isQuarterlyByType =
    typeStr === '분기평가' ||
    typeStr === '분기테스트' ||
    typeStr.includes('분기평가') ||
    typeStr.includes('분기테스트');
  const isQuarterlyByMeta =
    !['과제', '과제프린트', '주간테스트'].includes(typeStr) &&
    !/오답\s*(프린트|유사)?/.test(titleStr) &&
    (titleStr.includes('분기평가') ||
      titleStr.includes('분기테스트') ||
      tagsStr.includes('분기평가') ||
      tagsStr.includes('분기테스트'));

  if (isQuarterlyByType || isQuarterlyByMeta) {
    return {
      bucket: 'EXAM',
      badgeLabel:
        typeStr === '분기테스트'
          ? '분기평가'
          : isQuarterlyByType
          ? typeStr
          : '분기평가',
      badgeColorClass: 'bg-fuchsia-50 text-fuchsia-700 border-fuchsia-200',
      searchKeywords: `${typeStr} 분기평가 분기테스트 정규시험`,
    };
  }

  const isMidtermByType =
    typeStr === '중간평가' ||
    typeStr === '중간테스트' ||
    typeStr.includes('중간평가') ||
    typeStr.includes('중간테스트');
  const isMidtermByMeta =
    !['과제', '과제프린트', '주간테스트'].includes(typeStr) &&
    !/오답\s*(프린트|유사)?/.test(titleStr) &&
    (titleStr.includes('중간평가') ||
      titleStr.includes('중간테스트') ||
      tagsStr.includes('중간평가') ||
      tagsStr.includes('중간테스트'));

  if (isMidtermByType || isMidtermByMeta) {
    return {
      bucket: 'EXAM',
      badgeLabel:
        typeStr === '중간테스트'
          ? '중간평가'
          : isMidtermByType
          ? typeStr
          : '중간평가',
      badgeColorClass: 'bg-indigo-50 text-indigo-700 border-indigo-200',
      searchKeywords: `${typeStr} 중간평가 중간테스트 정규시험`,
    };
  }

  const isDiagnosticByType =
    typeStr === '입학테스트' ||
    typeStr === '진단평가' ||
    typeStr.includes('입학테스트') ||
    typeStr.includes('진단평가');
  const isDiagnosticByMeta =
    !['과제', '과제프린트', '주간테스트'].includes(typeStr) &&
    !/오답\s*(프린트|유사)?/.test(titleStr) &&
    (titleStr.includes('입학테스트') ||
      titleStr.includes('진단평가') ||
      tagsStr.includes('입학테스트') ||
      tagsStr.includes('진단평가'));

  if (isDiagnosticByType || isDiagnosticByMeta) {
    return {
      bucket: 'EXAM',
      badgeLabel: typeStr === '입학테스트' ? '진단평가' : (isDiagnosticByType ? typeStr : '진단평가'),
      badgeColorClass: 'bg-blue-50 text-blue-700 border-blue-200',
      searchKeywords: '진단평가 입학테스트 정규시험',
    };
  }

  // 5. 주간테스트: '주간테스트' 유형속성 또는 'xx주차 평가' 제목 패턴 시험지
  const isWeeklyTitle =
    /[0-9xX]+\s*주차\s*평가/.test(titleStr) ||
    /[0-9xX]+\s*주차\s*평가/.test(subTitleStr);
  if (typeStr === '주간테스트' || isWeeklyTitle) {
    return {
      bucket: 'WEEKLY',
      badgeLabel: '주간테스트',
      badgeColorClass: 'bg-cyan-50 text-cyan-700 border-cyan-300',
      searchKeywords: `${typeStr} 주간테스트 주차 평가`,
    };
  }

  // 6. 문제지 과제
  if (['과제', '과제프린트'].includes(typeStr)) {
    return {
      bucket: 'HOMEWORK',
      badgeLabel: typeStr,
      badgeColorClass: 'bg-amber-50 text-amber-700 border-amber-200',
      searchKeywords: `${typeStr} 문제지 과제`,
    };
  }

  // 7. 그 외 기타 평가 (단원평가, 선택없음 등)

  return {
    bucket: 'OTHER',
    badgeLabel: typeStr,
    badgeColorClass: 'bg-slate-100 text-slate-600 border-slate-300',
    searchKeywords: typeStr,
  };
}

export default function ExamListPage() {
  const router = useRouter();

  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);

  const [exams, setExams] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(true);

  const EXAM_LIST_FILTER_STORAGE_KEY = "logica_exam_list_filter_state";
  const EXAM_LIST_SCROLL_STORAGE_KEY = "logica_exam_list_scroll_top";
  const EXAM_LIST_GRADING_MODAL_STORAGE_KEY = "logica_exam_list_grading_modal";

  const [mainTab, setMainTab] = useState<MainTabType>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = JSON.parse(sessionStorage.getItem("logica_exam_list_filter_state") || "{}");
        if (VALID_MAIN_TABS.includes(saved.mainTab)) return saved.mainTab;
      } catch (e) {}
    }
    return 'ALL';
  });
  const [filterLevel, setFilterLevel] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = JSON.parse(sessionStorage.getItem("logica_exam_list_filter_state") || "{}");
        if (saved.filterLevel) return String(saved.filterLevel);
      } catch (e) {}
    }
    return "ALL";
  });
  const [filterGrade, setFilterGrade] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = JSON.parse(sessionStorage.getItem("logica_exam_list_filter_state") || "{}");
        if (saved.filterGrade) return String(saved.filterGrade);
      } catch (e) {}
    }
    return "ALL";
  });
  const [filterCreator, setFilterCreator] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = JSON.parse(sessionStorage.getItem("logica_exam_list_filter_state") || "{}");
        if (saved.filterCreator) return String(saved.filterCreator);
      } catch (e) {}
    }
    return "ALL";
  });
  const [searchQuery, setSearchQuery] = useState(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = JSON.parse(sessionStorage.getItem("logica_exam_list_filter_state") || "{}");
        if (typeof saved.searchQuery === "string") return saved.searchQuery;
      } catch (e) {}
    }
    return "";
  });
  const PAGE_SIZE = 30;
  const [currentPage, setCurrentPage] = useState<number>(() => {
    if (typeof window !== "undefined") {
      try {
        const saved = JSON.parse(sessionStorage.getItem("logica_exam_list_filter_state") || "{}");
        if (typeof saved.currentPage === "number" && saved.currentPage >= 1) return saved.currentPage;
      } catch (e) {}
    }
    return 1;
  });
  const listScrollRef = useRef<HTMLDivElement>(null);
  const restoredScrollRef = useRef(false);

  // 탭/분류/검색/페이지 상태가 바뀔 때마다 sessionStorage에 즉시 저장하여 Viewer나 Step 2에서 돌아왔을 때 그대로 유지
  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      sessionStorage.setItem(
        EXAM_LIST_FILTER_STORAGE_KEY,
        JSON.stringify({ mainTab, filterLevel, filterGrade, filterCreator, searchQuery, currentPage })
      );
    } catch (e) {}
  }, [mainTab, filterLevel, filterGrade, filterCreator, searchQuery, currentPage]);

  // 목록 로딩 완료 후 이전 스크롤 위치 복원
  useEffect(() => {
    if (!isLoading && exams.length > 0 && !restoredScrollRef.current && listScrollRef.current) {
      restoredScrollRef.current = true;
      const savedTop = Number(sessionStorage.getItem(EXAM_LIST_SCROLL_STORAGE_KEY) || "0");
      if (savedTop > 0) {
        requestAnimationFrame(() => {
          if (listScrollRef.current) listScrollRef.current.scrollTop = savedTop;
        });
      }
    }
  }, [isLoading, exams.length]);

  const [publishModal, setPublishModal] = useState<{ isOpen: boolean; examId: string; title: string }>({ isOpen: false, examId: "", title: "" });
  const resolveInitialGradingModal = (): { isOpen: boolean; examId: string; title: string } => {
    if (typeof window !== "undefined") {
      try {
        const sp = new URLSearchParams(window.location.search);
        const qExamId = sp.get("open_grading_exam_id");
        const qTitle = sp.get("open_grading_title") || "";
        if (qExamId) {
          return { isOpen: true, examId: String(qExamId), title: String(qTitle) };
        }
      } catch (e) {}
      try {
        const saved = JSON.parse(sessionStorage.getItem(EXAM_LIST_GRADING_MODAL_STORAGE_KEY) || "null");
        if (saved && saved.isOpen && saved.examId) {
          return { isOpen: true, examId: String(saved.examId), title: String(saved.title || "") };
        }
      } catch (e) {}
    }
    return { isOpen: false, examId: "", title: "" };
  };

  const [gradingModal, setGradingModal] = useState<{ isOpen: boolean; examId: string; title: string }>(resolveInitialGradingModal);

  // 채점 페이지에서 뒤로가기로 복귀 시(URL 쿼리, sessionStorage, popstate, pageshow, focus 모두 대응) 출제 및 채점 현황 모달 복원
  // (주의: 여기서 sessionStorage를 자동 삭제하면 Strict Mode 이중 마운트나 라우터 캐시 복원 시 모달이 닫히므로, 닫기(onClose) 시에만 삭제)
  useEffect(() => {
    const syncGradingModalFromStorageOrUrl = () => {
      const resolved = resolveInitialGradingModal();
      if (resolved.isOpen && resolved.examId) {
        setGradingModal((prev) => {
          if (prev.isOpen && prev.examId === resolved.examId && prev.title) return prev;
          return resolved;
        });
      }
    };

    syncGradingModalFromStorageOrUrl();
    window.addEventListener("pageshow", syncGradingModalFromStorageOrUrl);
    window.addEventListener("popstate", syncGradingModalFromStorageOrUrl);
    window.addEventListener("focus", syncGradingModalFromStorageOrUrl);
    return () => {
      window.removeEventListener("pageshow", syncGradingModalFromStorageOrUrl);
      window.removeEventListener("popstate", syncGradingModalFromStorageOrUrl);
      window.removeEventListener("focus", syncGradingModalFromStorageOrUrl);
    };
  }, [isAuthorized]);

  // 만약 모달에 examId만 있고 title이 비어있다면 exams 로드 후 제목 자동 채움
  useEffect(() => {
    if (gradingModal.isOpen && gradingModal.examId && !gradingModal.title && exams.length > 0) {
      const matched = exams.find((e: any) => String(e.exam_id) === String(gradingModal.examId));
      if (matched?.title) {
        setGradingModal((prev) => ({ ...prev, title: matched.title }));
      }
    }
  }, [gradingModal.isOpen, gradingModal.examId, gradingModal.title, exams]);

  // 🌟 [정답지 조회 모달 상태]
  const [answerModal, setAnswerModal] = useState<{ isOpen: boolean; examId: string; title: string }>({ isOpen: false, examId: "", title: "" });
  const [answerData, setAnswerData] = useState<{
    num: number;
    subItems: {
      subIndex: number;
      answer: string;
      answerImg1: string;
      answerImg2: string;
    }[];
  }[]>([]);
  const [isLoadingAnswers, setIsLoadingAnswers] = useState(false);

  const [isSuperAdmin, setIsSuperAdmin] = useState(false);
  const [canDeleteExam, setCanDeleteExam] = useState(false);
  const [showArchivedExams, setShowArchivedExams] = useState(false);
  const [editConfirmModal, setEditConfirmModal] = useState<{
    isOpen: boolean;
    examId: string;
    title: string;
    directAssignCount: number;
    lineageTotalCount: number;
    migratePending: boolean;
    forceInPlace: boolean;
  }>({
    isOpen: false,
    examId: "",
    title: "",
    directAssignCount: 0,
    lineageTotalCount: 0,
    migratePending: true,
    forceInPlace: false,
  });

  const mathJaxRef = useRef(false);

  // MathJax 초기화
  useEffect(() => {
    if (!document.getElementById("MathJax-script") && !mathJaxRef.current) {
      mathJaxRef.current = true;
      (window as any).MathJax = {
        tex: { inlineMath: [["$", "$"], ["\\(", "\\)"]], displayMath: [["$$", "$$"], ["\\[", "\\]"]], processEscapes: true },
        chtml: { displayAlign: 'center', displayIndent: '0em' },
        svg: { fontCache: 'global' }
      };
      const script = document.createElement("script");
      script.id = "MathJax-script";
      script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js";
      script.async = true;
      document.head.appendChild(script);
    }
  }, []);

  // 정답지 모달 렌더링 후 수식 변환 트리거 (모달 영역으로 범위 한정)
  useEffect(() => {
    if (answerModal.isOpen && answerData.length > 0) {
      const timer = setTimeout(() => {
        const mj = typeof window !== "undefined" ? (window as any).MathJax : null;
        if (mj?.typesetPromise) {
          const area = document.getElementById("print-answer-area");
          mj.typesetPromise(area ? [area] : undefined).catch(() => {});
        }
      }, 150);
      return () => clearTimeout(timer);
    }
  }, [answerModal.isOpen, answerData]);

  useEffect(() => {
    const checkAccess = async () => {
      if (!(await ensureInstructorSession())) {
        alert("로그인 정보가 없습니다. 다시 로그인해 주세요.");
        router.replace("/");
        return;
      }

      const role = localStorage.getItem("logica_instructor_role") || "";
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const tId = localStorage.getItem("logica_tenant_id") || "";
      
      const isGodMode = role === 'SUPER_ADMIN' || role === 'ADMIN' || 
                        pos.includes('최고관리자') || pos.includes('대장') || pos.includes('원장');
      
      setIsSuperAdmin(isGodMode);

      if (isGodMode) {
        setIsAuthorized(true);
        setCanDeleteExam(true);
        return;
      }

      if (!tId || !role) {
         alert("권한 정보가 없습니다.");
         router.replace("/home");
         return;
      }

      const { data } = await supabase
        .from('tenant_role_permissions')
        .select('allowed_menus')
        .eq('tenant_id', tId)
        .eq('role_name', role)
        .maybeSingle();

      if (!data || (!data.allowed_menus.includes("ALL") && !data.allowed_menus.includes("/exam-list"))) {
        alert("⛔ 문제지 보관함에 접근할 권한이 없습니다.");
        router.replace("/home");
      } else {
        setIsAuthorized(true);
        if (data.allowed_menus.includes('action_delete_exam')) {
          setCanDeleteExam(true);
        }
      }
    };

    checkAccess();
  }, [router]);

  useEffect(() => {
    if (isAuthorized) {
      loadExams();
    }
  }, [isAuthorized]);

  const formatDateTime = (dateString: string) => {
    if (!dateString) return '-';
    const d = new Date(dateString);
    return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const loadExams = async (isSilent = false) => {
    if (!isSilent) setIsLoading(true);
    
    const tenantId = localStorage.getItem("logica_tenant_id");
    const result = await getExamsAction(tenantId || undefined);
    
    if (result.success) {
      let fetchedExams = result.data || [];
      if (tenantId && tenantId !== 'hq') {
         fetchedExams = fetchedExams.filter((e: any) => !e.tenant_id || e.tenant_id === tenantId || e._sharedFromOtherTenant);
      }
      setExams(fetchedExams);
    } else {
      alert(result.message);
    }
    
    if (!isSilent) setIsLoading(false);
  };

  const openAnswerModal = async (examId: string, title: string) => {
    setAnswerModal({ isOpen: true, examId, title });
    setIsLoadingAnswers(true);
    setAnswerData([]);
    try {
      const [{ data: masterRow }, { data: examItems, error }] = await Promise.all([
        supabase
          .from('exam_master')
          .select('exam_type, layout_settings')
          .eq('exam_id', examId)
          .maybeSingle(),
        supabase
          .from('exam_item')
          .select('question_id, sort_order, question_db(question_id, parent_question_id, question, answer, answer_image_url, answer_image_2_url, question_number, sub_num, pdf_source, source_book_name, book_name, final_printed_page, detected_page_num)')
          .eq('exam_id', examId)
          .order('sort_order', { ascending: true }),
      ]);

      if (error) throw error;

      const { uniqueItems, hadDuplicates } = dedupeExamItems(examItems || []);
      if (hadDuplicates) {
        void sanitizeExamItemsAction(examId).then(() => {
          loadExams(true);
        });
      }

      const missingFallbackIds = uniqueItems
        .filter((item: any) => {
          const qdb = Array.isArray(item.question_db) ? item.question_db[0] : item.question_db;
          return !qdb;
        })
        .map((item: any) => item.question_id);

      const fallbackMap =
        missingFallbackIds.length > 0
          ? await fetchQuestionsWithFallback(supabase, missingFallbackIds)
          : new Map<string, any>();

      const orderedQuestions = uniqueItems.map((item: any, idx: number) => {
        const qdb: any = Array.isArray(item.question_db) ? item.question_db[0] : item.question_db;
        if (qdb) {
          return {
            ...qdb,
            question_id: qdb.question_id || item.question_id,
            sort_order: item.sort_order,
          };
        }
        const resolved = resolveQuestionOrPlaceholder(fallbackMap, item.question_id, idx + 1);
        return {
          ...resolved,
          sort_order: item.sort_order,
        };
      });

      let userMergedTextQuestions: any[][] = [];
      const rawSettings = masterRow?.layout_settings;
      if (rawSettings) {
        const parsed = typeof rawSettings === 'string'
          ? (() => { try { return JSON.parse(rawSettings); } catch (e) { return null; } })()
          : rawSettings;
        if (Array.isArray(parsed?.userMergedTextQuestions)) {
          userMergedTextQuestions = parsed.userMergedTextQuestions;
        }
      }

      const customGroupMap = new Map<string, string>();
      userMergedTextQuestions.forEach((arr: any[], idx: number) => {
        const gId = `custom_group_${idx}`;
        (arr || []).forEach((qid: any) => customGroupMap.set(String(qid).replace(/_added_\d+$/, ''), gId));
      });

      let groupedList: { items: any[] }[] = [];
      const lType = masterRow?.exam_type || '';
      const parsedMasterSettings = rawSettings
        ? (typeof rawSettings === 'string'
            ? (() => { try { return JSON.parse(rawSettings); } catch { return null; } })()
            : rawSettings)
        : null;
      const isDiag =
        lType === '입학테스트' ||
        lType === '진단평가' ||
        ((lType === '분기평가' || lType === '분기테스트') &&
          (parsedMasterSettings?.isQuarterlyLock || orderedQuestions.length >= 30));
      if (isDiag && userMergedTextQuestions.length === 0 && orderedQuestions.length > 0) {
        const mergedBuilt = buildMergedQuestionGroups(orderedQuestions, true, true);
        groupedList = mergedBuilt.map((mg: any) => ({ items: mg.items || [] }));
      } else {
        const groupMap = new Map<string, { items: any[] }>();
        orderedQuestions.forEach((q: any) => {
          const realQId = String(q.question_id).replace(/_added_\d+$/, '');
          let gId = customGroupMap.get(realQId);
          if (!gId) gId = `single_${q.question_id}_${Math.random()}`;
          if (!groupMap.has(gId)) groupMap.set(gId, { items: [] });
          groupMap.get(gId)!.items.push(q);
        });
        groupedList = Array.from(groupMap.values());
        groupedList.forEach((g) => {
          if (g.items.length > 1) g.items.sort(compareSubQuestions);
        });
      }

      const formatted = groupedList.map((g, idx) => {
        const subItems = (g.items || []).map((q: any, sIdx: number) => {
          const rawAns = q?.answer !== null && q?.answer !== undefined && String(q.answer).trim() !== '' && String(q.answer).trim().toLowerCase() !== 'null'
            ? String(q.answer).trim()
            : '';
          const img1 = q?.answer_image_url && String(q.answer_image_url) !== 'null' && String(q.answer_image_url).trim() !== ''
            ? getCleanUrl(String(q.answer_image_url).trim())
            : '';
          const img2 = q?.answer_image_2_url && String(q.answer_image_2_url) !== 'null' && String(q.answer_image_2_url).trim() !== ''
            ? getCleanUrl(String(q.answer_image_2_url).trim())
            : '';
          return {
            subIndex: sIdx + 1,
            answer: rawAns,
            answerImg1: img1,
            answerImg2: img2,
          };
        });
        return {
          num: idx + 1,
          subItems,
        };
      });

      setAnswerData(formatted);
    } catch (err: any) {
      alert('정답 데이터를 불러오는 데 실패했습니다.');
    } finally {
      setIsLoadingAnswers(false);
    }
  };

  // 🌟 [핵심 개선] 긴 수식·다문항 정답이 스크롤바 없이 자연스럽게 줄바꿈되도록 세그먼트 단위로 분리 렌더링
  const escapeAnswerHtml = (str: string) =>
    String(str || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  const splitAnswerLineIntoChunks = (line: string): { text: string; sepAfter: string }[] => {
    const chunks: { text: string; sepAfter: string }[] = [];
    let buf = "";
    let braceDepth = 0;
    let parenDepth = 0;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      const prev = i > 0 ? line[i - 1] : "";

      if (ch === "{" && prev !== "\\") braceDepth++;
      else if (ch === "}" && prev !== "\\") braceDepth = Math.max(0, braceDepth - 1);
      else if (ch === "(" && prev !== "\\") parenDepth++;
      else if (ch === ")" && prev !== "\\") parenDepth = Math.max(0, parenDepth - 1);

      if (braceDepth === 0 && parenDepth === 0) {
        // 1) 천단위 구분자(예: 1,070,000)가 아닌 일반 쉼표(,)에서 줄바꿈 허용
        if (ch === ",") {
          const isThousands = /\d$/.test(buf) && /^\d{3}(?!\d)/.test(line.slice(i + 1));
          if (!isThousands) {
            buf += ",";
            chunks.push({ text: buf.trim(), sepAfter: " " });
            buf = "";
            while (i + 1 < line.length && line[i + 1] === " ") i++;
            continue;
          }
        }

        // 2) 세미콜론(;)에서 줄바꿈 허용
        if (ch === ";") {
          buf += ";";
          chunks.push({ text: buf.trim(), sepAfter: " " });
          buf = "";
          while (i + 1 < line.length && line[i + 1] === " ") i++;
          continue;
        }

        // 3) '식 :', '답 :', '가로 :', '세로 :' 등 한글 항목명 콜론 뒤에서 줄바꿈 허용
        if (ch === ":" && /(?:식|답|[가-힣]{2,})\s*$/.test(buf)) {
          buf += ":";
          chunks.push({ text: buf.trim(), sepAfter: " " });
          buf = "";
          while (i + 1 < line.length && line[i + 1] === " ") i++;
          continue;
        }

        // 4) 긴 수식의 최상위 등호(=) 앞에서 줄바꿈 허용
        if (
          ch === "=" &&
          buf.trim().length >= 8 &&
          prev !== "<" &&
          prev !== ">" &&
          prev !== "!" &&
          prev !== "=" &&
          line[i + 1] !== "="
        ) {
          chunks.push({ text: buf.trim(), sepAfter: " " });
          buf = "=";
          continue;
        }
      }

      buf += ch;
    }

    if (buf.trim()) {
      chunks.push({ text: buf.trim(), sepAfter: "" });
    }
    return chunks;
  };

  const formatAnswerChunkHtml = (chunk: string): string => {
    if (!chunk) return "";
    const hasLatex = /[\\^_{}]/.test(chunk);
    if (!hasLatex) {
      return `<span class="ans-plain">${escapeAnswerHtml(chunk)}</span>`;
    }

    let t = chunk;
    t = t.replace(/</g, " \\lt ").replace(/>/g, " \\gt ");
    t = t.replace(/\\text\{([가-힣ㄱ-ㅎㅏ-ㅣ①-⑳㉠-㉻\s]+)\}/g, "$1");
    t = t.replace(/([가-힣ㄱ-ㅎㅏ-ㅣ]+(?:[ \t]+[가-힣ㄱ-ㅎㅏ-ㅣ]+)*)/g, "\\text{$1}");
    t = t.replace(/([①-⑳㉠-㉻])/g, "\\text{$1}");
    return `<span class="ans-math">$${t}$</span>`;
  };

  const renderSegmentedAnswerHtml = (rawText: string): string => {
    if (!rawText) return "";
    const normalized = String(rawText)
      .replace(/<br\s*\/?>/gi, "\n")
      .replace(/\r\n/g, "\n")
      .replace(/\$\$/g, "")
      .replace(/\$/g, "");

    const lines = normalized
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    return lines
      .map((line) => {
        const chunks = splitAnswerLineIntoChunks(line);
        return chunks.map((c) => formatAnswerChunkHtml(c.text) + c.sepAfter).join("");
      })
      .join("<br>");
  };

  const handlePrintAnswers = () => {
    const printWin = window.open('', '_blank');
    if (!printWin) {
      alert('팝업 차단이 설정되어 있습니다. 팝업을 허용해주세요.');
      return;
    }

    const safeTitle = escapeAnswerHtml(answerModal.title || '시험지');
    // 문항 수에 따른 기본 열 개수: 20문항 이하는 4열, 21문항 이상은 5열을 기본으로 세팅해 1페이지 수납률 최적화
    const defaultCols = answerData.length <= 20 ? 4 : 5;

    const content = answerData.map(item => {
      const isMulti = item.subItems.length > 1;
      const plainLengthTotal = item.subItems.reduce(
        (acc, sub) => acc + String(sub.answer || '').replace(/\\[a-zA-Z]+/g, ' ').length,
        0
      );
      const lineBreakCount = item.subItems.reduce(
        (acc, sub) => acc + (String(sub.answer || '').match(/<br|\n/gi)?.length || 0),
        0
      );
      const isDense = isMulti || plainLengthTotal >= 26 || lineBreakCount >= 1;

      const subsHtml = item.subItems.map(sub => {
        const prefixHtml = isMulti ? `<span class="sub-idx">(${sub.subIndex})</span>` : '';
        const ansHtml = sub.answer
          ? renderSegmentedAnswerHtml(sub.answer)
          : (sub.answerImg1 || sub.answerImg2 ? '' : '<span class="ans-empty">정답 없음</span>');
        const img1Html = sub.answerImg1
          ? `<div class="ans-img-wrap"><a class="no-print ans-img-link" href="${escapeAnswerHtml(sub.answerImg1)}" target="_blank" rel="noopener noreferrer">🖼️ 해답 이미지 보기 ↗</a><img class="ans-img" src="${escapeAnswerHtml(sub.answerImg1)}" alt="해답 이미지" /></div>`
          : '';
        const img2Html = sub.answerImg2
          ? `<div class="ans-img-wrap"><a class="no-print ans-img-link" href="${escapeAnswerHtml(sub.answerImg2)}" target="_blank" rel="noopener noreferrer">🖼️ 해답 이미지 2 보기 ↗</a><img class="ans-img" src="${escapeAnswerHtml(sub.answerImg2)}" alt="해답 이미지 2" /></div>`
          : '';
        return `<div class="ans-sub ${isMulti ? 'is-multi' : 'is-single'}">${prefixHtml}<span class="ans-sub-content">${ansHtml}</span>${img1Html}${img2Html}</div>`;
      }).join('');

      return `
      <div class="ans-card ${isDense ? 'is-dense' : ''}">
        <div class="ans-num">${item.num}번</div>
        <div class="ans-card-body">
          ${subsHtml}
        </div>
      </div>
    `;
    }).join('');

    printWin.document.write(`
      <!DOCTYPE html>
      <html lang="ko">
        <head>
          <meta charset="utf-8" />
          <title>${safeTitle} - 정답지</title>
          <link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard/dist/web/static/pretendard.css" />
          <style>
            :root {
              --cols: ${defaultCols};
              --ans-font: 11.5px;
              --num-font: 10px;
              --title-font: 15px;
              --card-pad-y: 6px;
              --card-pad-x: 7px;
              --grid-gap: 6px;
              --img-max-h: 82px;
            }
            * {
              box-sizing: border-box;
              scrollbar-width: none !important;
              -ms-overflow-style: none !important;
            }
            *::-webkit-scrollbar {
              display: none !important;
              width: 0 !important;
              height: 0 !important;
            }
            @page {
              size: A4 portrait;
              margin: 8mm 9mm;
            }
            body {
              margin: 0;
              padding: 72px 16px 32px;
              font-family: 'Pretendard', 'Nanum Gothic', 'Apple SD Gothic Neo', sans-serif;
              background-color: #e2e8f0;
              color: #1e293b;
              -webkit-print-color-adjust: exact;
              print-color-adjust: exact;
            }
            /* 상단 인쇄·레이아웃 실시간 컨트롤 바 */
            .toolbar {
              position: fixed;
              top: 0;
              left: 0;
              right: 0;
              z-index: 999;
              background: rgba(15, 23, 42, 0.96);
              backdrop-filter: blur(8px);
              color: #f8fafc;
              padding: 10px 18px;
              display: flex;
              flex-wrap: wrap;
              align-items: center;
              justify-content: space-between;
              gap: 10px;
              box-shadow: 0 4px 14px rgba(0, 0, 0, 0.18);
            }
            .tb-group {
              display: flex;
              align-items: center;
              gap: 6px;
              flex-wrap: wrap;
            }
            .tb-label {
              font-size: 11px;
              font-weight: 700;
              color: #94a3b8;
              margin-right: 2px;
            }
            .tb-sep {
              width: 1px;
              height: 18px;
              background: #334155;
              margin: 0 6px;
            }
            .tb-btn {
              padding: 5px 9px;
              font-size: 11.5px;
              font-weight: 700;
              border-radius: 6px;
              border: 1px solid #334155;
              background: #1e293b;
              color: #e2e8f0;
              cursor: pointer;
              font-family: inherit;
              transition: all 0.12s;
            }
            .tb-btn:hover {
              background: #334155;
            }
            .tb-btn.active {
              background: #3b82f6;
              border-color: #60a5fa;
              color: #ffffff;
            }
            .tb-val {
              min-width: 44px;
              text-align: center;
              font-size: 12px;
              font-weight: 800;
              color: #fbbf24;
            }
            .tb-status {
              font-size: 11px;
              font-weight: 700;
              color: #cbd5e1;
              background: #1e293b;
              border: 1px solid #334155;
              padding: 4px 10px;
              border-radius: 999px;
            }
            .print-btn {
              padding: 7px 16px;
              font-size: 13px;
              font-weight: 800;
              cursor: pointer;
              background: #2563eb;
              color: white;
              border: none;
              border-radius: 8px;
              font-family: inherit;
              box-shadow: 0 2px 8px rgba(37, 99, 235, 0.4);
            }
            .print-btn:hover {
              background: #1d4ed8;
            }

            /* 실제 A4 폭(210mm)과 1:1 동일한 화면 미리보기 시트 */
            #print-sheet-wrap {
              width: 210mm;
              min-height: 297mm;
              margin: 0 auto;
              padding: 8mm 9mm;
              background: #ffffff;
              border-radius: 6px;
              box-shadow: 0 8px 28px rgba(15, 23, 42, 0.14);
            }
            #print-sheet {
              width: 100%;
            }
            .sheet-title {
              text-align: center;
              color: #002864;
              margin: 0 0 8px 0;
              font-size: var(--title-font);
              font-weight: 800;
              border-bottom: 1.5px solid #cbd5e1;
              padding-bottom: 6px;
              letter-spacing: -0.02em;
            }
            .grid {
              display: grid;
              grid-template-columns: repeat(var(--cols), minmax(0, 1fr));
              gap: var(--grid-gap);
              align-items: stretch;
            }
            .ans-card {
              border: 1px solid #cbd5e1;
              padding: var(--card-pad-y) var(--card-pad-x);
              border-radius: 6px;
              text-align: center;
              break-inside: avoid;
              page-break-inside: avoid;
              background-color: #ffffff;
              overflow: visible !important;
              display: flex;
              flex-direction: column;
              align-items: center;
              justify-content: flex-start;
              min-width: 0;
            }
            .ans-num {
              font-size: var(--num-font);
              font-weight: 800;
              color: #002864;
              background: #eff6ff;
              border: 1px solid #dbeafe;
              padding: 1px 7px;
              border-radius: 999px;
              display: inline-block;
              margin-bottom: 4px;
              line-height: 1.35;
              flex-shrink: 0;
            }
            .ans-card-body {
              font-size: var(--ans-font);
              font-weight: 700;
              color: #1e293b;
              line-height: 1.38;
              width: 100%;
              min-width: 0;
              overflow: visible !important;
              word-break: keep-all;
              overflow-wrap: anywhere;
              white-space: normal;
            }
            .ans-card.is-dense .ans-card-body {
              font-size: calc(var(--ans-font) * 0.9);
              line-height: 1.32;
            }
            .ans-sub {
              width: 100%;
              min-width: 0;
              overflow: visible !important;
            }
            .ans-sub.is-multi {
              text-align: left;
              margin-bottom: 4px;
              padding-bottom: 3px;
              border-bottom: 1px dashed #e2e8f0;
            }
            .ans-sub.is-multi:last-child {
              margin-bottom: 0;
              padding-bottom: 0;
              border-bottom: none;
            }
            .ans-sub.is-single {
              text-align: center;
            }
            .sub-idx {
              color: #475569;
              font-weight: 800;
              font-size: 0.92em;
              margin-right: 4px;
            }
            .ans-sub-content {
              overflow-wrap: anywhere;
              word-break: keep-all;
              white-space: normal;
            }
            .ans-plain {
              overflow-wrap: anywhere;
              word-break: keep-all;
            }
            .ans-math {
              display: inline;
              max-width: 100%;
            }
            .ans-empty {
              color: #94a3b8;
              font-size: 0.9em;
              font-weight: 600;
            }
            .ans-img-wrap {
              margin-top: 3px;
              width: 100%;
              text-align: center;
              overflow: visible !important;
            }
            .ans-img-link {
              display: inline-block;
              font-size: 10px;
              color: #059669;
              font-weight: 700;
              text-decoration: underline;
              margin-bottom: 2px;
            }
            .ans-img {
              display: block;
              margin: 2px auto 0;
              max-width: 100%;
              max-height: var(--img-max-h);
              height: auto;
              object-fit: contain;
              border-radius: 4px;
              border: 1px solid #e2e8f0;
              background: #fff;
            }

            /* MathJax 줄바꿈 및 스크롤바 원천 차단 + Pretendard 상속 */
            mjx-container {
              display: inline-block !important;
              max-width: 100% !important;
              overflow: visible !important;
              white-space: normal !important;
              vertical-align: middle;
              margin: 1px 0 !important;
              font-weight: inherit;
            }
            mjx-container[jax="CHTML"] mjx-math {
              font-weight: inherit;
              white-space: normal !important;
            }
            mjx-container[jax="CHTML"] mjx-utext {
              font-family: 'Pretendard', 'Nanum Gothic', sans-serif !important;
              font-weight: inherit;
              line-height: 0 !important;
              padding-top: 0.38em !important;
              padding-bottom: 0.35em !important;
            }
            mjx-container[jax="CHTML"] mjx-mfrac > mjx-frac { padding-left: 0.12em !important; padding-right: 0.12em !important; }
            mjx-container[jax="CHTML"] mjx-mfrac mjx-utext { padding-top: 0.24em !important; padding-bottom: 0.06em !important; }
            mjx-container[jax="CHTML"] mjx-mfrac > mjx-frac > mjx-num { margin-bottom: 0 !important; }
            mjx-container[jax="CHTML"] mjx-mfrac > mjx-frac > mjx-dbox mjx-den { margin-top: 0 !important; }
            mjx-container[jax="CHTML"] mjx-mfrac > mjx-frac[type="d"] { vertical-align: 0.125em !important; }
            mjx-container[jax="CHTML"] mjx-mfrac mjx-line[type="d"] { margin: 0.095em -0.1em !important; }
            mjx-container[jax="CHTML"] mjx-mfrac mjx-nstrut[type="d"] { height: 0.065em !important; vertical-align: -0.065em !important; }
            mjx-container[jax="CHTML"] mjx-mfrac mjx-dstrut[type="d"] { height: 0.651em !important; }
            mjx-container[jax="CHTML"] mjx-mfrac mjx-nstrut:not([type="d"]) { height: 0.04em !important; vertical-align: -0.04em !important; }
            mjx-container[jax="CHTML"] mjx-mfrac mjx-dstrut:not([type="d"]) { height: 0.56em !important; }
            mjx-container[jax="CHTML"] mjx-menclose > mjx-box { border: 1.8px solid #475569 !important; border-radius: 5px !important; background: #ffffff !important; }
            mjx-container[jax="CHTML"] mjx-mfrac mjx-menclose mjx-utext { padding-top: 0.56em !important; padding-bottom: 0.10em !important; }
            mjx-container[jax="CHTML"] mjx-mfrac mjx-menclose > mjx-box { padding: 0.16em 0.24em !important; }
            mjx-container[jax="CHTML"] mjx-menclose.logica-mjx-bigblank { padding: 0.08em 0 !important; }
            mjx-container[jax="CHTML"] mjx-menclose.logica-mjx-bigblank > mjx-box { border: 2px solid #64748b !important; border-radius: 0.37em !important; background: #ffffff !important; padding: 0 !important; }
            mjx-container[jax="CHTML"] .logica-mjx-script { display: inline-block !important; transform: scale(0.70); transform-origin: 0 100%; }
            mjx-container[jax="CHTML"] .logica-mjx-script-sm { display: inline-block !important; transform: scale(0.54); transform-origin: 0 100%; }
            mjx-container[jax="CHTML"] mjx-msup > mjx-script, mjx-container[jax="CHTML"] mjx-msubsup > mjx-script { padding-right: 0.18em !important; }
            mjx-container[jax="CHTML"] mjx-c::before { font-weight: normal; }
            mjx-container[jax="CHTML"] mjx-line { height: 0.072em !important; border-top-width: 0.072em !important; border-bottom-width: 0 !important; }
            mjx-container[jax="CHTML"] :is(mjx-mo > mjx-c, mjx-c.TEX-A, mjx-c.TEX-I)::before { -webkit-text-stroke: 0.02em currentColor; }

            @media print {
              .no-print {
                display: none !important;
              }
              html, body {
                background: #ffffff !important;
                padding: 0 !important;
                margin: 0 !important;
              }
              #print-sheet-wrap {
                width: 100% !important;
                min-height: 0 !important;
                margin: 0 !important;
                padding: 0 !important;
                box-shadow: none !important;
                border-radius: 0 !important;
              }
            }
          </style>
          <script>${MATHJAX_FONT_INIT_SCRIPT}</script>
          <script>
            MathJax = {
              tex: { inlineMath: [['$', '$'], ['\\\\(', '\\\\)']] },
              chtml: { mtextInheritFont: true, merrorInheritFont: true },
              svg: { fontCache: 'global' }
            };
          </script>
          <script src="https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"></script>
        </head>
        <body>
          <div class="toolbar no-print">
            <div class="tb-group">
              <span class="tb-label">글자 크기</span>
              <button type="button" class="tb-btn" onclick="changeFont(-0.5)">－</button>
              <span id="font-val" class="tb-val">11.5px</span>
              <button type="button" class="tb-btn" onclick="changeFont(0.5)">＋</button>

              <div class="tb-sep"></div>

              <span class="tb-label">칸 배열</span>
              <button type="button" class="tb-btn col-btn" data-col="3" onclick="setCols(3)">3열</button>
              <button type="button" class="tb-btn col-btn" data-col="4" onclick="setCols(4)">4열</button>
              <button type="button" class="tb-btn col-btn" data-col="5" onclick="setCols(5)">5열</button>
              <button type="button" class="tb-btn col-btn" data-col="6" onclick="setCols(6)">6열</button>

              <div class="tb-sep"></div>

              <span class="tb-label">여백</span>
              <button type="button" class="tb-btn pad-btn" data-pad="tight" onclick="setDensity('tight')">좁게</button>
              <button type="button" class="tb-btn pad-btn active" data-pad="normal" onclick="setDensity('normal')">보통</button>
              <button type="button" class="tb-btn pad-btn" data-pad="wide" onclick="setDensity('wide')">넓게</button>

              <div class="tb-sep"></div>

              <span class="tb-label">페이지</span>
              <button type="button" id="mode-auto" class="tb-btn active" onclick="setPageMode('auto')">자동 나눔</button>
              <button type="button" id="mode-fit" class="tb-btn" onclick="setPageMode('fit')">1페이지 맞춤</button>
            </div>

            <div class="tb-group">
              <span id="page-est" class="tb-status">계산 중...</span>
              <button type="button" class="print-btn" onclick="triggerPrint()">🖨️ 인쇄하기</button>
            </div>
          </div>

          <div id="print-sheet-wrap">
            <div id="print-sheet">
              <h2 class="sheet-title">📑 [정답지] ${safeTitle}</h2>
              <div class="grid">
                ${content}
              </div>
            </div>
          </div>

          <script>
            (function () {
              var state = {
                font: 11.5,
                cols: ${defaultCols},
                density: 'normal',
                pageMode: 'auto'
              };
              // A4 세로(297mm) - 상하여백(16mm) = 281mm (96dpi 기준 약 1062px, 브라우저 헤더/오차 감안 안전 높이 990px)
              var A4_SAFE_HEIGHT_PX = 990;

              function syncActiveButtons() {
                document.getElementById('font-val').textContent = state.font.toFixed(1).replace(/\\.0$/, '') + 'px';
                var colBtns = document.querySelectorAll('.col-btn');
                for (var i = 0; i < colBtns.length; i++) {
                  colBtns[i].classList.toggle('active', Number(colBtns[i].getAttribute('data-col')) === state.cols);
                }
                var padBtns = document.querySelectorAll('.pad-btn');
                for (var j = 0; j < padBtns.length; j++) {
                  padBtns[j].classList.toggle('active', padBtns[j].getAttribute('data-pad') === state.density);
                }
                document.getElementById('mode-auto').classList.toggle('active', state.pageMode === 'auto');
                document.getElementById('mode-fit').classList.toggle('active', state.pageMode === 'fit');
              }

              // 개별 카드 내 단일 수식이 칸 너비를 초과할 경우 스크롤바 대신 비율 축소하여 100% 표시 보장
              function fitWideFormulas() {
                var sheet = document.getElementById('print-sheet');
                if (!sheet) return;
                sheet.style.zoom = '1';

                var bodies = document.querySelectorAll('.ans-card-body');
                for (var i = 0; i < bodies.length; i++) {
                  var body = bodies[i];
                  var mjxs = body.querySelectorAll('mjx-container');
                  for (var k = 0; k < mjxs.length; k++) {
                    mjxs[k].style.fontSize = '';
                  }
                  var availW = body.clientWidth - 2;
                  if (availW <= 20) continue;
                  for (var m = 0; m < mjxs.length; m++) {
                    var el = mjxs[m];
                    var w = el.scrollWidth || el.getBoundingClientRect().width;
                    if (w > availW + 1) {
                      var ratio = Math.max(0.52, (availW / w) * 0.96);
                      el.style.fontSize = (ratio * 100).toFixed(1) + '%';
                    }
                  }
                }
              }

              function updatePageLayout() {
                fitWideFormulas();
                var sheet = document.getElementById('print-sheet');
                var estEl = document.getElementById('page-est');
                if (!sheet || !estEl) return;

                var rawH = sheet.scrollHeight;
                if (state.pageMode === 'fit' && rawH > A4_SAFE_HEIGHT_PX) {
                  var zoomRatio = Math.max(0.45, A4_SAFE_HEIGHT_PX / rawH);
                  sheet.style.zoom = zoomRatio.toFixed(3);
                  estEl.textContent = '1페이지 맞춤 (' + Math.round(zoomRatio * 100) + '% 축소)';
                } else {
                  sheet.style.zoom = '1';
                  var pages = Math.max(1, Math.ceil(rawH / A4_SAFE_HEIGHT_PX));
                  estEl.textContent = '예상 ' + pages + '페이지';
                }
              }

              window.changeFont = function (delta) {
                state.font = Math.min(16, Math.max(8, Math.round((state.font + delta) * 2) / 2));
                document.documentElement.style.setProperty('--ans-font', state.font + 'px');
                syncActiveButtons();
                updatePageLayout();
              };

              window.setCols = function (cols) {
                state.cols = cols;
                document.documentElement.style.setProperty('--cols', String(cols));
                syncActiveButtons();
                updatePageLayout();
              };

              window.setDensity = function (mode) {
                state.density = mode;
                if (mode === 'tight') {
                  document.documentElement.style.setProperty('--card-pad-y', '4px');
                  document.documentElement.style.setProperty('--card-pad-x', '5px');
                  document.documentElement.style.setProperty('--grid-gap', '4px');
                  document.documentElement.style.setProperty('--img-max-h', '64px');
                } else if (mode === 'wide') {
                  document.documentElement.style.setProperty('--card-pad-y', '9px');
                  document.documentElement.style.setProperty('--card-pad-x', '9px');
                  document.documentElement.style.setProperty('--grid-gap', '9px');
                  document.documentElement.style.setProperty('--img-max-h', '115px');
                } else {
                  document.documentElement.style.setProperty('--card-pad-y', '6px');
                  document.documentElement.style.setProperty('--card-pad-x', '7px');
                  document.documentElement.style.setProperty('--grid-gap', '6px');
                  document.documentElement.style.setProperty('--img-max-h', '82px');
                }
                syncActiveButtons();
                updatePageLayout();
              };

              window.setPageMode = function (mode) {
                state.pageMode = mode;
                syncActiveButtons();
                updatePageLayout();
              };

              window.triggerPrint = function () {
                updatePageLayout();
                setTimeout(function () {
                  window.print();
                }, 60);
              };

              window.addEventListener('beforeprint', function () {
                updatePageLayout();
              });

              syncActiveButtons();

              function onReady() {
                updatePageLayout();
                var imgs = document.querySelectorAll('img');
                for (var i = 0; i < imgs.length; i++) {
                  if (!imgs[i].complete) {
                    imgs[i].addEventListener('load', updatePageLayout);
                  }
                }
              }

              if (window.MathJax && window.MathJax.startup && window.MathJax.startup.promise) {
                window.MathJax.startup.promise.then(function () {
                  setTimeout(onReady, 80);
                });
              } else {
                window.addEventListener('load', function () {
                  if (window.MathJax && window.MathJax.startup && window.MathJax.startup.promise) {
                    window.MathJax.startup.promise.then(function () {
                      setTimeout(onReady, 80);
                    });
                  } else {
                    setTimeout(onReady, 200);
                  }
                });
              }
            })();
          </script>
        </body>
      </html>
    `);
    printWin.document.close();
  };

  const uniqueGrades = useMemo(() => {
    const standardGrades = [
      "초등 1-1", "초등 1-2", "초등 2-1", "초등 2-2", "초등 3-1", "초등 3-2",
      "초등 4-1", "초등 4-2", "초등 5-1", "초등 5-2", "초등 6-1", "초등 6-2",
      "중등 1-1", "중등 1-2", "중등 2-1", "중등 2-2", "중등 3-1", "중등 3-2",
    ];
    const fromExams = (exams.map((e) => e.major_grade).filter(Boolean) as string[]).filter(
      (g) => !g.startsWith("고등") && !g.startsWith("고")
    );
    const merged = Array.from(new Set([...standardGrades, ...fromExams]));
    const getWeight = (g: string) => {
      if (g.startsWith("초등")) return 1;
      if (g.startsWith("중등")) return 2;
      return 9;
    };
    return merged.sort((a, b) => {
      const wA = getWeight(a);
      const wB = getWeight(b);
      if (wA !== wB) return wA - wB;
      return a.localeCompare(b, "ko", { numeric: true });
    });
  }, [exams]);

  const detectExamLevels = (exam: any): Set<string> => {
    const found = new Set<string>();
    let combined = `${exam.title || ""} ${exam.sub_title || ""}`;
    if (!combined.trim()) return found;

    const fullNames: [RegExp, string][] = [
      [/ultimate/gi, "Ultimate"],
      [/master/gi, "Master"],
      [/apex/gi, "Apex"],
      [/titan/gi, "Titan"],
      [/horizon/gi, "Horizon"],
    ];

    fullNames.forEach(([regex, levelName]) => {
      if (regex.test(combined)) {
        found.add(levelName);
        combined = combined.replace(regex, " ");
      }
    });

    // 영단어 일부가 아닌 독립/레벨 약어(예: 52U, 5-2M, [A], T반, H레벨, UM 등)에서 U, M, A, T, H 추출
    const codeRegex = /(?:^|[^a-zA-Z])([UMATH]{1,5})(?:[^a-zA-Z]|$)/gi;
    let match: RegExpExecArray | null;
    while ((match = codeRegex.exec(combined)) !== null) {
      const token = match[1].toUpperCase();
      if (token.includes("U")) found.add("Ultimate");
      if (token.includes("M")) found.add("Master");
      if (token.includes("A")) found.add("Apex");
      if (token.includes("T")) found.add("Titan");
      if (token.includes("H")) found.add("Horizon");
    }

    return found;
  };

  const matchesLevelFilter = (exam: any, selectedLevel: string): boolean => {
    if (selectedLevel === "ALL") return true;
    const levels = detectExamLevels(exam);
    if (selectedLevel === "기타") {
      return levels.size === 0;
    }
    return levels.has(selectedLevel);
  };

  const uniqueCreators = useMemo(() => {
    return Array.from(new Set(exams.map(e => {
      const instructor = Array.isArray(e.instructor) ? e.instructor[0] : e.instructor;
      return instructor?.name || '시스템 선생님';
    }))).sort();
  }, [exams]);

  const matchesGradeAndSubTitle = (exam: any, selectedGrade: string): boolean => {
    if (selectedGrade === "ALL") return true;
    if (exam.major_grade === selectedGrade || exam.target_grade === selectedGrade) return true;

    const sub = String(exam.sub_title || "").trim();
    if (!sub) return false;
    if (sub.includes(selectedGrade)) return true;

    const m = selectedGrade.match(/(초등|중등|고등)?\s*(\d+)\s*-\s*(\d+)/);
    if (!m) return sub.includes(selectedGrade);

    const school = m[1] || "";
    const g = m[2];
    const s = m[3];
    const dashToken = `${g}-${s}`;     // 예: "5-2"
    const compactToken = `${g}${s}`;   // 예: "52"

    // 학교급이 명시된 부제목에서 다른 학교급(초/중/고)과 혼동되는 경우 방지
    if (school === "초등" && (sub.includes("중") || sub.includes("고")) && !sub.includes("초")) {
      return false;
    }
    if (school === "중등" && (sub.includes("초") || sub.includes("고")) && !sub.includes("중")) {
      return false;
    }
    if (school === "고등" && (sub.includes("초") || sub.includes("중")) && !sub.includes("고")) {
      return false;
    }

    if (
      sub.includes(dashToken) ||
      sub.includes(compactToken) ||
      sub.includes(`${g}학년 ${s}학기`) ||
      sub.includes(`${g}학년${s}학기`)
    ) {
      return true;
    }

    if (school === "중등") {
      const midNum = Number(g) + 6;
      if (sub.includes(`${midNum}-${s}`) || sub.includes(`${midNum}${s}`)) {
        return true;
      }
    }

    return false;
  };

  const archivedExamCount = useMemo(
    () =>
      exams.filter((e) =>
        e._lineage ? Boolean(e._lineage.isArchived) : getExamLineage(e).isArchived
      ).length,
    [exams]
  );

  const filteredExams = useMemo(() => {
    return exams.filter(exam => {
      const lin = exam._lineage || getExamLineage(exam);
      if (!showArchivedExams && lin.isArchived) return false;

      const classified = classifyExamItem(exam);

      let matchMainTab = true;
      if (mainTab !== 'ALL') {
        matchMainTab = classified.bucket === mainTab;
      }

      const matchLevel = matchesLevelFilter(exam, filterLevel);
      const matchGrade = matchesGradeAndSubTitle(exam, filterGrade);
      
      const instructor = Array.isArray(exam.instructor) ? exam.instructor[0] : exam.instructor;
      const creatorName = instructor?.name || '시스템 선생님';
      const matchCreator = filterCreator === 'ALL' || creatorName === filterCreator;

      const q = searchQuery.trim().normalize('NFC').toLowerCase();
      let matchSearch = true;
      if (q) {
        const titleStr = String(exam.title || '').normalize('NFC').toLowerCase();
        const subTitleStr = String(exam.sub_title || '').normalize('NFC').toLowerCase();
        const scopeStartStr = String(exam.scope_start || '').normalize('NFC').toLowerCase();
        const scopeEndStr = String(exam.scope_end || '').normalize('NFC').toLowerCase();
        const gradeStr = String(exam.major_grade || '').normalize('NFC').toLowerCase();
        const typeLower = classified.searchKeywords.toLowerCase();
        const creatorLower = String(creatorName).normalize('NFC').toLowerCase();
        matchSearch =
          titleStr.includes(q) ||
          subTitleStr.includes(q) ||
          scopeStartStr.includes(q) ||
          scopeEndStr.includes(q) ||
          gradeStr.includes(q) ||
          typeLower.includes(q) ||
          creatorLower.includes(q);
      }
      
      return matchMainTab && matchLevel && matchGrade && matchCreator && matchSearch;
    });
  }, [exams, mainTab, filterLevel, filterGrade, filterCreator, searchQuery, showArchivedExams]);

  const totalPages = Math.max(1, Math.ceil(filteredExams.length / PAGE_SIZE));
  const safeCurrentPage = Math.min(currentPage, totalPages);

  const pagedExams = useMemo(() => {
    const start = (safeCurrentPage - 1) * PAGE_SIZE;
    return filteredExams.slice(start, start + PAGE_SIZE);
  }, [filteredExams, safeCurrentPage]);

  const handlePageChange = (nextPage: number) => {
    const clamped = Math.max(1, Math.min(totalPages, nextPage));
    setCurrentPage(clamped);
    if (listScrollRef.current) {
      listScrollRef.current.scrollTop = 0;
    }
  };

  const resetFilters = () => {
    setMainTab("ALL"); setFilterLevel("ALL"); setFilterGrade("ALL"); setFilterCreator("ALL"); setSearchQuery(""); setShowArchivedExams(false); setCurrentPage(1);
    try {
      sessionStorage.removeItem(EXAM_LIST_FILTER_STORAGE_KEY);
      sessionStorage.removeItem(EXAM_LIST_SCROLL_STORAGE_KEY);
    } catch (e) {}
  };

  const deleteExam = async (examId: string, examType: string, assignCount: number) => {
    if (!isSuperAdmin && !canDeleteExam) {
      alert("⛔ 출제된 문제지를 삭제할 권한이 없습니다.\n(원장님이 부여한 삭제 권한이 필요합니다.)");
      return;
    }

    if (!confirm("⚠️ 이 문제지를 정말 삭제하시겠습니까?\n(삭제하면 복구할 수 없습니다.)")) return;
    
    if (['오답프린트', '오답', '오답유사', '과제오답유사', '미완료과제'].includes(examType)) {
      if (assignCount >= 2) {
        alert("🚨 2명 이상의 학생에게 배부된 개인 맞춤 프린트는 직접 삭제할 수 없습니다!\n(다른 학생의 채점 기록이 함께 증발하는 것을 방지합니다.)\n\n해당 학생의 타임라인에서 개별적으로 배부 취소(삭제)를 진행해 주세요.");
        return;
      }

      try {
        const { data: assignments } = await supabase.from('exam_assignment').select('assignment_id').eq('exam_id', examId);
        
        if (assignments && assignments.length > 0) {
          const assignIds = assignments.map(a => a.assignment_id);
          await supabase.from('student_answer').delete().in('exam_assignment_id', assignIds);
          await supabase.from('exam_assignment').delete().eq('exam_id', examId);
        }
        
        await supabase.from('exam_item').delete().eq('exam_id', examId);
        await supabase.from('exam_master').delete().eq('exam_id', examId);

        alert("🗑️ 맞춤 프린트가 완전히 파기되었습니다.");
        loadExams(true); 
        return; 
      } catch (err: any) {
        alert("프린트 삭제 중 오류가 발생했습니다: " + err.message);
        return;
      }
    }

    const tenantId = localStorage.getItem("logica_tenant_id");
    const result = await deleteExamAction(examId, tenantId || undefined);
    if (result.success) {
      alert(result.message);
      loadExams(true);
    } else {
      alert(result.message);
    }
  };

  const clearSessionStorageForExam = () => {
    clearExamBuilderSessionKeys([
      'logica_exam_list_grading_modal',
      'logica_exam_list_from_grading_modal',
    ]);
  };

  const createNewExam = () => {
    clearSessionStorageForExam();
    router.push('/exam/step1'); 
  };

  const editExam = (
    examId: string,
    opts?: { forceInPlace?: boolean; migratePending?: boolean }
  ) => {
    clearSessionStorageForExam();
    sessionStorage.setItem('editExamId', examId);
    if (opts?.forceInPlace) {
      sessionStorage.setItem('examEditForceInPlace', '1');
    } else {
      sessionStorage.removeItem('examEditForceInPlace');
    }
    sessionStorage.setItem(
      'examEditMigratePending',
      opts?.migratePending === false ? '0' : '1'
    );
    router.push(`/exam/step2?exam_id=${examId}`);
  };

  const openDistributedEditModal = (
    examId: string,
    title: string,
    directAssignCount: number,
    lineageTotalCount: number
  ) => {
    setEditConfirmModal({
      isOpen: true,
      examId,
      title,
      directAssignCount,
      lineageTotalCount,
      migratePending: true,
      forceInPlace: false,
    });
  };

  const duplicateAndEditExam = (examId: string) => {
    clearSessionStorageForExam();
    sessionStorage.setItem('duplicateExamId', examId);
    router.push(`/exam/step2?duplicate_exam_id=${examId}`);
  };

  if (isAuthorized === null) {
    return <div className="p-10 text-center font-bold text-slate-400">보안 권한 확인 중...</div>;
  }
  
  if (isAuthorized === false) {
    return null; 
  }

  return (
    <div className="flex flex-col h-full bg-slate-50 p-4 sm:p-8 gap-5 overflow-hidden relative font-pretendard">
      
      <div className="flex justify-between items-end shrink-0">
        <div>
          <h2 className="text-xl font-bold text-slate-800">📝 문제지 보관함</h2>
          <p className="text-sm font-bold text-slate-400 mt-1">주간테스트, 오답프린트, 미완료과제, 문제지 과제, 쌍둥이/유사, 정규 시험(진단평가·중간평가·분기평가)을 분류별로 조회하고 관리합니다.</p>
        </div>
      </div>

      <div className="bg-white px-4 py-3 rounded-xl border border-slate-200 shadow-sm flex items-center justify-between shrink-0 flex-wrap gap-3">
        
        <div className="flex items-center gap-1 bg-slate-100 p-1.5 rounded-xl shadow-inner flex-wrap">
          <button 
            onClick={() => { setMainTab('ALL'); setCurrentPage(1); }} 
            className={`px-3.5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap ${mainTab === 'ALL' ? 'bg-white text-slate-800 shadow-md' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200'}`}
          >
            전체보기
          </button>
          <div className="w-px h-5 bg-slate-300 mx-0.5 hidden sm:block"></div>
          <button 
            onClick={() => { setMainTab('WEEKLY'); setCurrentPage(1); }} 
            className={`px-3.5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap ${mainTab === 'WEEKLY' ? 'bg-cyan-600 text-white shadow-md' : 'text-slate-500 hover:text-cyan-700 hover:bg-cyan-50'}`}
            title="주간테스트 유형 및 xx주차 평가 시험지"
          >
            📅 주간테스트
          </button>
          <button 
            onClick={() => { setMainTab('INCORRECT'); setCurrentPage(1); }} 
            className={`px-3.5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap ${mainTab === 'INCORRECT' ? 'bg-emerald-500 text-white shadow-md' : 'text-slate-500 hover:text-emerald-600 hover:bg-emerald-50'}`}
          >
            ❌ 오답프린트
          </button>
          <button 
            onClick={() => { setMainTab('OVERDUE'); setCurrentPage(1); }} 
            className={`px-3.5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap ${mainTab === 'OVERDUE' ? 'bg-rose-500 text-white shadow-md' : 'text-slate-500 hover:text-rose-600 hover:bg-rose-50'}`}
            title="클리닉실 및 회차 이관 미완료 과제 프린트"
          >
            ⏰ 미완료과제
          </button>
          <button 
            onClick={() => { setMainTab('HOMEWORK'); setCurrentPage(1); }} 
            className={`px-3.5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap ${mainTab === 'HOMEWORK' ? 'bg-amber-500 text-white shadow-md' : 'text-slate-500 hover:text-amber-600 hover:bg-amber-50'}`}
          >
            📝 문제지과제
          </button>
          <button 
            onClick={() => { setMainTab('SIMILAR'); setCurrentPage(1); }} 
            className={`px-3.5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap ${mainTab === 'SIMILAR' ? 'bg-violet-500 text-white shadow-md' : 'text-slate-500 hover:text-violet-600 hover:bg-violet-50'}`}
          >
            🔄 쌍둥이/유사
          </button>
          <button 
            onClick={() => { setMainTab('EXAM'); setCurrentPage(1); }} 
            className={`px-3.5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap ${mainTab === 'EXAM' ? 'bg-blue-600 text-white shadow-md' : 'text-slate-500 hover:text-blue-600 hover:bg-blue-50'}`}
            title="입학테스트 · 진단평가 · 중간평가 · 분기평가"
          >
            💯 정규 시험
          </button>
        </div>

        <div className="flex items-center gap-2.5 flex-wrap">
          <div className="relative w-64 sm:w-72">
            <span className="absolute inset-y-0 left-0 flex items-center pl-3 text-slate-400 pointer-events-none">🔍</span>
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => { setSearchQuery(e.target.value); setCurrentPage(1); }}
              placeholder="문제지 제목, 부제목, 범위, 출제자 검색..."
              className="w-full pl-9 pr-8 py-2 border border-slate-300 rounded-lg text-sm font-bold text-slate-700 placeholder:text-slate-400 focus:outline-none focus:border-brand focus:ring-1 focus:ring-brand bg-white shadow-inner"
            />
            {searchQuery && (
              <button
                type="button"
                onClick={() => { setSearchQuery(""); setCurrentPage(1); }}
                className="absolute inset-y-0 right-0 flex items-center pr-2.5 text-slate-400 hover:text-rose-500 font-bold text-xs"
                title="검색어 지우기"
              >
                ✕
              </button>
            )}
          </div>
          <select value={filterLevel} onChange={e => { setFilterLevel(e.target.value); setCurrentPage(1); }} className="border border-slate-300 text-slate-600 text-sm font-bold rounded-lg px-3 py-2 focus:outline-none focus:border-brand">
            <option value="ALL">레벨 전체</option>
            <option value="Ultimate">Ultimate</option>
            <option value="Master">Master</option>
            <option value="Apex">Apex</option>
            <option value="Titan">Titan</option>
            <option value="Horizon">Horizon</option>
            <option value="기타">기타</option>
          </select>
          <select value={filterGrade} onChange={e => { setFilterGrade(e.target.value); setCurrentPage(1); }} className="border border-slate-300 text-slate-600 text-sm font-bold rounded-lg px-3 py-2 focus:outline-none focus:border-brand">
            <option value="ALL">학년 전체</option>
            {uniqueGrades.map(g => <option key={g} value={g as string}>{g as string}</option>)}
          </select>
          <select value={filterCreator} onChange={e => { setFilterCreator(e.target.value); setCurrentPage(1); }} className="border border-slate-300 text-slate-600 text-sm font-bold rounded-lg px-3 py-2 focus:outline-none focus:border-brand">
            <option value="ALL">출제자 전체</option>
            {uniqueCreators.map(c => <option key={c} value={c as string}>{c as string}</option>)}
          </select>
          <button onClick={resetFilters} className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold text-sm rounded-lg transition-colors border border-slate-300 flex items-center gap-1">
            🔄 초기화
          </button>
          {(archivedExamCount > 0 || showArchivedExams) && (
            <button
              type="button"
              onClick={() => { setShowArchivedExams((prev) => !prev); setCurrentPage(1); }}
              className={`px-3.5 py-2 font-bold text-xs rounded-lg transition-colors border flex items-center gap-1.5 ${
                showArchivedExams
                  ? "bg-amber-50 border-amber-300 text-amber-800 shadow-sm"
                  : "bg-white border-slate-300 text-slate-500 hover:bg-slate-50"
              }`}
              title="문항 개정 수정으로 자동 보관(숨김)된 이전 버전 문제지를 함께 표시합니다"
            >
              <span>📦</span>
              <span>{showArchivedExams ? "구버전 숨기기" : `구버전(${archivedExamCount})`}</span>
            </button>
          )}
          <button onClick={createNewExam} className="ml-2 px-5 py-2.5 bg-brand text-white font-bold text-sm rounded-lg hover:bg-blue-900 transition-colors shadow-sm flex items-center gap-2">
            <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M12 4v16m8-8H4"></path></svg>
            새 문제지
          </button>
        </div>
      </div>

      <div className="bg-white rounded-xl border border-slate-200 shadow-sm flex-1 flex flex-col overflow-hidden min-h-0">
        <div
          ref={listScrollRef}
          onScroll={(e) => {
            try {
              sessionStorage.setItem(EXAM_LIST_SCROLL_STORAGE_KEY, String(e.currentTarget.scrollTop));
            } catch (err) {}
          }}
          className="overflow-y-auto flex-1 custom-scroll"
        >
          <table className="w-full text-left border-collapse whitespace-nowrap">
            <thead className="bg-slate-50 border-b border-slate-200 sticky top-0 z-10">
              <tr>
                <th className="py-2 px-3 font-bold text-slate-500 text-xs text-center w-20">학년 범위</th>
                <th className="py-2 px-3 font-bold text-slate-500 text-xs text-center w-24">유형 속성</th>
                <th className="py-2 px-3.5 font-bold text-slate-500 text-xs">시험지 제목 및 범위</th>
                <th className="py-2 px-3 font-bold text-slate-500 text-xs text-center">생성일시</th>
                <th className="py-2 px-3 font-bold text-slate-500 text-xs text-center">출제자</th>
                <th className="py-2 px-3.5 font-bold text-slate-500 text-xs text-right">관리 액션</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {isLoading ? (
                <tr><td colSpan={6} className="py-10 text-center text-slate-400 font-bold">데이터를 불러오는 중입니다...</td></tr>
              ) : filteredExams.length === 0 ? (
                <tr><td colSpan={6} className="py-10 text-center text-slate-400 font-bold">해당 조건의 문제지가 없습니다.</td></tr>
              ) : (
                pagedExams.map(exam => {
                  const instructor = Array.isArray(exam.instructor) ? exam.instructor[0] : exam.instructor;
                  const creatorName = instructor?.name ? `${instructor.name} 선생님` : '시스템 선생님';
                  const deriveGradeFromExam = (ex: any): string => {
                    if (ex.major_grade && ex.major_grade !== '공통 과정') return ex.major_grade;
                    if (ex.target_grade && ex.target_grade !== '공통 과정') return ex.target_grade;
                    const src = `${ex.sub_title || ''} ${ex.title || ''}`;
                    const mMid = src.match(/중(?:등)?\s*([1-3]-[1-2])/);
                    if (mMid) return `중등 ${mMid[1]}`;
                    const mMidCompact = src.match(/중(?:등)?\s*([1-3])([1-2])(?:[^0-9]|$)/);
                    if (mMidCompact) return `중등 ${mMidCompact[1]}-${mMidCompact[2]}`;
                    const mElem = src.match(/(?:초(?:등)?\s*)?([1-6]-[1-2])/);
                    if (mElem) return `초등 ${mElem[1]}`;
                    const mLevelCompact = src.match(/(?:^|[^0-9A-Za-z])(?:[UMATHumath]|초(?:등)?)\s*([1-6])([1-2])(?:[^0-9]|$)/);
                    if (mLevelCompact) return `초등 ${mLevelCompact[1]}-${mLevelCompact[2]}`;
                    return ex.major_grade || '공통 과정';
                  };
                  const targetGrade = deriveGradeFromExam(exam);
                  const diff = exam.avg_difficulty || '중';
                  
                  let scope = '전 범위';
                  const cleanStart = exam.scope_start && exam.scope_start !== '-' && exam.scope_start !== '분류 없음' && exam.scope_start !== '유형 분류 없음' ? exam.scope_start : '';
                  const cleanEnd = exam.scope_end && exam.scope_end !== '-' && exam.scope_end !== '분류 없음' && exam.scope_end !== '유형 분류 없음' ? exam.scope_end : '';
                  if (cleanStart && cleanEnd) scope = (cleanStart === cleanEnd) ? cleanStart : `${cleanStart} ~ ${cleanEnd}`;
                  else if (cleanStart) scope = cleanStart;

                  const lin = exam._lineage || getExamLineage(exam);
                  const isArchivedRow = Boolean(lin.isArchived);
                  const versionNo = Number(lin.versionNo || 1);
                  const hasMultiVer = Boolean((lin.versionCount || 1) > 1 || versionNo > 1);

                  const assignCount =
                    typeof lin.directAssignCount === "number"
                      ? lin.directAssignCount
                      : exam.exam_assignment
                      ? exam.exam_assignment.length
                      : 0;
                  const lineageTotalCount =
                    typeof lin.lineageTotalAssignCount === "number"
                      ? lin.lineageTotalAssignCount
                      : assignCount;
                  const lineageRecentCount =
                    typeof lin.lineageRecentAssignCount === "number"
                      ? lin.lineageRecentAssignCount
                      : assignCount;
                  const isDistributed = assignCount > 0;
                  
                  const createdTime = new Date(exam.created_at).getTime();
                  const isNew = !isNaN(createdTime) && ((Date.now() - createdTime) / (1000 * 3600 * 24)) <= 2;

                  const classified = classifyExamItem(exam);
                  const typeColorClass = classified.badgeColorClass;
                  const displayTypeStr = classified.badgeLabel;

                  const statusBtnLabel = isArchivedRow
                    ? `구버전현황(${assignCount}명)`
                    : lineageRecentCount === 0 && lineageTotalCount > 0
                    ? `출제현황(0/${lineageTotalCount}명)`
                    : `출제현황(${lineageRecentCount}명)`;

                  const statusBtnTitle = isArchivedRow
                    ? `이 구버전(v${versionNo}) 문제지에 직접 배부된 누적 인원 ${assignCount}명`
                    : lineageTotalCount !== lineageRecentCount
                    ? `최근 3개월 배부 ${lineageRecentCount}명 / 전체 누적 ${lineageTotalCount}명 (이전 학기·구버전 포함)`
                    : `배부 인원 ${lineageRecentCount}명`;

                  return (
                    <tr key={exam.exam_id} className={`${isArchivedRow ? "bg-amber-50/30 opacity-85" : "hover:bg-slate-50"} transition-colors border-b border-slate-100`}>
                      <td className="py-2 px-3 text-center"><span className="font-bold text-slate-600 text-xs">{targetGrade}</span></td>
                      <td className="py-2 px-3 text-center">
                        <span className={`px-2 py-0.5 rounded text-[11px] font-bold shadow-sm border ${typeColorClass}`}>{displayTypeStr}</span>
                      </td>
                      <td className="py-2 px-3.5">
                        <div className="flex items-center gap-1.5 mb-0.5 min-w-0">
                          <button 
                            onClick={() => openAnswerModal(exam.exam_id, exam.title)} 
                            className="bg-slate-100 hover:bg-slate-200 text-slate-500 border border-slate-200 px-1.5 py-0.5 rounded text-[11px] font-bold shadow-sm shrink-0 transition-colors" 
                            title="정답지만 모아보기 및 인쇄"
                          >
                            📑 정답
                          </button>

                          <button onClick={() => { clearSessionStorageForExam(); router.push(`/exam/viewer?exam_id=${exam.exam_id}`); }} className="font-bold text-slate-800 text-[13.5px] hover:underline hover:text-blue-600 transition-colors text-left truncate">{exam.title}</button>
                          
                          {exam.sub_title && exam.sub_title !== '-' && <span className="bg-indigo-50 text-indigo-600 border border-indigo-200 px-1.5 py-0.5 rounded text-[11px] font-bold shadow-sm shrink-0">{exam.sub_title}</span>}
                          {isArchivedRow ? (
                            <span className="text-[10px] font-extrabold text-amber-800 bg-amber-100 px-1.5 py-0.5 rounded border border-amber-300 shrink-0" title="문항 개정으로 자동 보관된 구버전 문제지입니다">
                              📦 보관됨 · v{versionNo}
                            </span>
                          ) : hasMultiVer ? (
                            <span className="text-[10px] font-extrabold text-indigo-700 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-200 shrink-0" title="개정된 최신 버전 문제지입니다 (이전 버전 응시 기록은 출제현황에 통합되어 있습니다)">
                              v{versionNo}
                            </span>
                          ) : null}
                          {exam._readOnly && (
                            <span className="text-[10px] font-extrabold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded border border-slate-300 shrink-0" title="최고관리자가 만든 문제지입니다. 수정과 복제는 할 수 없습니다">
                              🔒 열람 전용
                            </span>
                          )}
                          {isNew && !isArchivedRow && <span className="text-[10px] font-bold text-blue-500 tracking-tighter bg-blue-50 px-1.5 py-0.5 rounded border border-blue-100 shrink-0">NEW</span>}
                        </div>
                        <div className="text-[11px] font-bold text-slate-400 tracking-tight flex items-center gap-1.5 pl-[46px]">
                          <span>{exam.total_questions || 0}문제</span><span className="text-slate-300">|</span><span>{diff}</span><span className="text-slate-300">|</span><span className="truncate max-w-[240px]" title={scope}>{scope}</span>
                        </div>
                      </td>
                      <td className="py-2 px-3 text-center text-slate-500 font-bold text-[11px]">{formatDateTime(exam.created_at)}</td>
                      <td className="py-2 px-3 text-center text-slate-600 font-bold text-[11px]">{creatorName}</td>
                      <td className="py-2 px-3.5">
                        <div className="flex items-center justify-end gap-1 whitespace-nowrap">
                          <button
                            onClick={() =>
                              window.open(
                                `/exam/clinic-preview?exam_id=${encodeURIComponent(exam.exam_id)}`,
                                "_blank",
                                "width=1680,height=980,top=40,left=60,resizable=yes,scrollbars=yes"
                              )
                            }
                            className="px-2.5 h-[27px] flex items-center justify-center shrink-0 bg-violet-50 hover:bg-violet-100 text-violet-700 border border-violet-200 rounded text-[11px] font-bold shadow-sm transition-colors cursor-pointer"
                            title="학생 포털 및 클리닉 관제탑 시뮬레이터를 새 창에서 엽니다"
                          >
                            클리닉 미리보기
                          </button>

                          {exam._sharedFromOtherTenant && !isArchivedRow ? null : isArchivedRow ? (
                            <button
                              disabled
                              className="w-[56px] h-[27px] flex items-center justify-center shrink-0 bg-slate-100 text-slate-400 border border-slate-200 rounded text-[11px] font-bold cursor-not-allowed"
                              title="보관된 구버전 문제지는 신규 출제할 수 없습니다 (최신 버전을 이용해 주세요)"
                            >
                              구버전
                            </button>
                          ) : (
                            <button onClick={() => setPublishModal({ isOpen: true, examId: exam.exam_id, title: exam.title })} className="w-[56px] h-[27px] flex items-center justify-center shrink-0 bg-brand hover:bg-blue-900 text-white rounded text-[11px] font-bold shadow-sm transition-colors">
                              출제하기
                            </button>
                          )}
                          
                          {!exam._sharedFromOtherTenant && <button
                            onClick={() => {
                              try {
                                if (listScrollRef.current) {
                                  sessionStorage.setItem(EXAM_LIST_SCROLL_STORAGE_KEY, String(listScrollRef.current.scrollTop));
                                }
                                sessionStorage.setItem(
                                  EXAM_LIST_GRADING_MODAL_STORAGE_KEY,
                                  JSON.stringify({ isOpen: true, examId: exam.exam_id, title: exam.title })
                                );
                                sessionStorage.setItem("logica_exam_list_from_grading_modal", "1");
                                window.history.replaceState(
                                  null,
                                  "",
                                  `/exam-list?open_grading_exam_id=${encodeURIComponent(exam.exam_id)}&open_grading_title=${encodeURIComponent(exam.title || "")}`
                                );
                              } catch (e) {}
                              setGradingModal({ isOpen: true, examId: exam.exam_id, title: exam.title });
                            }}
                            title={statusBtnTitle}
                            className="px-2.5 min-w-[78px] h-[27px] flex items-center justify-center shrink-0 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 border border-emerald-200 rounded text-[11px] font-bold shadow-sm transition-colors"
                          >
                            {statusBtnLabel}
                          </button>}
                          
                          {isArchivedRow ? (
                            <button
                              disabled
                              className="w-[58px] h-[27px] flex items-center justify-center shrink-0 bg-slate-50 text-slate-400 rounded text-[11px] font-bold cursor-not-allowed border border-slate-200"
                              title="보관된 구버전 문제지입니다"
                            >
                              보관됨
                            </button>
                          ) : exam._readOnly ? (
                            <button
                              disabled
                              className="w-[58px] h-[27px] flex items-center justify-center shrink-0 bg-slate-50 text-slate-400 rounded text-[11px] font-bold cursor-not-allowed border border-slate-200"
                              title="최고관리자가 만든 문제지는 수정하거나 복제할 수 없습니다"
                            >
                              수정불가
                            </button>
                          ) : isDistributed ? (
                            <button
                              onClick={() =>
                                openDistributedEditModal(
                                  exam.exam_id,
                                  exam.title,
                                  assignCount,
                                  lineageTotalCount
                                )
                              }
                              className="w-[58px] h-[27px] flex items-center justify-center shrink-0 bg-white hover:bg-blue-50 text-blue-700 rounded text-[11px] font-bold shadow-sm transition-colors border border-blue-200"
                              title="기존 응시생 기록을 구버전으로 자동 보존하고 수정된 내용으로 문제지를 교체합니다"
                            >
                              수정
                            </button>
                          ) : (
                            <button onClick={() => editExam(exam.exam_id)} className="w-[58px] h-[27px] flex items-center justify-center shrink-0 bg-white hover:bg-slate-50 text-slate-600 rounded text-[11px] font-bold shadow-sm transition-colors border border-slate-300">
                              수정
                            </button>
                          )}

                          {!exam._readOnly && <button onClick={() => duplicateAndEditExam(exam.exam_id)} className="w-[66px] h-[27px] flex items-center justify-center shrink-0 bg-white hover:bg-indigo-50 text-indigo-600 rounded text-[11px] font-bold shadow-sm transition-colors border border-indigo-200">
                            복제후수정
                          </button>}
                          
                          {canDeleteExam && !exam._readOnly && !exam._sharedFromOtherTenant && (
                            <button onClick={() => deleteExam(exam.exam_id, classified.bucket === 'OVERDUE' ? '미완료과제' : exam.exam_type, assignCount)} className="w-[42px] h-[27px] flex items-center justify-center shrink-0 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded text-[11px] font-bold shadow-sm transition-colors border border-rose-200">
                              삭제
                            </button>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* 🌟 하단 30개 단위 페이지네이션 바 */}
        {!isLoading && filteredExams.length > 0 && (
          <div className="px-5 py-3 bg-slate-50 border-t border-slate-200 flex items-center justify-between flex-wrap gap-3 shrink-0">
            <div className="text-xs font-bold text-slate-500">
              총 <span className="text-brand">{filteredExams.length}</span>개 문제지 중{" "}
              <span className="text-slate-700">
                {(safeCurrentPage - 1) * PAGE_SIZE + 1}~{Math.min(safeCurrentPage * PAGE_SIZE, filteredExams.length)}
              </span>
              번째 표시 (페이지당 {PAGE_SIZE}개)
            </div>

            {totalPages > 1 && (
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={safeCurrentPage <= 1}
                  onClick={() => handlePageChange(1)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  title="첫 페이지"
                >
                  «
                </button>
                <button
                  type="button"
                  disabled={safeCurrentPage <= 1}
                  onClick={() => handlePageChange(safeCurrentPage - 1)}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  ‹ 이전
                </button>

                {(() => {
                  const maxVisible = 7;
                  let startP = Math.max(1, safeCurrentPage - Math.floor(maxVisible / 2));
                  let endP = Math.min(totalPages, startP + maxVisible - 1);
                  if (endP - startP + 1 < maxVisible) {
                    startP = Math.max(1, endP - maxVisible + 1);
                  }
                  const pages: number[] = [];
                  for (let p = startP; p <= endP; p++) pages.push(p);
                  return pages.map((p) => (
                    <button
                      key={p}
                      type="button"
                      onClick={() => handlePageChange(p)}
                      className={`min-w-[32px] h-[30px] px-2 rounded-lg text-xs font-bold border transition-all ${
                        p === safeCurrentPage
                          ? "bg-brand text-white border-brand shadow-sm"
                          : "bg-white text-slate-600 border-slate-200 hover:bg-slate-100"
                      }`}
                    >
                      {p}
                    </button>
                  ));
                })()}

                <button
                  type="button"
                  disabled={safeCurrentPage >= totalPages}
                  onClick={() => handlePageChange(safeCurrentPage + 1)}
                  className="px-3 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                >
                  다음 ›
                </button>
                <button
                  type="button"
                  disabled={safeCurrentPage >= totalPages}
                  onClick={() => handlePageChange(totalPages)}
                  className="px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-xs font-bold text-slate-600 hover:bg-slate-100 disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
                  title="마지막 페이지"
                >
                  »
                </button>
              </div>
            )}
          </div>
        )}
      </div>

      <PublishModal 
        isOpen={publishModal.isOpen} 
        examId={publishModal.examId} 
        title={publishModal.title} 
        onClose={() => setPublishModal({ isOpen: false, examId: "", title: "" })} 
        onSuccess={() => loadExams(true)} 
      />

      <GradingModal 
        isOpen={gradingModal.isOpen} 
        examId={gradingModal.examId} 
        title={gradingModal.title} 
        onClose={() => {
          try {
            sessionStorage.removeItem(EXAM_LIST_GRADING_MODAL_STORAGE_KEY);
            sessionStorage.removeItem("logica_exam_list_from_grading_modal");
            if (window.location.search.includes("open_grading_exam_id")) {
              window.history.replaceState(null, "", "/exam-list");
            }
          } catch (e) {}
          setGradingModal({ isOpen: false, examId: "", title: "" });
        }} 
        onUpdate={() => loadExams(true)} 
      />

      {/* 🌟 출제된 문제지 문항 수정 안내 모달 (겉보기에는 덮어쓰기, 내부적으로는 구버전 아카이브 + 새 버전 교체) */}
      {editConfirmModal.isOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-[fadeIn_0.15s_ease-out]">
          <div className="bg-white w-full max-w-lg rounded-2xl shadow-2xl overflow-hidden border border-slate-200">
            <div className="bg-brand px-6 py-4 flex justify-between items-center text-white">
              <h3 className="font-bold text-base flex items-center gap-2">
                <span>✏️</span> 출제된 문제지 문항 수정
              </h3>
              <button
                type="button"
                onClick={() =>
                  setEditConfirmModal((prev) => ({ ...prev, isOpen: false }))
                }
                className="text-blue-100 hover:text-white text-xl leading-none font-bold"
              >
                &times;
              </button>
            </div>

            <div className="p-6 space-y-4">
              <div className="bg-blue-50/70 border border-blue-100 rounded-xl p-4 space-y-1.5">
                <p className="text-sm font-bold text-slate-800 truncate">
                  {editConfirmModal.title}
                </p>
                <p className="text-xs font-bold text-slate-600 leading-relaxed">
                  현재 버전 응시 기록{" "}
                  <strong className="text-brand">
                    {editConfirmModal.directAssignCount}명
                  </strong>
                  {editConfirmModal.lineageTotalCount >
                  editConfirmModal.directAssignCount
                    ? ` (누적 ${editConfirmModal.lineageTotalCount}명)`
                    : ""}
                  이 존재합니다. 수정 후 저장하면{" "}
                  <strong className="text-slate-800">
                    보관함 목록에는 수정된 문제지 1개만 그대로 유지
                  </strong>
                  되며, 이미 응시한 학생들의 채점 기록은 구버전으로 안전하게 보존됩니다.
                </p>
              </div>

              {!editConfirmModal.forceInPlace && (
                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer hover:bg-slate-100/70 transition-colors">
                  <input
                    type="checkbox"
                    checked={editConfirmModal.migratePending}
                    onChange={(e) =>
                      setEditConfirmModal((prev) => ({
                        ...prev,
                        migratePending: e.target.checked,
                      }))
                    }
                    className="mt-0.5 w-4 h-4 accent-brand rounded cursor-pointer shrink-0"
                  />
                  <div className="text-xs">
                    <div className="font-bold text-slate-800">
                      아직 풀지 않은 &lsquo;미응시&rsquo; 학생도 수정된 문제지로 자동 전환 (권장)
                    </div>
                    <div className="font-semibold text-slate-500 mt-0.5">
                      최근 3개월 내 배부만 받고 답안이 0개인 미응시 학생은 새 문제지로 자동 연결되며, 이미 풀었거나 채점된 학생은 기존 문제지가 그대로 유지됩니다.
                    </div>
                  </div>
                </label>
              )}

              {isSuperAdmin && (
                <label className="flex items-start gap-2.5 p-3 rounded-xl border border-rose-200 bg-rose-50/50 cursor-pointer hover:bg-rose-50 transition-colors">
                  <input
                    type="checkbox"
                    checked={editConfirmModal.forceInPlace}
                    onChange={(e) =>
                      setEditConfirmModal((prev) => ({
                        ...prev,
                        forceInPlace: e.target.checked,
                      }))
                    }
                    className="mt-0.5 w-4 h-4 accent-rose-600 rounded cursor-pointer shrink-0"
                  />
                  <div className="text-xs">
                    <div className="font-bold text-rose-700">
                      🚨 구버전 분리 없이 원본 직접 덮어쓰기 (최고관리자 긴급 복구 전용)
                    </div>
                    <div className="font-semibold text-rose-600/80 mt-0.5">
                      이미 응시 중인 시험지의 문항 누락을 원본에 직접 복구할 때만 사용하세요. 문항을 삭제·교체하면 기존 채점 답안과 어긋날 수 있습니다.
                    </div>
                  </div>
                </label>
              )}
            </div>

            <div className="px-6 py-4 bg-slate-50 border-t border-slate-200 flex justify-end gap-2.5">
              <button
                type="button"
                onClick={() =>
                  setEditConfirmModal((prev) => ({ ...prev, isOpen: false }))
                }
                className="px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-bold text-slate-600 transition-colors"
              >
                취소
              </button>
              <button
                type="button"
                onClick={() => {
                  const targetId = editConfirmModal.examId;
                  const forceInPlace = editConfirmModal.forceInPlace;
                  const migratePending = editConfirmModal.migratePending;
                  setEditConfirmModal((prev) => ({ ...prev, isOpen: false }));
                  editExam(targetId, { forceInPlace, migratePending });
                }}
                className={`px-5 py-2 rounded-lg text-xs font-bold text-white shadow-sm transition-colors ${
                  editConfirmModal.forceInPlace
                    ? "bg-rose-600 hover:bg-rose-700"
                    : "bg-brand hover:bg-blue-900"
                }`}
              >
                {editConfirmModal.forceInPlace
                  ? "🚨 원본 직접 복구 편집"
                  : "문항 편집기로 이동"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 🌟 방어용 스크롤 및 오버플로우 방지가 적용된 정답지 모달 뷰어 */}
      {answerModal.isOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-50 flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-4xl max-h-[85vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden">
            <div className="bg-brand p-4 text-white flex justify-between items-center shrink-0">
              <h2 className="font-bold text-lg flex items-center gap-2"><span>📑</span> 정답지 조회: {answerModal.title}</h2>
              <button onClick={() => setAnswerModal({ isOpen: false, examId: '', title: '' })} className="text-white hover:text-rose-400 font-bold text-2xl leading-none">&times;</button>
            </div>
            
            <div className="p-6 overflow-y-auto custom-scroll flex-1 bg-slate-50" id="print-answer-area">
              {isLoadingAnswers ? (
                <div className="flex flex-col items-center justify-center h-full text-slate-400">
                  <div className="w-8 h-8 border-4 border-brand border-t-transparent rounded-full animate-spin mb-4"></div>
                  <div className="font-bold">정답을 불러오는 중입니다...</div>
                </div>
              ) : answerData.length === 0 ? (
                <div className="text-center py-10 text-slate-400 font-bold">등록된 정답이 없습니다.</div>
              ) : (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
                  {answerData.map(item => {
                    const isMulti = item.subItems.length > 1;
                    return (
                      <div key={item.num} className="bg-white border border-slate-200 pt-3 pb-2.5 px-2.5 rounded-xl shadow-sm flex flex-col items-center justify-start text-center min-w-0">
                        <span className="text-[11px] font-bold text-brand bg-blue-50 px-2 py-0.5 rounded-full mb-2 shadow-sm shrink-0">
                          {item.num}번{isMulti ? ` (${item.subItems.length})` : ''}
                        </span>
                        {/* 🌟 서브문항별 정답 및 해답 이미지 링크 표시 (스크롤바 없이 자연 줄바꿈) */}
                        <div className="w-full min-w-0 flex flex-col gap-1.5">
                          {item.subItems.map((sub) => {
                            const hasText = Boolean(sub.answer);
                            const hasImg = Boolean(sub.answerImg1 || sub.answerImg2);
                            return (
                              <div
                                key={sub.subIndex}
                                className={`w-full min-w-0 flex flex-col ${isMulti ? 'items-start text-left border-b border-dashed border-slate-100 last:border-b-0 pb-1.5 last:pb-0' : 'items-center text-center'}`}
                              >
                                <div className="flex items-start gap-1.5 w-full min-w-0">
                                  {isMulti && (
                                    <span className="text-[11px] font-extrabold text-slate-500 shrink-0 mt-0.5">
                                      ({sub.subIndex})
                                    </span>
                                  )}
                                  {hasText ? (
                                    <div
                                      className="math-text text-[12.5px] font-bold text-slate-700 [overflow-wrap:anywhere] [word-break:keep-all] whitespace-normal leading-snug px-0.5 flex-1 min-w-0"
                                      dangerouslySetInnerHTML={{ __html: renderSegmentedAnswerHtml(sub.answer) }}
                                    />
                                  ) : !hasImg ? (
                                    <span className="text-xs font-bold text-slate-400">정답 없음</span>
                                  ) : null}
                                </div>
                                {hasImg && (
                                  <div className={`flex flex-col gap-1.5 mt-1 w-full ${isMulti ? 'pl-5 items-start' : 'items-center'}`}>
                                    {sub.answerImg1 && (
                                      <a
                                        href={sub.answerImg1}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex flex-col items-center gap-1 px-2 py-1 rounded-md bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 text-[11px] font-extrabold transition-colors"
                                        title="클릭하여 원본 해답 이미지 새 창으로 열기"
                                      >
                                        <span>🖼️ {sub.answerImg2 ? '해답 이미지 1 보기 ↗' : '해답 이미지 보기 ↗'}</span>
                                        <img
                                          src={sub.answerImg1}
                                          alt="해답 이미지"
                                          className="max-h-20 max-w-full object-contain rounded bg-white border border-emerald-100 p-0.5"
                                        />
                                      </a>
                                    )}
                                    {sub.answerImg2 && (
                                      <a
                                        href={sub.answerImg2}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex flex-col items-center gap-1 px-2 py-1 rounded-md bg-emerald-50 hover:bg-emerald-100 border border-emerald-200 text-emerald-700 text-[11px] font-extrabold transition-colors"
                                        title="클릭하여 원본 해답 이미지 2 새 창으로 열기"
                                      >
                                        <span>🖼️ 해답 이미지 2 보기 ↗</span>
                                        <img
                                          src={sub.answerImg2}
                                          alt="해답 이미지 2"
                                          className="max-h-20 max-w-full object-contain rounded bg-white border border-emerald-100 p-0.5"
                                        />
                                      </a>
                                    )}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            
            <div className="p-4 bg-white border-t border-slate-200 flex justify-end gap-3 shrink-0">
              <button 
                onClick={handlePrintAnswers} 
                disabled={isLoadingAnswers || answerData.length === 0}
                className="px-6 py-2.5 bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-700 font-bold rounded-lg shadow-sm transition-colors flex items-center gap-2 disabled:opacity-50"
              >
                <span>🖨️</span> 인쇄하기
              </button>
              <button 
                onClick={() => setAnswerModal({ isOpen: false, examId: '', title: '' })} 
                className="px-6 py-2.5 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-lg shadow-sm transition-colors"
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}