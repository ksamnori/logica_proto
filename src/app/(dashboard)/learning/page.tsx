// src/app/(dashboard)/learning/page.tsx
"use client";

import { useEffect, useState, useMemo, useRef } from "react";
import { supabase } from "@/lib/supabase";
import { ViewState } from "./types";
import { useLearningFetch, LEVEL_ORDER } from "./hooks/useLearningFetch";
import { useLearningActions } from "./hooks/useLearningActions";
import { createClinicExamBundleAction, updateExamMasterFieldsAction } from "@/app/actions/clinicActions";
import { renameHomeworkAssignmentAction } from "@/app/actions/auth";
import { isConfidentialExamText, isConfidentialIncorrectRecord, isConfidentialQuestionObj } from "@/lib/confidentialExamGuard";
import {
  fetchMainTextbookExclusionSet,
  isMainTextbookQuestion,
  isWorkbookQuestion,
} from "@/app/exam/step2/examUtils";

import LearningSidebar from "./components/LearningSidebar";
import StudentDashboard from "./components/StudentDashboard";
import GlobalList from "./components/GlobalList";
import StudentTimeline from "./components/StudentTimeline";
import LearningCalendar from "./components/LearningCalendar";

export default function LearningPage() {
  const [activeTab, setActiveTab] = useState<any>('DASHBOARD');
  const [currentView, setCurrentView] = useState<ViewState>({ type: 'ALL', classId: '', className: '', studentId: '', studentName: '' });

  const [selectedBlocks, setSelectedBlocks] = useState<string[]>([]);
  const [globalSelectedBlocks, setGlobalSelectedBlocks] = useState<string[]>([]);

  const [showCompleted, setShowCompleted] = useState<boolean>(false);
  const [showOnHold, setShowOnHold] = useState<boolean>(false);
  const [openedFromSupervisor, setOpenedFromSupervisor] = useState<boolean>(false);
  const hasInitializedViewRef = useRef<boolean>(false);
  const [dateFilter, setDateFilter] = useState<'ALL' | '1W' | '1M'>('ALL');
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [isGeneratingPrint, setIsGeneratingPrint] = useState(false);
  const [isFilterActive, setIsFilterActive] = useState(false);

  const [isBulkModalOpen, setIsBulkModalOpen] = useState(false);
  
  // 🌟 클리닉 미리보기 모달 상태 (실제 학생 포털 /student/portal 로직·디자인 동기화)
  const [previewModal, setPreviewModal] = useState<{
    isOpen: boolean;
    studentId: string;
    studentName: string;
    classes: string[];
    blockStates: Record<string, any>;
    hwProgress: Record<string, any>;
    points: number;
    clinicSession: any;
  } | null>(null);
  const [previewSelectedClass, setPreviewSelectedClass] = useState<string>('');
  const [previewSelectedTaskIdx, setPreviewSelectedTaskIdx] = useState<Record<string, number>>({});

  // 🌟 개별 오답 관리 모달 상태
  const [rawIncManageModal, setRawIncManageModal] = useState<{ isOpen: boolean; studentId: string; studentName: string; month: string; records: any[] } | null>(null);

  // 🌟 문제/정답 간단 확인 모달 상태
  const [singleQuestionPreview, setSingleQuestionPreview] = useState<any | null>(null);

  const [bulkStartDate, setBulkStartDate] = useState(() => {
    const d = new Date(Date.now() + 9 * 60 * 60 * 1000); 
    d.setDate(d.getDate() - 7); 
    return d.toISOString().split('T')[0];
  });
  const [bulkEndDate, setBulkEndDate] = useState(() => {
    const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
    return d.toISOString().split('T')[0];
  });

  const [bulkFilters, setBulkFilters] = useState({
    exam: true,      // 주간/중간테스트
    homework: true,  // 과제
    overdue: true,   // 미완료과제
    print: true,     // 오답
    similar: true    // 오답유사
  });

  const [isBulkTargetDateActive, setIsBulkTargetDateActive] = useState(false);
  const [bulkTargetDate, setBulkTargetDate] = useState(() => {
    const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
    return d.toISOString().split('T')[0];
  });
  
  const [bulkTwin, setBulkTwin] = useState(1);
  const [bulkSim, setBulkSim] = useState(1);
  const [bulkDiff, setBulkDiff] = useState('그대로');
  const [bulkExclude, setBulkExclude] = useState(true);
  const [bulkExcludeMain, setBulkExcludeMain] = useState(true);
  const [bulkExcludeWorkbook, setBulkExcludeWorkbook] = useState(true);
  const [bulkLimitActive, setBulkLimitActive] = useState(true);
  const [bulkLimit, setBulkLimit] = useState(3);
  const [bulkTotalLimitActive, setBulkTotalLimitActive] = useState(true);
  const [bulkTotalLimit, setBulkTotalLimit] = useState(10);

  const [bulkStatus, setBulkStatus] = useState({ isRunning: false, current: 0, total: 0, studentName: '' });

  const {
    isAuthorized, isLoading, setIsLoading, isBaseLoaded,
    groupedClasses, allStudentsList, currentStats,
    globalList, setGlobalList, timelineData, setTimelineData,
    classCalendarEvents,
    fetchBaseData, resolveTargetStudentById, fetchStatsForTab, fetchStudentTimeline, fetchGlobalListForTab, fetchStudentClinicPreview
  } = useLearningFetch();

  const actions = useLearningActions({
    currentView, activeTab, allStudentsList,
    selectedBlocks, setSelectedBlocks, globalSelectedBlocks, setGlobalSelectedBlocks,
    setIsLoading, setIsGeneratingPrint, setDateFilter,
    fetchStudentTimeline, fetchGlobalListForTab, fetchStatsForTab
  });

  useEffect(() => {
    if (isAuthorized) fetchBaseData();
  }, [isAuthorized]);

  useEffect(() => {
    if (!isBaseLoaded || hasInitializedViewRef.current) return;
    hasInitializedViewRef.current = true;

    const initView = async () => {
      const params = new URLSearchParams(window.location.search);
      const urlStudentId = (params.get('studentId') || params.get('student_id') || '').trim();
      const fromSource = (params.get('from') || '').trim();

      if (urlStudentId) {
        const { student: targetStu, mergedList } = await resolveTargetStudentById(urlStudentId, allStudentsList);
        if (targetStu) {
          const targetView: ViewState = {
            type: 'STUDENT',
            classId: targetStu.classId,
            className: targetStu.className,
            studentId: targetStu.id,
            studentName: targetStu.name,
          };
          setActiveTab('DASHBOARD');
          setCurrentView(targetView);
          setIsFilterActive(false);
          setDateFilter('ALL');
          setSelectedDate(null);

          if (fromSource === 'supervisor') {
            setShowOnHold(true);
            setShowCompleted(true);
            setOpenedFromSupervisor(true);
          }

          sessionStorage.setItem('logica_learning_tab', 'DASHBOARD');
          sessionStorage.setItem('logica_learning_view', JSON.stringify(targetView));

          params.delete('studentId');
          params.delete('student_id');
          params.delete('from');
          const restSearch = params.toString();
          const cleanUrl = `${window.location.pathname}${restSearch ? `?${restSearch}` : ''}`;
          window.history.replaceState({}, '', cleanUrl);

          if (mergedList.length > 0) {
            fetchStatsForTab(mergedList);
          }
          fetchStudentTimeline(targetStu.id, targetStu.classId, mergedList);
          return;
        }
      }

      if (allStudentsList.length > 0) {
        const savedTab = sessionStorage.getItem('logica_learning_tab') || 'DASHBOARD';
        const savedViewStr = sessionStorage.getItem('logica_learning_view');
        let view: ViewState = { type: 'ALL', classId: '', className: '', studentId: '', studentName: '' };

        if (savedViewStr) {
          try {
            const parsed = JSON.parse(savedViewStr);
            if (['ALL', 'CLASS', 'STUDENT'].includes(parsed.type)) view = parsed;
          } catch (e) {}
        }

        setActiveTab(savedTab);
        setCurrentView(view);
        setIsFilterActive(false);

        fetchStatsForTab(allStudentsList);

        if (view.type === 'STUDENT') fetchStudentTimeline(view.studentId, view.classId, allStudentsList);
        else fetchGlobalListForTab(savedTab, allStudentsList);
      }
    };

    initView();
  }, [isBaseLoaded, allStudentsList]);

  const handleMainTabClick = (tab: any) => {
    setActiveTab(tab);
    sessionStorage.setItem('logica_learning_tab', tab);
    setSelectedBlocks([]); setGlobalSelectedBlocks([]); setIsFilterActive(false); setSelectedDate(null); 
    if (currentView.type === 'STUDENT') fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
    else fetchGlobalListForTab(tab, allStudentsList);
  };

  const handleCalendarSummaryClick = (tab: any) => {
    setActiveTab(tab);
    sessionStorage.setItem('logica_learning_tab', tab);
    setSelectedBlocks([]); setGlobalSelectedBlocks([]); setGlobalList([]); setTimelineData([]);
    if (currentView.type === 'STUDENT') fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
    else fetchGlobalListForTab(tab, allStudentsList);
  };

  const handleViewChange = (view: ViewState) => {
    setOpenedFromSupervisor(false);
    setCurrentView(view);
    sessionStorage.setItem('logica_learning_view', JSON.stringify(view));
    setSelectedBlocks([]); setGlobalSelectedBlocks([]); setSelectedDate(null); 
    setGlobalList([]); setTimelineData([]);
    if (view.type === 'STUDENT') fetchStudentTimeline(view.studentId, view.classId, allStudentsList);
    else fetchGlobalListForTab(activeTab, allStudentsList);
  };

  const handleStudentClick = (studentId: string, studentName: string, classId: string, className: string) => {
    handleViewChange({ type: 'STUDENT', classId, className, studentId, studentName });
  };

  const filterByDate = (dateStr: string) => {
    if (selectedDate) {
      const d = new Date(dateStr);
      const ymd = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      return ymd === selectedDate;
    }
    if (dateFilter === 'ALL') return true;
    const diff = new Date().getTime() - new Date(dateStr).getTime();
    return dateFilter === '1W' ? diff <= 7 * 24 * 3600000 : diff <= 30 * 24 * 3600000;
  };

  const baseGlobalList = useMemo(() => {
    return globalList.filter(item => {
      if (currentView.type === 'CLASS') {
        if (item.class_id) {
          if (item.class_id !== currentView.classId) return false;
        } else {
          const stu = allStudentsList.find(s => s.id === item.student_id);
          if (!stu || (stu.classId !== currentView.classId && !stu.allClassIds?.includes(currentView.classId))) {
            return false;
          }
        }
      }
      if (!filterByDate(item.sort_date || item.created_at)) return false;
      return true;
    });
  }, [globalList, dateFilter, selectedDate, currentView, allStudentsList]);

  const globalOnHoldCount = useMemo(
    () => baseGlobalList.filter(item => item.status === '보류').length,
    [baseGlobalList]
  );

  const filteredGlobalList = useMemo(() => {
    return baseGlobalList.filter(item => {
      if (item.status === '보류') return showOnHold;
      const isCompleted = ['채점완료', '제출완료', '완료', '최종완료'].includes(item.status);
      if (!showCompleted && isCompleted) return false; 
      return true;
    });
  }, [baseGlobalList, showOnHold, showCompleted]);

  const baseTimeline = useMemo(() => {
    return timelineData.filter(item => {
      if (!filterByDate(item.date)) return false;
      if (activeTab === 'EXAM' && item.type !== 'exam') return false;
      if (activeTab === 'QUARTERLY' && item.type !== 'quarterly') return false; 
      if (activeTab === 'HOMEWORK' && !item.type.includes('hw')) return false;
      if (activeTab === 'INCORRECT' && item.type !== 'print') return false;
      if (activeTab === 'SIMILAR' && item.type !== 'similar') return false; 
      if (activeTab === 'OVERDUE' && item.type !== 'overdue') return false; 
      if (activeTab === 'ARCHIVE' && item.type !== 'archive') return false;
      if (activeTab === 'RAW_INCORRECT' && item.type !== 'raw_inc') return false;
      return true;
    });
  }, [timelineData, dateFilter, activeTab, selectedDate]);

  const timelineOnHoldCount = useMemo(
    () => baseTimeline.filter(item => item.status === '보류').length,
    [baseTimeline]
  );

  const timelineActivePendingCount = useMemo(
    () =>
      baseTimeline.filter(
        item =>
          item &&
          !['raw_inc', 'archive'].includes(item.type) &&
          !item.isCompleted &&
          !['채점완료', '제출완료', '완료', '최종완료', '보류'].includes(String(item.status || ''))
      ).length,
    [baseTimeline]
  );

  const filteredTimeline = useMemo(() => {
    return baseTimeline.filter(item => {
      if (item.status === '보류') return showOnHold;
      if (!showCompleted && item.isCompleted && activeTab !== 'ARCHIVE' && activeTab !== 'RAW_INCORRECT') return false; 
      return true;
    });
  }, [baseTimeline, showOnHold, showCompleted, activeTab]);

  const toggleGlobalSelection = (id: string) => {
    setGlobalSelectedBlocks(prev => prev.includes(id) ? prev.filter(v => v !== id) : [...prev, id]);
  };

  const handleSelectAllGlobal = () => {
    if (globalSelectedBlocks.length === filteredGlobalList.length && filteredGlobalList.length > 0) {
      setGlobalSelectedBlocks([]);
    } else {
      setGlobalSelectedBlocks(filteredGlobalList.map(res => {
         const safeId = res.assignment_id || res.homework_id || Math.random().toString(36).substr(2, 9);
         if (activeTab === 'EXAM') return `exam_${safeId}_${res.student_id}`;
         if (activeTab === 'QUARTERLY') return `quarterly_${safeId}_${res.student_id}`;
         if (activeTab === 'HOMEWORK') return res.is_exam_hw ? `hw_exam_${safeId}_${res.student_id}` : `hw_${safeId}_${res.student_id}`;
         if (activeTab === 'INCORRECT') return `print_${safeId}_${res.student_id}`;
         if (activeTab === 'SIMILAR') return `similar_${safeId}_${res.student_id}`; 
         if (activeTab === 'OVERDUE') return `overdue_${safeId}_${res.student_id}`; 
         if (activeTab === 'ARCHIVE') return `archive_${res.realId}_${res.student_id}`;
         if (activeTab === 'RAW_INCORRECT') return `raw_inc_${res.realId}_${res.student_id}`;
         return '';
      }));
    }
  };

  const handleSelectAllStudent = () => {
    const visibleIds = filteredTimeline.map((i: any) => i.id);
    if (selectedBlocks.length === visibleIds.length && visibleIds.length > 0) setSelectedBlocks([]); 
    else setSelectedBlocks(visibleIds);
  };

  const studentStatsMap = useMemo(() => {
    const map: Record<string, { examC: number; examQ: number; hwC: number; hwQ: number; printC: number; printQ: number; similarC: number; similarQ: number; overdueC: number; overdueQ: number }> = {};
    currentStats.forEach(e => {
      let statClassId = e.class_id || 'UNKNOWN';
      const key = `${e.student_id}_${statClassId}`;
      const globalKey = `${e.student_id}_ALL`;
      
      if (!map[key]) map[key] = { examC: 0, examQ: 0, hwC: 0, hwQ: 0, printC: 0, printQ: 0, similarC: 0, similarQ: 0, overdueC: 0, overdueQ: 0 };
      if (!map[globalKey]) map[globalKey] = { examC: 0, examQ: 0, hwC: 0, hwQ: 0, printC: 0, printQ: 0, similarC: 0, similarQ: 0, overdueC: 0, overdueQ: 0 };
      
      const statusStr = e.status || '미제출';
      const isPending = !['채점완료', '제출완료', '완료', '최종완료', '보류'].includes(statusStr);
      
      if (isPending) { 
        const qCount = e.qCount || 0;
        if (e.type === 'EXAM') { map[key].examC += 1; map[key].examQ += qCount; map[globalKey].examC += 1; map[globalKey].examQ += qCount; }
        else if (e.type === 'HW') { map[key].hwC += 1; map[key].hwQ += qCount; map[globalKey].hwC += 1; map[globalKey].hwQ += qCount; }
        else if (e.type === 'PRINT') { map[key].printC += 1; map[key].printQ += qCount; map[globalKey].printC += 1; map[globalKey].printQ += qCount; }
        else if (e.type === 'SIMILAR') { map[key].similarC += 1; map[key].similarQ += qCount; map[globalKey].similarC += 1; map[globalKey].similarQ += qCount; }
        else if (e.type === 'OVERDUE') { map[key].overdueC += 1; map[key].overdueQ += qCount; map[globalKey].overdueC += 1; map[globalKey].overdueQ += qCount; } 
      }
    });
    return map;
  }, [currentStats]);

  const handleOpenPreview = async () => {
    if (currentView.type !== 'STUDENT') return;
    setIsLoading(true);
    const previewData = await fetchStudentClinicPreview(
      currentView.studentId,
      currentView.classId,
      currentView.studentName,
      currentView.className
    );
    setPreviewSelectedClass(previewData.selectedClass);
    setPreviewSelectedTaskIdx({});
    setPreviewModal({
      isOpen: true,
      studentId: currentView.studentId,
      studentName: currentView.studentName,
      classes: previewData.classes,
      blockStates: previewData.blockStates,
      hwProgress: previewData.hwProgress,
      points: previewData.points,
      clinicSession: previewData.clinicSession,
    });
    setIsLoading(false);
  };

  const openRawIncManageModal = async (studentId: string, studentName: string, month: string) => {
    setIsLoading(true);
    const { data } = await supabase.from('student_incorrect_record')
      .select('record_id, source_type, created_at, question_id, tq_id, question_db(source_book_name, book_name, pdf_source)')
      .eq('student_id', studentId)
      .is('resolved_at', null);

    const records = (data || [])
      .filter(d => !isConfidentialIncorrectRecord(d) && d.created_at && d.created_at.startsWith(month))
      .sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());

    setRawIncManageModal({ isOpen: true, studentId, studentName, month, records });
    setIsLoading(false);
  };

  const handleDeleteSingleRawInc = async (recordId: number) => {
    if (!confirm('이 문항을 오답 목록에서 완전히 삭제(해결 처리)하시겠습니까?')) return;
    try {
      await supabase.from('student_incorrect_record')
        .update({ resolved_at: new Date().toISOString(), status: 'B' }) 
        .eq('record_id', recordId);
        
      setRawIncManageModal(prev => prev ? { ...prev, records: prev.records.filter(r => r.record_id !== recordId) } : null);
      
      // 🔥 actions. 제거하고 fetchStudentTimeline, fetchGlobalListForTab 직접 호출
      if (currentView.type === 'STUDENT') fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      else fetchGlobalListForTab(activeTab, allStudentsList);
    } catch (e) {
      alert('삭제 중 오류가 발생했습니다.');
    }
  };

  const handleViewSingleRawInc = async (qId: string | number | null) => {
    if (!qId) return alert('문항 식별자가 존재하지 않습니다.');
    setIsLoading(true);
    try {
        let finalQId = String(qId);
        
        if (!isNaN(Number(qId))) {
            const { data: tqData } = await supabase.from('textbook_question').select('question_id').eq('tq_id', Number(qId)).maybeSingle();
            if (tqData?.question_id) {
                finalQId = tqData.question_id;
            }
        }

        const { data: qData, error } = await supabase.from('question_db').select('*').eq('question_id', finalQId).maybeSingle();

        if (error || !qData) {
            alert(`DB에서 해당 문제(${qId} -> ${finalQId})를 찾을 수 없습니다.\n삭제되었거나 데이터 연결이 유실된 문항입니다.`);
        } else {
            setSingleQuestionPreview(qData);
        }
    } catch (e) {
        console.error(e);
        alert('문제 정보를 불러오는 중 오류가 발생했습니다.');
    } finally {
        setIsLoading(false);
    }
  };

  const formatDateLabel = (dateStr: string, includeTime = false) => {
    if (!dateStr) return '-';
    const d = new Date(dateStr);
    const dt = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')} (${['일','월','화','수','목','금','토'][d.getDay()]})`;
    if (includeTime) return `${dt} ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
    return dt;
  };

  const handleRunBulkPrint = async () => {
    const studentsInClass = allStudentsList.filter(s => s.classId === currentView.classId);
    if (studentsInClass.length === 0) return alert('선택하신 반에 등록된 학생이 없습니다.');

    const allowedSourceTypes = [];
    if (bulkFilters.exam) allowedSourceTypes.push('주간테스트', '중간평가', '중간테스트', '분기평가', '분기테스트', '시험지');
    if (bulkFilters.homework) allowedSourceTypes.push('과제', '과제프린트', '교재과제');
    if (bulkFilters.overdue) allowedSourceTypes.push('미완료과제');
    if (bulkFilters.print) allowedSourceTypes.push('오답프린트', '오답');
    if (bulkFilters.similar) allowedSourceTypes.push('오답유사', '과제오답유사');
    
    if (allowedSourceTypes.length === 0) {
      alert('오답 지정 범위를 최소 1개 이상 선택해주세요.');
      return;
    }

    setBulkStatus({ isRunning: true, current: 0, total: studentsInClass.length, studentName: '' });

    let successCount = 0;
    let skipNoSource = 0; 
    let skipNoMatch = 0;  

    const myTenantId = localStorage.getItem("logica_tenant_id") || 'hq';
    const instId = localStorage.getItem('logica_instructor_id') || 'system';
    const exclusion = (bulkExcludeMain || bulkExcludeWorkbook) ? await fetchMainTextbookExclusionSet(supabase) : null;

    // 🌟 [N+1 일괄 프리페치 최적화] 반 전체 학생의 시험/과제 오답 데이터를 루프 진입 전 단 1회 병렬 조회
    const classStudentIds = studentsInClass.map(s => s.id);
    const prefetchedQidsByStudent = new Map<string, Set<string>>();
    classStudentIds.forEach(id => prefetchedQidsByStudent.set(id, new Set<string>()));

    const [allExamsRes, allHwRes] = await Promise.all([
      supabase
        .from('exam_assignment')
        .select('assignment_id, student_id, created_at, exam_master(exam_type)')
        .in('student_id', classStudentIds),
      bulkFilters.homework
        ? supabase
            .from('student_homework_result')
            .select('homework_id, student_id, homework_assignment(created_at)')
            .in('student_id', classStudentIds)
        : Promise.resolve({ data: [] as any[], error: null })
    ]);

    const assignToStudent = new Map<number, string>();
    const validAssignIdsAll: number[] = [];
    (allExamsRes.data || []).forEach((ex: any) => {
      if (!ex?.created_at) return;
      const kst = new Date(new Date(ex.created_at).getTime() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];
      if (kst < bulkStartDate || kst > bulkEndDate) return;
      const m = ex.exam_master;
      const t = (m ? (Array.isArray(m) ? m[0]?.exam_type : m.exam_type) : '') || '';
      if (isConfidentialExamText(t)) return;
      const matched =
        (bulkFilters.print && ['오답프린트', '오답'].includes(t)) ||
        (bulkFilters.similar && ['오답유사', '과제오답유사'].includes(t)) ||
        (bulkFilters.homework && ['과제', '과제프린트'].includes(t)) ||
        (bulkFilters.overdue && t === '미완료과제') ||
        (bulkFilters.exam && !['과제', '과제프린트', '미완료과제', '오답프린트', '오답', '오답유사', '과제오답유사'].includes(t));
      if (matched && ex.assignment_id) {
        validAssignIdsAll.push(ex.assignment_id);
        assignToStudent.set(Number(ex.assignment_id), String(ex.student_id));
      }
    });

    if (validAssignIdsAll.length > 0) {
      for (let c = 0; c < validAssignIdsAll.length; c += 300) {
        const chunk = validAssignIdsAll.slice(c, c + 300);
        const { data: ansRows } = await supabase
          .from('student_answer')
          .select('exam_assignment_id, question_id')
          .in('exam_assignment_id', chunk)
          .in('grading_code', ['X', 'TX', '☆', 'B']);
        (ansRows || []).forEach((a: any) => {
          const sId = assignToStudent.get(Number(a.exam_assignment_id));
          if (sId && a.question_id) prefetchedQidsByStudent.get(sId)?.add(String(a.question_id));
        });
      }
    }

    if (bulkFilters.homework && allHwRes.data && allHwRes.data.length > 0) {
      const validStudentHwPairs = new Set<string>();
      const validHwIdsSet = new Set<number>();
      (allHwRes.data as any[]).forEach(r => {
        const hwObj = r.homework_assignment;
        const hw = hwObj ? (Array.isArray(hwObj) ? hwObj[0] : hwObj) : null;
        if (!hw?.created_at) return;
        const kst = new Date(new Date(hw.created_at).getTime() + 9 * 60 * 60 * 1000).toISOString().split('T')[0];
        if (kst >= bulkStartDate && kst <= bulkEndDate) {
          validHwIdsSet.add(Number(r.homework_id));
          validStudentHwPairs.add(`${r.student_id}_${r.homework_id}`);
        }
      });

      const validHwIdsArr = Array.from(validHwIdsSet);
      if (validHwIdsArr.length > 0) {
        const hwAnsAll: any[] = [];
        for (let c = 0; c < validHwIdsArr.length; c += 300) {
          const chunk = validHwIdsArr.slice(c, c + 300);
          const { data: hwAns } = await supabase
            .from('student_homework_answer')
            .select('student_id, homework_id, tq_id')
            .in('student_id', classStudentIds)
            .in('homework_id', chunk)
            .in('grading_code', ['X', 'TX', '☆', 'B']);
          if (hwAns) hwAnsAll.push(...hwAns);
        }

        const filteredHwAns = hwAnsAll.filter(a => a.tq_id && validStudentHwPairs.has(`${a.student_id}_${a.homework_id}`));
        const uniqueTqIds = Array.from(new Set(filteredHwAns.map(a => Number(a.tq_id)).filter(n => !isNaN(n) && n > 0)));
        if (uniqueTqIds.length > 0) {
          const tqToQid = new Map<number, string>();
          for (let c = 0; c < uniqueTqIds.length; c += 500) {
            const chunk = uniqueTqIds.slice(c, c + 500);
            const { data: tqs } = await supabase.from('textbook_question').select('tq_id, question_id').in('tq_id', chunk);
            (tqs || []).forEach((t: any) => {
              if (t.tq_id && t.question_id) tqToQid.set(Number(t.tq_id), String(t.question_id));
            });
          }
          filteredHwAns.forEach(a => {
            const qid = tqToQid.get(Number(a.tq_id));
            if (qid) prefetchedQidsByStudent.get(String(a.student_id))?.add(qid);
          });
        }
      }
    }

    for (let i = 0; i < studentsInClass.length; i++) {
      const st = studentsInClass[i];
      setBulkStatus({ isRunning: true, current: i + 1, total: studentsInClass.length, studentName: st.name });

      try {
        const targetQids = prefetchedQidsByStudent.get(st.id) || new Set<string>();

        const uniqueQids = Array.from(targetQids);
        
        if (uniqueQids.length === 0) { 
            console.log(`[스킵] ${st.name}: 조건에 맞는 원본 오답을 찾지 못함.`);
            skipNoSource++; 
            continue; 
        }

        const rpcBulkLimit = (bulkExcludeMain || bulkExcludeWorkbook) && bulkLimitActive
          ? Math.max(bulkLimit * 5, 20)
          : bulkLimit;

        const { data: matchedIds, error: matchErr } = await supabase.rpc('get_clinic_matches', {
          p_target_qids: uniqueQids,
          p_twin_count: bulkTwin,
          p_sim_count: bulkSim,
          p_diff_opt: bulkDiff,
          p_exclude_orig: bulkExclude,
          p_max_limit: rpcBulkLimit,
          p_is_limit_active: bulkLimitActive
        });

        if (matchErr) {
            console.error("🔥 DB 매칭 에러 발생! 오버로딩 또는 파라미터 충돌:", matchErr);
            alert(`학생 [${st.name}] 매칭 중 DB 에러가 발생했습니다: ${matchErr.message}`);
            skipNoMatch++;
            continue;
        }

        if (!matchedIds || matchedIds.length === 0) { 
            console.log(`[스킵] ${st.name}: DB 매칭이 0개입니다.`);
            skipNoMatch++; 
            continue; 
        }

        let finalMatchedIds: string[] = matchedIds;
        if (bulkExcludeMain || bulkExcludeWorkbook) {
          const cleanIds = Array.from(
            new Set(
              (matchedIds as string[])
                .map((id) => String(id || '').trim().replace(/_added_\d+$/, ''))
                .filter(Boolean)
            )
          );
          const qMap = new Map<string, any>();
          for (let c = 0; c < cleanIds.length; c += 500) {
            const chunk = cleanIds.slice(c, c + 500);
            const { data: qRows } = await supabase
              .from('question_db')
              .select('question_id, taxonomy_id, sub_taxonomy_id, derivation_type, problem_type, book_name, source_book_name, pdf_source')
              .in('question_id', chunk);
            (qRows || []).forEach((row: any) => {
              if (row?.question_id) qMap.set(String(row.question_id).trim(), row);
            });
          }

          const typeCounter = new Map<string, number>();
          finalMatchedIds = [];
          for (const rawId of matchedIds as string[]) {
            const qid = String(rawId || '').trim();
            if (!qid) continue;
            const realQid = qid.replace(/_added_\d+$/, '');
            const q = qMap.get(qid) || qMap.get(realQid) || { question_id: realQid };
            if (isConfidentialQuestionObj(q)) continue;
            if (bulkExcludeMain && isMainTextbookQuestion(q, exclusion)) continue;
            if (bulkExcludeWorkbook && isWorkbookQuestion(q, exclusion)) continue;
            if (bulkLimitActive && bulkLimit > 0) {
              const taxKey = String(q.taxonomy_id || q.sub_taxonomy_id || '').trim();
              if (taxKey) {
                const used = typeCounter.get(taxKey) || 0;
                if (used >= bulkLimit) continue;
                typeCounter.set(taxKey, used + 1);
              }
            }
            finalMatchedIds.push(qid);
          }
        }

        if (bulkTotalLimitActive && bulkTotalLimit > 0) {
            finalMatchedIds = finalMatchedIds.slice(0, bulkTotalLimit);
        }

        if (finalMatchedIds.length === 0) { skipNoMatch++; continue; }

        const examTitle = `[${currentView.className}] ${st.name} 오답유사 클리닉`;
        const subTitle = isBulkTargetDateActive ? `${bulkTargetDate.split('-')[1]}월 ${bulkTargetDate.split('-')[2]}일 수행 목표` : '-';
        const finalExamDate = isBulkTargetDateActive ? bulkTargetDate : null;

        const bundleRes = await createClinicExamBundleAction({
          title: examTitle,
          subTitle,
          examType: '오답유사',
          instructorId: instId,
          tenantId: myTenantId,
          layoutSettings: { column: 2, split: 4, titleMode: 'all', template: 'basic1', numberColor: '#175b6a', titleColor: '#002864', lineColor: '#94a3b8', examDate: finalExamDate },
          questionIds: finalMatchedIds,
          studentId: st.id,
          classId: currentView.classId,
          createClinicTasks: true
        });

        if (!bundleRes.success) { skipNoMatch++; continue; }

        successCount++;
      } catch (err) {
        console.error("Bulk Generate Error for student " + st.name, err);
        skipNoSource++;
      }
    }

    alert(`✅ 일괄 생성이 완료되었습니다.\n- 🟢 성공: ${successCount}명 배부 완료\n- 🔴 스킵 (기간 내 오답 없음): ${skipNoSource}명\n- 🟡 스킵 (유사 문제 DB 부족 또는 에러): ${skipNoMatch}명\n\n※ 유사문제가 부족하여 스킵된 경우 AI 유사문제 생성기 도입이 필요합니다.`);
    setBulkStatus({ isRunning: false, current: 0, total: 0, studentName: '' });
    setIsBulkModalOpen(false);

    fetchGlobalListForTab(activeTab, allStudentsList);
    fetchStatsForTab(allStudentsList);
  };

  // 🔥 핸들러 직접 정의: actions 객체와 무관함
  const handleRenameItem = async (e: React.MouseEvent, type: string, realId: string, masterId: string | null, currentTitle: string) => {
    e.stopPropagation();
    const cleanCurrent = currentTitle.replace(/^\[시스템\]\s*/, '');
    const newTitle = window.prompt("새로운 이름을 입력하세요:", cleanCurrent);
    if (!newTitle || newTitle.trim() === "" || newTitle === cleanCurrent) return;

    try {
      setIsLoading(true);
      const isExamType = ['exam', 'quarterly', 'print', 'similar', 'overdue', 'hw_exam'].includes(type);
      const isHwType = type === 'hw' || (type.includes('hw') && type !== 'hw_exam');

      if (isHwType) {
        const renRes = await renameHomeworkAssignmentAction({
          homeworkId: realId,
          newTitle: newTitle.trim(),
          clientTenantId: localStorage.getItem("logica_tenant_id") || undefined,
        });
        if (!renRes.success) throw new Error(renRes.message || "과제 이름 변경 실패");
      } else if (isExamType) {
        if (!masterId) throw new Error("마스터 ID를 찾을 수 없습니다.");
        const updRes = await updateExamMasterFieldsAction(masterId, { title: newTitle.trim() });
        if (!updRes.success) throw new Error(updRes.error || "이름 변경 실패");
      }

      if (currentView.type === 'STUDENT') {
        await fetchStudentTimeline(currentView.studentId, currentView.classId, allStudentsList);
      } else {
        await fetchGlobalListForTab(activeTab, allStudentsList);
      }
    } catch (err: any) {
      console.error(err);
      alert(`이름 변경 실패: ${err.message}`);
    } finally {
      setIsLoading(false);
    }
  };

  if (isAuthorized === null) {
    return (
      <div className="flex w-full h-screen items-center justify-center bg-slate-50">
        <div className="flex flex-col items-center gap-4">
          <div className="w-8 h-8 border-4 border-brand border-t-transparent rounded-full animate-spin"></div>
          <span className="text-slate-500 font-bold text-sm">보안 권한을 확인하는 중입니다...</span>
        </div>
      </div>
    );
  }
  
  if (isAuthorized === false) return null; 

  return (
    <div className="flex flex-col h-full bg-slate-50 p-4 sm:p-8 gap-4 overflow-hidden relative font-pretendard">
      <div className="flex justify-between items-center shrink-0">
        
        <div className="flex items-center gap-2 p-1.5 bg-slate-200/60 rounded-xl shadow-inner overflow-x-auto">
          <button onClick={() => handleMainTabClick('DASHBOARD')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'DASHBOARD' ? 'bg-white text-brand shadow-md' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>📈 학생 대시보드</button>
          <div className="w-px h-6 bg-slate-300 mx-0.5 shrink-0"></div>
          
          <button onClick={() => handleMainTabClick('EXAM')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'EXAM' ? 'bg-white text-brand shadow-md' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>💯 주간/중간테스트</button>
          <button onClick={() => handleMainTabClick('HOMEWORK')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'HOMEWORK' ? 'bg-white text-brand shadow-md' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>📝 과제</button>
          <button onClick={() => handleMainTabClick('OVERDUE')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'OVERDUE' ? 'bg-white text-brand shadow-md' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>⏰ 미완료과제</button>
          <button onClick={() => handleMainTabClick('INCORRECT')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'INCORRECT' ? 'bg-white text-brand shadow-md' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>❌ 오답</button>
          <button onClick={() => handleMainTabClick('SIMILAR')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'SIMILAR' ? 'bg-white text-brand shadow-md' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>🔄 오답유사</button>
          
          <div className="w-px h-6 bg-slate-300 mx-1 shrink-0"></div>
          <button onClick={() => handleMainTabClick('QUARTERLY')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'QUARTERLY' ? 'bg-white text-brand shadow-md' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>📅 분기평가</button>
          
          <div className="w-px h-6 bg-slate-300 mx-1 shrink-0"></div>
          <button onClick={() => handleMainTabClick('RAW_INCORRECT')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'RAW_INCORRECT' ? 'bg-rose-800 text-rose-100 shadow-md border border-rose-700' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>🔥 누적 원본 오답</button>
          <button onClick={() => handleMainTabClick('ARCHIVE')} className={`px-5 py-2 rounded-lg font-bold text-[13px] transition-all whitespace-nowrap shrink-0 ${activeTab === 'ARCHIVE' ? 'bg-slate-800 text-amber-400 shadow-md border border-slate-700' : 'text-slate-500 hover:text-slate-700 hover:bg-slate-200/50'}`}>📦 해결된 오답</button>

          {currentView.type === 'CLASS' && (
            <>
              <div className="w-px h-6 bg-slate-300 mx-0.5 shrink-0"></div>
              <button 
                onClick={() => setIsBulkModalOpen(true)}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-violet-500 hover:bg-violet-600 text-white font-bold text-[13px] shadow-sm transition-colors animate-[fadeIn_0.3s_ease-out] shrink-0 whitespace-nowrap"
              >
                <span className="text-sm">🖨️</span>
                <span>[{currentView.className}] 전원 오답유사 생성</span>
              </button>
            </>
          )}
        </div>

      </div>

      <div className="flex flex-1 gap-4 overflow-hidden">
        <LearningSidebar 
           currentView={currentView} groupedClasses={groupedClasses} studentStatsMap={studentStatsMap} 
           isLoading={isLoading} handleViewChange={handleViewChange} handleStudentClick={handleStudentClick} 
        />

        <div className="flex-1 flex flex-col relative bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          
          {currentView.type === 'STUDENT' && (
            <div className="bg-slate-50 border-b border-slate-200 px-6 py-4 flex items-center justify-between shrink-0">
               <div className="flex items-center gap-3">
                  <div className="w-10 h-10 rounded-full bg-brand text-white flex items-center justify-center font-bold shadow-sm">
                     {currentView.studentName.charAt(0)}
                  </div>
                   <div>
                     <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2 flex-wrap">
                        {currentView.studentName} 학생
                        <span className="text-xs font-bold bg-white text-slate-500 px-2 py-0.5 rounded-full border border-slate-200 shadow-sm">{currentView.className}</span>
                        {openedFromSupervisor && (
                          <span className="text-xs font-bold bg-indigo-50 text-indigo-700 px-2.5 py-0.5 rounded-full border border-indigo-200 shadow-sm">
                            📡 관제탑 바로가기 · 보류/완료 항목 자동 표시 중
                          </span>
                        )}
                     </h2>
                  </div>
               </div>
               <button 
                  onClick={handleOpenPreview}
                  className="flex items-center gap-2 px-5 py-2.5 bg-blue-50 hover:bg-blue-100 border border-blue-200 text-blue-700 font-bold rounded-xl shadow-sm transition-all whitespace-nowrap shrink-0"
               >
                  <span className="text-lg">👀</span> 학생 포털 미리보기
               </button>
            </div>
          )}

          { (currentView.type === 'ALL' || currentView.type === 'CLASS') && activeTab === 'DASHBOARD' && (
            <StudentDashboard currentView={currentView} activeTab={activeTab} isFilterActive={isFilterActive} setIsFilterActive={setIsFilterActive} handleViewChange={handleViewChange} handleStudentClick={handleStudentClick} groupedClasses={groupedClasses} studentStatsMap={studentStatsMap} LEVEL_ORDER={LEVEL_ORDER} />
          )}  

          { (currentView.type === 'ALL' || currentView.type === 'CLASS') && activeTab !== 'DASHBOARD' && (
            <div className="flex flex-col h-full overflow-hidden">
              {(activeTab === 'INCORRECT' || activeTab === 'SIMILAR') && currentView.type === 'ALL' && (
                <div className="bg-indigo-50/80 border border-indigo-200 p-4 m-6 mb-2 rounded-xl flex items-center justify-between shadow-sm shrink-0">
                  <div className="flex flex-col gap-1">
                     <h3 className="text-indigo-800 font-bold text-[13px] flex items-center gap-1.5"><span>💡</span> 오답 및 오답유사 프린트는 어디서 만드나요?</h3>
                     <p className="text-indigo-600/90 font-bold text-xs pl-5 leading-relaxed">
                        좌측 아코디언 메뉴에서 <strong className="text-indigo-700 font-bold">특정 반</strong>을 선택하시면 상단 탭 맨 우측에 <strong className="text-indigo-700 font-bold">전원 일괄 생성</strong> 버튼이 나타나며,<br/>
                        <strong className="text-indigo-700 font-bold">특정 학생</strong>을 선택하시면 해당 학생만을 위한 오답 생성 마법사가 열립니다.
                     </p>
                  </div>
                </div>
              )}
              {activeTab === 'ARCHIVE' && (
                <div className="bg-amber-50/80 border border-amber-200 p-4 m-6 mb-2 rounded-xl flex items-center justify-between shadow-sm shrink-0">
                  <div className="flex flex-col gap-1">
                     <h3 className="text-amber-800 font-bold text-[13px] flex items-center gap-1.5"><span>📦</span> 영구 보존 오답 아카이브</h3>
                     <p className="text-amber-700/90 font-bold text-xs pl-5 leading-relaxed">
                        학생이 과거에 틀렸던 문제 중 클리닉을 통해 완벽히 극복(O, RO, TO, TC)하여 <strong className="text-amber-800 font-bold">'해결됨'</strong> 처리된 문항들입니다.<br/>
                        이곳의 데이터는 더 초과로 오답 클리닉 문제지로 출제되지 않습니다.
                     </p>
                  </div>
                </div>
              )}
              {activeTab === 'RAW_INCORRECT' && (
                <div className="bg-rose-50/80 border border-rose-200 p-4 m-6 mb-2 rounded-xl flex items-center justify-between shadow-sm shrink-0">
                  <div className="flex flex-col gap-1">
                     <h3 className="text-rose-800 font-bold text-[13px] flex items-center gap-1.5"><span>🔥</span> 누적 원본 오답 리스트</h3>
                     <p className="text-rose-700/90 font-bold text-xs pl-5 leading-relaxed">
                        월별로 누적된 <strong className="text-rose-800 font-bold">'순수 미해결 오답 원본'</strong>들을 모아놓은 목록입니다.<br/>
                        우측의 프린트(🖨️) 버튼을 누르면 해당 월에 틀린 모든 오답을 즉시 눈으로 확인할 수 있습니다.
                     </p>
                  </div>
                </div>
              )}
              <div className="w-full flex justify-end items-center gap-2 px-5 pt-3 pb-1 -mb-1 relative z-20 pointer-events-none">
                 {activeTab !== 'ARCHIVE' && activeTab !== 'RAW_INCORRECT' && (
                   <button
                     onClick={() => setShowOnHold(prev => !prev)}
                     className={`pointer-events-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all border shadow-sm whitespace-nowrap ${
                       showOnHold
                         ? 'bg-amber-100 border-amber-300 text-amber-900 hover:bg-amber-200'
                         : globalOnHoldCount > 0
                           ? 'bg-amber-50/80 border-amber-200 text-amber-800 hover:bg-amber-100'
                           : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-50'
                     }`}
                     title="태블릿 노출 보류(숨김) 항목 표시/숨김 전환"
                   >
                     <span>⏸️</span>
                     <span>{showOnHold ? `보류 포함 (${globalOnHoldCount})` : `보류 항목 (${globalOnHoldCount})`}</span>
                   </button>
                 )}
                 <button onClick={() => setShowCompleted(prev => !prev)} className={`pointer-events-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all border shadow-sm whitespace-nowrap ${showCompleted ? 'bg-blue-50 border-blue-200 text-brand hover:bg-blue-100' : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-50'}`} title="완료된 항목 숨김/표시 전환">
                    <span>{showCompleted ? '✅' : '🔒'}</span><span>{showCompleted ? '완료 포함' : '미완료만 보기'}</span>
                 </button>
              </div>
              <GlobalList 
                currentView={currentView} activeTab={activeTab} globalList={filteredGlobalList} isLoading={isLoading} 
                globalSelectedBlocks={globalSelectedBlocks} handleSelectAllGlobal={handleSelectAllGlobal} 
                toggleGlobalSelection={toggleGlobalSelection} formatDateLabel={formatDateLabel} 
                handleViewChange={handleViewChange} 
                openRawIncManageModal={openRawIncManageModal}
                handleRenameItem={handleRenameItem} // 🔥 여기서 명시적으로 전달 
                {...actions} 
              />
            </div>
          )}

          {currentView.type === 'STUDENT' && (
            <div className="flex flex-col h-full overflow-hidden">
              <div className="w-full flex justify-end px-5 pt-2.5 pb-1 bg-slate-50/70 border-b border-slate-100 relative z-20 pointer-events-none flex-col items-end gap-2 shrink-0">
                 {activeTab === 'ARCHIVE' && (
                    <span className="text-xs font-bold text-amber-600 bg-amber-50 border border-amber-200 px-3 py-1.5 rounded-lg shadow-sm pointer-events-auto">
                      📦 완전히 극복하여 클리닉에서 제외된 오답 기록입니다.
                    </span>
                 )}
                 {activeTab === 'RAW_INCORRECT' && (
                    <span className="text-xs font-bold text-rose-600 bg-rose-50 border border-rose-200 px-3 py-1.5 rounded-lg shadow-sm pointer-events-auto">
                      🔥 개별 문항 삭제/관리 버튼(✂️)을 눌러 원치 않는 오답을 영구 삭제할 수 있습니다.
                    </span>
                 )}
                 <div className="flex items-center gap-2">
                   {activeTab !== 'ARCHIVE' && activeTab !== 'RAW_INCORRECT' && (
                     <button
                       onClick={() => setShowOnHold(prev => !prev)}
                       className={`pointer-events-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all border shadow-sm whitespace-nowrap ${
                         showOnHold
                           ? 'bg-amber-100 border-amber-300 text-amber-900 hover:bg-amber-200'
                           : timelineOnHoldCount > 0
                             ? 'bg-amber-50/80 border-amber-200 text-amber-800 hover:bg-amber-100'
                             : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-50'
                       }`}
                       title="태블릿 노출 보류(숨김) 항목 표시/숨김 전환"
                     >
                       <span>⏸️</span>
                       <span>{showOnHold ? `보류 포함 (${timelineOnHoldCount})` : `보류 항목 (${timelineOnHoldCount})`}</span>
                     </button>
                   )}
                   <button onClick={() => setShowCompleted(prev => !prev)} className={`pointer-events-auto flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition-all border shadow-sm whitespace-nowrap ${showCompleted ? 'bg-blue-50 border-blue-200 text-brand hover:bg-blue-100' : 'bg-white border-slate-200 text-slate-500 hover:bg-slate-50'}`} title="완료된 항목 숨김/표시 전환">
                      <span>{showCompleted ? '✅' : '🔒'}</span><span>{showCompleted ? '완료 포함' : '미완료만 보기'}</span>
                   </button>
                 </div>
              </div>
              <StudentTimeline 
                currentView={currentView} activeTab={activeTab} dateFilter={dateFilter} setDateFilter={setDateFilter} 
                isLoading={isLoading} filteredTimeline={filteredTimeline} selectedBlocks={selectedBlocks} 
                setSelectedBlocks={setSelectedBlocks} handleSelectAllStudent={handleSelectAllStudent} 
                activePendingCount={timelineActivePendingCount}
                onHoldAllExceptLatest={() => actions.handleHoldAllExceptLatestStudent(baseTimeline)}
                isGeneratingPrint={isGeneratingPrint} formatDateLabel={formatDateLabel} 
                openRawIncManageModal={openRawIncManageModal}
                handleRenameItem={handleRenameItem} // 🔥 여기서 명시적으로 전달
                {...actions} 
              />
            </div>
          )}
        </div>

        <div className="w-[300px] shrink-0">
          <LearningCalendar 
             currentView={currentView} activeTab={activeTab} timelineData={timelineData} globalList={globalList} 
             classCalendarEvents={classCalendarEvents} selectedDate={selectedDate} setSelectedDate={setSelectedDate} 
             handleCalendarSummaryClick={handleCalendarSummaryClick} handleViewAllStudents={() => handleViewChange({ type: 'ALL', classId: '', className: '', studentId: '', studentName: '' })}
          />
        </div>
      </div>

      {/* 🌟 클리닉 미리보기 모달 UI (실제 /student/portal 화면과 로직·디자인 100% 동일화) */}
      {previewModal?.isOpen && (() => {
        const activeClass = previewSelectedClass || previewModal.classes[0] || currentView.className || '반 미배정';
        const cState = previewModal.blockStates?.[activeClass] || {};
        const prog = previewModal.hwProgress?.[activeClass] || {};

        const renderPreviewCard = (typeKey: string, round: number, className: string) => {
          const clsState = previewModal.blockStates?.[className] || {};
          const clsProg = previewModal.hwProgress?.[className] || {};
          const listKey = typeKey === 'exam' ? 'examList' : typeKey === 'hw' ? 'hwList' : typeKey === 'overdue' ? 'overdueList' : null;
          const items = listKey ? clsProg[listKey] || [] : [];
          const cardKey = `${className}-${typeKey}`;

          const selectedIdx = previewSelectedTaskIdx[cardKey] || 0;
          const selectedItem = items[selectedIdx] || items[0] || {};
          const hasMultiple = items.length > 1;

          const isBoxDone =
            (typeKey === 'print' ? clsProg.printPendingCount === 0 : items.length === 0) ||
            clsState[typeKey] === '최종완료' ||
            clsState[typeKey] === '채점완료';

          const isExamClearedToProceed =
            clsState.exam === '최종완료' ||
            clsProg.hasAnyExamClearedToday ||
            (clsProg.examList?.length || 0) === 0;
          const isLocked = typeKey !== 'exam' && !isBoxDone && !isExamClearedToProceed;

          const qCount =
            typeKey === 'exam'
              ? clsProg.examQCount
              : typeKey === 'hw'
              ? clsProg.hwQCount
              : typeKey === 'print'
              ? clsProg.printQCount
              : 0;
          const pendingStacks = typeKey === 'print' ? clsProg.printPendingCount : items.length;
          const titleArray =
            typeKey === 'print' ? clsProg.printTitles || [] : items.map((it: any) => it.title);

          const examStatus = typeKey === 'exam' ? selectedItem.status || '대기' : '대기';
          const initialScore = typeKey === 'exam' ? selectedItem.score : null;

          const isSelectedItemWaiting = typeKey === 'exam' && examStatus === '제출완료';
          const isSelectedItemFixing = typeKey === 'exam' && examStatus === '채점확정';
          const isSelectedItem100 =
            isSelectedItemFixing &&
            (initialScore === 100 || (selectedItem.remain !== undefined && selectedItem.remain <= 0));

          const exType = selectedItem.exType || clsProg.examType || '';

          let theme: any;
          if (typeKey === 'exam') {
            if (clsProg.activeExamMode === 'SIMILAR') {
              const isSelectedWeeklyPrint =
                ['오답프린트', '오답'].includes(exType) ||
                (/([0-9xX]+\s*주차|주차)/.test(String(selectedItem.title || '')) &&
                  /오답\s*(프린트)?/.test(String(selectedItem.title || '')));
              const simLabel = isSelectedWeeklyPrint
                ? '🖨️ 주간 오답'
                : exType === '오답유사'
                ? '🔁 오답유사'
                : '🔁 과제오답유사';
              const simDesc = isSelectedWeeklyPrint
                ? '이번 주 틀렸던 오답 문제를 다시 풀어봅니다.'
                : '과제에서 틀렸던 문제와 비슷한 문제를 다시 풀어봅니다.';
              theme = {
                label: simLabel,
                desc: simDesc,
                bg: 'bg-gradient-to-br from-violet-200 to-violet-50',
                badge: 'bg-white/60 text-violet-800 border border-violet-200',
                btnBg: 'bg-white hover:bg-violet-50',
                btnText: 'text-violet-700',
                textColor: 'text-violet-900/80',
                accent: 'text-violet-800',
              };
            } else {
              if (['분기테스트', '분기평가'].includes(exType)) {
                theme = {
                  label: '📅 분기평가',
                  desc: '해당 분기의 학업 성취도를 종합적으로 평가합니다.',
                  bg: 'bg-gradient-to-br from-fuchsia-200 to-fuchsia-50',
                  badge: 'bg-white/60 text-fuchsia-800 border border-fuchsia-200',
                  btnBg: 'bg-white hover:bg-fuchsia-50',
                  btnText: 'text-fuchsia-700',
                  textColor: 'text-fuchsia-900/80',
                  accent: 'text-fuchsia-800',
                };
              } else if (['중간테스트', '중간평가'].includes(exType)) {
                theme = {
                  label: '📝 중간평가',
                  desc: '이번 중간평가를 응시합니다.',
                  bg: 'bg-gradient-to-br from-indigo-200 to-indigo-50',
                  badge: 'bg-white/60 text-indigo-800 border border-indigo-200',
                  btnBg: 'bg-white hover:bg-indigo-50',
                  btnText: 'text-indigo-700',
                  textColor: 'text-indigo-900/80',
                  accent: 'text-indigo-800',
                };
              } else if (['입학테스트', '진단평가'].includes(exType)) {
                theme = {
                  label: '📊 진단평가',
                  desc: '현재 실력을 진단하기 위한 평가를 진행합니다.',
                  bg: 'bg-gradient-to-br from-cyan-200 to-cyan-50',
                  badge: 'bg-white/60 text-cyan-800 border border-cyan-200',
                  btnBg: 'bg-white hover:bg-cyan-50',
                  btnText: 'text-cyan-700',
                  textColor: 'text-cyan-900/80',
                  accent: 'text-cyan-800',
                };
              } else {
                const finalLabel =
                  exType === '주간테스트' || !exType ? '📝 주간테스트' : `📝 ${exType}`;
                theme = {
                  label: finalLabel,
                  desc: '오늘 배정된 테스트를 응시합니다.',
                  bg: 'bg-gradient-to-br from-blue-200 to-blue-50',
                  badge: 'bg-white/60 text-blue-800 border border-blue-200',
                  btnBg: 'bg-white hover:bg-blue-50',
                  btnText: 'text-blue-700',
                  textColor: 'text-slate-600',
                  accent: 'text-blue-800',
                };
              }
            }

            if (isSelectedItemWaiting) {
              theme.label = '⏳ 채점 대기 중';
              theme.desc =
                '제출이 완료되었습니다! 선생님이 확인 후 최종 확정해 주실 때까지 잠시 기다려주세요.';
              theme.bg = 'bg-gradient-to-br from-slate-200 to-slate-50';
              theme.badge = 'bg-slate-300/50 text-slate-800';
              theme.btnBg = 'bg-white/50';
              theme.btnText = 'text-slate-600';
              theme.textColor = 'text-slate-600';
              theme.accent = 'text-slate-700';
            } else if (isSelectedItemFixing) {
              theme.label = '✍️ 시험지 오답 고치기';
              theme.desc =
                '채점이 확정되었습니다. 돌려받은 기존 시험지를 보면서 틀린 문제를 다시 풀고 정답을 입력하세요!';
              theme.bg = 'bg-gradient-to-br from-amber-200 to-yellow-50';
              theme.badge = 'bg-white/60 text-amber-900 border border-amber-300';
              theme.btnBg = 'bg-amber-400 hover:bg-amber-300';
              theme.btnText = 'text-amber-950';
              theme.textColor = 'text-slate-700';
              theme.accent = 'text-amber-800';
            }
          } else if (typeKey === 'hw') {
            theme = {
              label: '📚 과제',
              desc: '미제출 과제 문항을 학습합니다.',
              bg: 'bg-gradient-to-br from-orange-200 to-orange-50',
              badge: 'bg-white/60 text-orange-900 border border-orange-200',
              btnBg: 'bg-white hover:bg-orange-50',
              btnText: 'text-orange-700',
              textColor: 'text-slate-600',
              accent: 'text-orange-800',
            };
          } else {
            theme = {
              label: '🖨️ 오답',
              desc: '틀린 문제들만 모아 다시 풉니다.',
              bg: 'bg-gradient-to-br from-emerald-200 to-emerald-50',
              badge: 'bg-white/60 text-emerald-900 border border-emerald-200',
              btnBg: 'bg-white hover:bg-emerald-50',
              btnText: 'text-emerald-700',
              textColor: 'text-slate-600',
              accent: 'text-emerald-800',
            };
          }

          const badgeLabel =
            typeKey === 'print'
              ? '통합'
              : typeKey === 'exam'
              ? `남은 평가 ${pendingStacks}건`
              : `남은 과제 ${pendingStacks}건`;

          return (
            <div
              key={cardKey}
              className={`w-full h-full min-h-[240px] ${theme.bg} rounded-[2rem] p-7 md:p-8 shadow-xl relative overflow-hidden group flex flex-col justify-between transition-all duration-300 ${
                isLocked ? 'grayscale opacity-60 bg-slate-200' : ''
              }`}
            >
              {isLocked && <div className="absolute inset-0 bg-white/40 z-0"></div>}
              {isBoxDone && (
                <span className="absolute top-6 right-6 bg-white/90 text-slate-800 text-sm md:text-base font-bold px-4 py-2 rounded-full shadow-md z-20 border border-slate-100">
                  ✅ 모두 완료됨
                </span>
              )}

              <div className="relative z-10 shrink-0">
                <div className="flex flex-wrap items-center gap-2.5 mb-3 pr-[120px] md:pr-[200px]">
                  <span
                    className={`text-sm md:text-base font-bold ${
                      isLocked ? 'bg-white/60 text-slate-500 shadow-sm' : theme.badge
                    } px-4 py-2 rounded-xl shadow-sm flex items-center`}
                  >
                    {isLocked ? '🔒 잠김' : theme.label}
                  </span>
                  {pendingStacks > 1 && !isBoxDone && !isLocked && !isSelectedItemWaiting && (
                    <span className="text-sm font-bold bg-white/60 text-slate-700 px-3 py-1.5 rounded-lg shadow-sm border border-white">
                      {badgeLabel}
                    </span>
                  )}
                </div>

                <div className="absolute top-0 right-0 flex flex-col items-end gap-2 z-20 w-auto max-w-[55%] md:max-w-[280px]">
                  <div className="flex items-center gap-2">
                    {isSelectedItemWaiting && initialScore !== null && (
                      <span className="text-sm md:text-base font-bold text-slate-700 bg-white/60 px-3.5 py-1.5 rounded-lg whitespace-nowrap shadow-sm border border-white/50">
                        가채점: {initialScore}점
                      </span>
                    )}
                    {!isBoxDone && !isSelectedItemWaiting && qCount > 0 && (
                      <span
                        className={`text-sm md:text-base font-bold ${
                          isLocked ? 'text-slate-500 bg-white/50' : 'text-slate-700 bg-white/60'
                        } px-3.5 py-1.5 rounded-lg whitespace-nowrap shadow-sm border border-white/50`}
                      >
                        남은 문제: {selectedItem.remain || qCount}
                      </span>
                    )}
                  </div>
                  {hasMultiple && !isBoxDone && !isLocked && !isSelectedItemWaiting && (
                    <select
                      value={selectedIdx}
                      onChange={(e) =>
                        setPreviewSelectedTaskIdx((prev) => ({
                          ...prev,
                          [cardKey]: Number(e.target.value),
                        }))
                      }
                      className="max-w-full w-[230px] text-xs md:text-sm font-bold bg-white/60 text-slate-800 border border-white/50 rounded-xl px-3 py-2 outline-none cursor-pointer truncate appearance-none hover:bg-white/80 transition-colors shadow-sm"
                      style={{
                        backgroundImage: `url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%23475569%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E")`,
                        backgroundRepeat: 'no-repeat',
                        backgroundPosition: 'right 12px top 50%',
                        backgroundSize: '10px auto',
                      }}
                    >
                      {items.map((item: any, idx: number) => (
                        <option key={idx} value={idx} className="text-slate-800 bg-white">
                          {item.title} (남은 {item.remain}문제)
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <h3
                  className={`text-[24px] md:text-[30px] font-bold mb-1.5 leading-tight ${
                    isLocked ? 'text-slate-400' : 'text-slate-800'
                  } pr-[80px] md:pr-[120px]`}
                >
                  {isSelectedItemWaiting || isSelectedItemFixing
                    ? ''
                    : theme.label.replace(/[^가-힣 ]/g, '').trim() + ' 클리닉'}
                  {isSelectedItemWaiting ? '채점 결과 확인 중' : ''}
                  {isSelectedItemFixing && !isSelectedItem100 ? '시험지 오답 고치기' : ''}
                  {isSelectedItem100 ? (initialScore === 100 ? '모든 문제를 맞췄습니다!' : '모든 오답 정정을 마쳤습니다!') : ''}
                </h3>

                <p
                  className={`text-sm md:text-base font-medium mt-0 mb-1.5 leading-snug ${
                    isLocked ? 'text-slate-400' : theme.textColor
                  } pr-[60px] md:pr-[10px]`}
                >
                  {isLocked
                    ? '첫 번째 학습을 먼저 제출해주세요.'
                    : isSelectedItem100
                    ? '선택하신 학습에 더 이상 정정할 오답이 없습니다!'
                    : theme.desc}
                </p>
              </div>

              <div className="relative z-10 flex flex-1 min-h-0 items-stretch justify-between gap-4 mt-3">
                <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar flex flex-col justify-start pb-1">
                  {!isBoxDone && titleArray.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      {titleArray.slice(0, 4).map((t: string, idx: number) => (
                        <div
                          key={idx}
                          className={`text-base md:text-lg font-bold ${
                            isLocked ? 'text-slate-400' : theme.accent
                          } truncate flex items-center gap-2.5`}
                          title={t}
                        >
                          <span className="w-2 h-2 rounded-full bg-current opacity-70 shrink-0"></span>
                          <span className="truncate text-slate-700">{t}</span>
                        </div>
                      ))}
                      {titleArray.length > 4 && (
                        <div
                          className={`text-xs md:text-sm font-bold ${
                            isLocked ? 'text-slate-300' : theme.accent
                          } pl-5 mt-0.5`}
                        >
                          ...외 {titleArray.length - 4}개의 학습 대기 중
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="shrink-0 self-end flex flex-col items-end gap-2.5">
                  {isBoxDone ? (
                    <button
                      disabled
                      className="bg-white/70 text-slate-500 font-bold px-6 py-3 text-base md:text-lg rounded-2xl shadow-sm opacity-90 cursor-not-allowed"
                    >
                      학습 전체 완료
                    </button>
                  ) : isSelectedItem100 ? (
                    <button
                      disabled
                      className="bg-white/70 text-slate-500 font-bold px-6 py-3 text-base md:text-lg rounded-2xl shadow-sm opacity-90 cursor-not-allowed"
                    >
                      {initialScore === 100 ? '💯 정답 완료' : '✅ 정정 완료'}
                    </button>
                  ) : isSelectedItemWaiting ? (
                    <button
                      disabled
                      className="bg-white/60 text-slate-500 font-bold px-6 py-3 text-base md:text-lg rounded-2xl shadow-sm cursor-not-allowed flex items-center gap-2"
                    >
                      <span>🔒</span> 확인 대기
                    </button>
                  ) : isLocked ? (
                    <button
                      disabled
                      className="bg-white/50 text-slate-400 font-bold px-6 py-3 text-base md:text-lg rounded-2xl shadow-sm cursor-not-allowed flex items-center gap-2 border border-white"
                    >
                      <span>🔒</span> 잠김
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled
                      className={`${theme.btnBg} ${theme.btnText} font-bold px-6 py-3 text-base md:text-lg rounded-2xl shadow-md border border-white/50 cursor-default`}
                    >
                      {isSelectedItemFixing ? '오답 정정 시작하기' : '학습하기'}
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        };

        const renderPreviewOverdueCard = (className: string) => {
          const typeKey = 'overdue';
          const clsState = previewModal.blockStates?.[className] || {};
          const clsProg = previewModal.hwProgress?.[className] || {};
          const items = clsProg.overdueList || [];
          const cardKey = `${className}-${typeKey}`;
          const selectedIdx = previewSelectedTaskIdx[cardKey] || 0;
          const selectedItem = items[selectedIdx] || items[0] || {};
          const hasMultiple = items.length > 1;

          const isBoxDone = items.length === 0 || clsState.overdue === '최종완료';
          const isExamClearedToProceed =
            clsState.exam === '최종완료' ||
            clsProg.hasAnyExamClearedToday ||
            (clsProg.examList?.length || 0) === 0;
          const isLocked = !isBoxDone && !isExamClearedToProceed;

          const qCount = clsProg.overdueQCount || 0;
          const titleArray = items.map((it: any) => it.title);
          const pendingStacks = items.length;

          const theme = {
            label: '⏰ 미완료 과제',
            desc: '다음 수업 전까지 끝내지 못해 밀린 과제입니다.',
            bg: 'bg-gradient-to-br from-rose-200 to-rose-50',
            badge: 'bg-white/60 text-rose-900 border border-rose-200',
            btnBg: 'bg-white hover:bg-rose-50',
            btnText: 'text-rose-700',
            textColor: 'text-slate-600',
            accent: 'text-rose-800',
          };

          return (
            <div
              key={cardKey}
              className={`w-full h-full min-h-[240px] ${theme.bg} rounded-[2rem] p-7 md:p-8 shadow-xl relative overflow-hidden group flex flex-col justify-between transition-all duration-300 ${
                isLocked ? 'grayscale opacity-60 bg-slate-200' : ''
              }`}
            >
              {isLocked && <div className="absolute inset-0 bg-white/40 z-0"></div>}
              {isBoxDone && (
                <span className="absolute top-6 right-6 bg-white/90 text-slate-800 text-sm md:text-base font-bold px-4 py-2 rounded-full shadow-md z-20 border border-slate-100">
                  ✅ 밀린 과제 없음
                </span>
              )}

              <div className="relative z-10 shrink-0">
                <div className="flex flex-wrap items-center gap-2.5 mb-3 pr-[120px] md:pr-[200px]">
                  <span
                    className={`text-sm md:text-base font-bold ${
                      isLocked ? 'bg-white/60 text-slate-500 shadow-sm' : theme.badge
                    } px-4 py-2 rounded-xl shadow-sm flex items-center`}
                  >
                    {isLocked ? '🔒 잠김' : theme.label}
                  </span>
                  {pendingStacks > 1 && !isBoxDone && !isLocked && (
                    <span className="text-sm font-bold bg-white/60 text-slate-700 px-3 py-1.5 rounded-lg shadow-sm border border-white">
                      밀린 과제 {pendingStacks}건
                    </span>
                  )}
                </div>

                <div className="absolute top-0 right-0 flex flex-col items-end gap-2 z-20 w-auto max-w-[55%] md:max-w-[280px]">
                  {!isBoxDone && qCount > 0 && (
                    <span
                      className={`text-sm md:text-base font-bold ${
                        isLocked ? 'text-slate-500 bg-white/50' : 'text-slate-700 bg-white/60'
                      } px-3.5 py-1.5 rounded-lg whitespace-nowrap shadow-sm border border-white/50`}
                    >
                      남은 문제: {selectedItem.remain || qCount}
                    </span>
                  )}
                  {hasMultiple && !isBoxDone && !isLocked && (
                    <select
                      value={selectedIdx}
                      onChange={(e) =>
                        setPreviewSelectedTaskIdx((prev) => ({
                          ...prev,
                          [cardKey]: Number(e.target.value),
                        }))
                      }
                      className="max-w-full w-[230px] text-xs md:text-sm font-bold bg-white/60 text-slate-800 border border-white/50 rounded-xl px-3 py-2 outline-none cursor-pointer truncate appearance-none hover:bg-white/80 transition-colors shadow-sm"
                      style={{
                        backgroundImage: `url("data:image/svg+xml;charset=US-ASCII,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22292.4%22%20height%3D%22292.4%22%3E%3Cpath%20fill%3D%22%23475569%22%20d%3D%22M287%2069.4a17.6%2017.6%200%200%200-13-5.4H18.4c-5%200-9.3%201.8-12.9%205.4A17.6%2017.6%200%200%200%200%2082.2c0%205%201.8%209.3%205.4%2012.9l128%20127.9c3.6%203.6%207.8%205.4%2012.8%205.4s9.2-1.8%2012.8-5.4L287%2095c3.5-3.5%205.4-7.8%205.4-12.8%200-5-1.9-9.2-5.5-12.8z%22%2F%3E%3C%2Fsvg%3E")`,
                        backgroundRepeat: 'no-repeat',
                        backgroundPosition: 'right 12px top 50%',
                        backgroundSize: '10px auto',
                      }}
                    >
                      {items.map((item: any, idx: number) => (
                        <option key={idx} value={idx} className="text-slate-800 bg-white">
                          {item.title} (남은 {item.remain}문제)
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <h3
                  className={`text-[24px] md:text-[30px] font-bold mb-1.5 leading-tight ${
                    isLocked ? 'text-slate-400' : 'text-slate-800'
                  } pr-[80px] md:pr-[120px]`}
                >
                  미완료 과제 클리닉
                </h3>
                <p
                  className={`text-sm md:text-base font-medium mt-0 mb-1.5 leading-snug ${
                    isLocked ? 'text-slate-400' : theme.textColor
                  } pr-[60px] md:pr-[10px]`}
                >
                  {isLocked ? '첫 번째 학습을 먼저 제출해주세요.' : theme.desc}
                </p>
              </div>

              <div className="relative z-10 flex flex-1 min-h-0 items-stretch justify-between gap-4 mt-3">
                <div className="flex-1 min-h-0 overflow-y-auto no-scrollbar flex flex-col justify-start pb-1">
                  {!isBoxDone && titleArray.length > 0 && (
                    <div className="flex flex-col gap-1.5">
                      {titleArray.slice(0, 4).map((t: string, idx: number) => (
                        <div
                          key={idx}
                          className={`text-base md:text-lg font-bold ${
                            isLocked ? 'text-slate-400' : theme.accent
                          } truncate flex items-center gap-2.5`}
                          title={t}
                        >
                          <span className="w-2 h-2 rounded-full bg-current opacity-70 shrink-0"></span>
                          <span className="truncate text-slate-700">{t}</span>
                        </div>
                      ))}
                      {titleArray.length > 4 && (
                        <div
                          className={`text-xs md:text-sm font-bold ${
                            isLocked ? 'text-slate-300' : theme.accent
                          } pl-5 mt-0.5`}
                        >
                          ...외 {titleArray.length - 4}개의 학습 대기 중
                        </div>
                      )}
                    </div>
                  )}
                </div>

                <div className="shrink-0 self-end flex flex-col items-end gap-2.5">
                  {isBoxDone ? (
                    <button
                      disabled
                      className="bg-white/70 text-slate-500 font-bold px-6 py-3 text-base md:text-lg rounded-2xl shadow-sm opacity-90 cursor-not-allowed"
                    >
                      밀린 과제 없음
                    </button>
                  ) : isLocked ? (
                    <button
                      disabled
                      className="bg-white/50 text-slate-400 font-bold px-6 py-3 text-base md:text-lg rounded-2xl shadow-sm cursor-not-allowed flex items-center gap-2 border border-white"
                    >
                      <span>🔒</span> 잠김
                    </button>
                  ) : (
                    <button
                      type="button"
                      disabled
                      className={`${theme.btnBg} ${theme.btnText} font-bold px-6 py-3 text-base md:text-lg rounded-2xl shadow-md border border-white/50 cursor-default`}
                    >
                      학습하기
                    </button>
                  )}
                </div>
              </div>
            </div>
          );
        };

        const session = previewModal.clinicSession;
        const isActiveSession = Boolean(session && !session.ended_at);
        const remainingMs = isActiveSession
          ? new Date(session.started_at || 0).getTime() +
            (session.duration_ms || 60 * 60 * 1000) -
            Date.now()
          : 0;
        const totalSec = Math.max(0, Math.floor(remainingMs / 1000));
        const hours = Math.floor(totalSec / 3600);
        const mins = Math.floor((totalSec % 3600) / 60);
        const secs = totalSec % 60;
        const timeStr = `${hours}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
        const isUrgent = isActiveSession && remainingMs <= 5 * 60 * 1000;
        const isPortalAway = Boolean(session?.away_since);
        const isPortalCalling = Boolean(
          session?.active_calls?.['general'] && !session?.active_calls?.['general']?.verdict
        );

        return (
          <div className="fixed inset-0 z-[100] flex justify-center items-center bg-slate-900/60 backdrop-blur-sm animate-[fadeIn_0.2s_ease-out] p-4">
            <div className="bg-slate-50 w-full max-w-[1400px] max-h-[94vh] rounded-3xl shadow-2xl flex flex-col overflow-hidden border border-slate-200 font-['Pretendard']">
              {/* 관리자용 상단 안내 헤더 */}
              <div className="flex justify-between items-center px-6 py-3.5 bg-slate-900 text-white shrink-0">
                <div className="flex items-center gap-3">
                  <span className="text-lg">👀</span>
                  <span className="font-bold text-sm md:text-base">
                    <span className="text-sky-300">{previewModal.studentName}</span> 학생 포털 실시간 미리보기
                  </span>
                  <span className="text-xs font-bold bg-slate-800 text-slate-300 px-3 py-1 rounded-full border border-slate-700">
                    실제 학생 포털(/student/portal)과 동일한 로직·디자인
                  </span>
                </div>
                <button
                  onClick={() => setPreviewModal(null)}
                  className="text-slate-300 hover:text-white transition-colors bg-slate-800 hover:bg-slate-700 px-3.5 py-1.5 rounded-full text-xs font-bold flex items-center gap-1.5"
                >
                  <span>미리보기 닫기</span>
                  <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"></path>
                  </svg>
                </button>
              </div>

              {/* 실제 학생 포털 상단 네비게이션 바 */}
              <nav className="bg-white px-6 md:px-8 py-3.5 flex flex-wrap justify-between items-center border-b border-slate-200 shrink-0 gap-4">
                <div className="flex items-center gap-6">
                  <img
                    src="https://kfwlmbwornivkrvoeqdh.supabase.co/storage/v1/object/public/system_images/logica_logo.png"
                    alt="Logica"
                    className="h-8 md:h-10 object-contain"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-3 md:gap-4">
                  {isActiveSession && (
                    <div
                      className={`flex items-center gap-2 border rounded-full px-4 py-1.5 shadow-sm ${
                        isUrgent
                          ? 'bg-rose-100 border-rose-300 animate-pulse'
                          : 'bg-indigo-50 border-indigo-200'
                      }`}
                    >
                      <span className="text-indigo-500 text-base">🕐</span>
                      <span className="text-xs md:text-sm font-bold text-indigo-600 opacity-80">
                        남은 시간
                      </span>
                      <span className="text-lg md:text-xl font-bold text-indigo-600 tracking-wider">
                        {remainingMs <= 0 ? '종료' : timeStr}
                      </span>
                    </div>
                  )}
                  {isActiveSession && (
                    <span
                      className={`text-xs md:text-sm font-bold rounded-full px-4 py-2 border shadow-sm ${
                        isPortalAway
                          ? 'bg-amber-400 border-amber-400 text-amber-950'
                          : 'bg-white border-slate-200 text-slate-600'
                      }`}
                    >
                      {isPortalAway ? '↩️ 자리 복귀' : '🚶 화장실 다녀오기'}
                    </span>
                  )}
                  {isActiveSession && (
                    <span
                      className={`text-xs md:text-sm font-bold rounded-full px-4 py-2 border shadow-sm ${
                        isPortalCalling
                          ? 'bg-rose-500 border-rose-500 text-white animate-pulse'
                          : 'bg-white border-slate-200 text-slate-600'
                      }`}
                    >
                      {isPortalCalling ? '🚨 부르기 취소' : '🙋 선생님 부르기'}
                    </span>
                  )}

                  <div className="flex items-center gap-2 bg-amber-50 border border-amber-200 rounded-full px-4 py-2 shadow-sm">
                    <span className="text-xs md:text-sm font-bold text-amber-700">나의 포인트</span>
                    <span className="text-amber-500 text-base md:text-lg font-bold">
                      {(previewModal.points || 0).toLocaleString()} P
                    </span>
                  </div>
                  <div className="w-px h-7 bg-slate-200 mx-1 hidden sm:block"></div>
                  <div className="flex items-center gap-3">
                    <div className="text-right">
                      <p className="text-sm md:text-base font-bold text-slate-800">
                        {previewModal.studentName} 학생
                      </p>
                      <p className="text-xs font-bold text-emerald-500 mt-0.5">
                        {previewModal.classes.join(', ')}
                      </p>
                    </div>
                    <div className="w-10 h-10 md:w-11 md:h-11 rounded-full bg-indigo-200 text-indigo-800 flex items-center justify-center text-xl shadow-sm border border-indigo-300">
                      👦🏻
                    </div>
                    {session?.end_request_status === 'pending' ? (
                      <span className="text-xs md:text-sm font-bold text-amber-700 bg-amber-100 border border-amber-300 rounded-full px-4 py-2.5 animate-pulse shadow-sm">
                        ⏳ 끝내기 취소
                      </span>
                    ) : (
                      <span className="text-xs md:text-sm font-bold text-white bg-slate-700 border border-slate-600 rounded-full px-5 py-2.5 shadow-md flex items-center gap-1.5">
                        👋 오늘 공부 끝내기
                      </span>
                    )}
                  </div>
                </div>
              </nav>

              {/* 실제 학생 포털 메인 클리닉 영역 */}
              <main className="w-full max-w-[1600px] mx-auto p-6 lg:p-10 flex-1 flex flex-col min-h-0 overflow-y-auto">
                <section className="flex flex-col flex-1 min-h-0">
                  <div className="flex flex-wrap items-center gap-4 mb-6 shrink-0">
                    <h2 className="text-2xl md:text-[34px] font-bold text-slate-800 flex items-center gap-3">
                      🚀 오늘의 학습 클리닉
                    </h2>
                    {previewModal.classes.length > 1 &&
                      previewModal.classes.map((cls) => {
                        const clsProg = previewModal.hwProgress?.[cls] || {};
                        let totalPending =
                          (clsProg.examPendingCount || 0) +
                          (clsProg.hwPendingCount || 0) +
                          (clsProg.printPendingCount || 0) +
                          (clsProg.overduePendingCount || 0);

                        if (
                          clsProg.examStatus === '채점확정' &&
                          (clsProg.examInitialScore === 100 || (clsProg.examQCount || 0) <= 0)
                        ) {
                          totalPending = Math.max(0, totalPending - 1);
                        }

                        return (
                          <button
                            key={cls}
                            type="button"
                            onClick={() => setPreviewSelectedClass(cls)}
                            className={`relative text-sm md:text-lg font-bold px-5 py-2 rounded-full shadow-sm transition-colors inline-flex items-center gap-2 ${
                              activeClass === cls
                                ? 'bg-indigo-400 text-white border-transparent'
                                : 'bg-white border border-slate-200 text-slate-500 hover:bg-slate-50'
                            }`}
                          >
                            <span>🏫</span>
                            {cls}
                            {totalPending > 0 && (
                              <span className="absolute -top-2 -right-2 flex h-6 w-6 items-center justify-center rounded-full bg-rose-400 text-xs font-bold text-white shadow-sm ring-2 ring-white">
                                {totalPending > 99 ? '99+' : totalPending}
                              </span>
                            )}
                          </button>
                        );
                      })}
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 grid-rows-2 gap-6 lg:gap-8 flex-1 min-h-0">
                    {renderPreviewCard('exam', 1, activeClass)}
                    {renderPreviewCard('hw', 2, activeClass)}
                    {renderPreviewOverdueCard(activeClass)}
                    {renderPreviewCard('print', 3, activeClass)}
                  </div>
                </section>
              </main>
            </div>
          </div>
        );
      })()}

      {/* 🌟 [신규] 개별 오답 목록 관리 모달 UI */}
      {rawIncManageModal?.isOpen && (
        <div className="fixed inset-0 z-[110] flex justify-center items-center bg-slate-900/60 backdrop-blur-sm animate-[fadeIn_0.2s_ease-out] p-4">
          <div className="bg-white w-[700px] max-h-[85vh] rounded-3xl shadow-2xl flex flex-col overflow-hidden">
            <div className="flex justify-between items-center px-6 py-5 border-b border-slate-200 bg-rose-50 shrink-0">
              <h2 className="text-lg font-bold text-rose-800 flex items-center gap-2">
                <span className="text-xl">✂️</span>
                {rawIncManageModal.studentName} 학생 - {rawIncManageModal.month}월 누적 오답 개별 관리
              </h2>
              <button onClick={() => setRawIncManageModal(null)} className="text-slate-400 hover:text-rose-600 transition-colors bg-white p-2 rounded-full shadow-sm">
                <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"></path></svg>
              </button>
            </div>

            <div className="p-6 overflow-y-auto bg-slate-50 flex-1">
              {rawIncManageModal.records.length === 0 ? (
                 <div className="text-center py-20 text-slate-400 font-bold">이 달의 남은 미해결 오답이 없습니다.</div>
              ) : (
                 <div className="space-y-2">
                   {rawIncManageModal.records.map((r, i) => (
                      <div key={r.record_id} className="bg-white border border-slate-200 rounded-xl p-3 flex items-center justify-between shadow-sm">
                        <div className="flex items-center gap-3">
                           <span className="text-xs font-bold text-slate-400">{i + 1}</span>
                           <div className="flex flex-col">
                              <span className="text-sm font-bold text-slate-700">{formatDateLabel(r.created_at)} 발생</span>
                              <span className="text-xs font-bold text-slate-500 mt-0.5">출처: {r.source_type || '알 수 없음'}</span>
                           </div>
                        </div>
                        <div className="flex items-center gap-2">
                           <button 
                             onClick={() => handleViewSingleRawInc(r.question_id || r.tq_id)}
                             className="px-3 py-1.5 bg-blue-50 text-blue-600 hover:bg-blue-100 rounded-lg text-xs font-bold transition-colors border border-blue-200"
                           >
                             👁️ 눈으로 확인
                           </button>
                           <button 
                             onClick={() => handleDeleteSingleRawInc(r.record_id)}
                             className="px-3 py-1.5 bg-rose-50 text-rose-600 hover:bg-rose-100 rounded-lg text-xs font-bold transition-colors border border-rose-200"
                           >
                             🗑️ 해결(삭제) 처리
                           </button>
                        </div>
                      </div>
                   ))}
                 </div>
              )}
            </div>
            
            <div className="px-6 py-4 bg-white border-t border-slate-200 text-center">
              <span className="text-xs font-bold text-slate-500">
                 개별 삭제 처리된 문항은 '해결된 오답' 탭으로 이동하며 오답 클리닉에서 영구 제외됩니다.
              </span>
            </div>
          </div>
        </div>
      )}

      {/* 🌟 [신규] 개별 문항 눈으로 확인하기 전용 모달 UI */}
      {singleQuestionPreview && (() => {
        // question_db 테이블 스키마에 맞춘 완벽한 이미지/텍스트 파싱
        const qImg = singleQuestionPreview.image_url;
        const qImg2 = singleQuestionPreview.image_2_url;
        const aText = singleQuestionPreview.answer;
        const aImg = singleQuestionPreview.answer_image_url;
        const aImg2 = singleQuestionPreview.answer_image_2_url;
        const expText = singleQuestionPreview.explanation;
        const solText = singleQuestionPreview.solution;
        const qText = singleQuestionPreview.question;
        const qText2 = singleQuestionPreview.question_2;

        return (
          <div className="fixed inset-0 z-[120] flex justify-center items-center bg-slate-900/60 backdrop-blur-sm p-4 animate-[fadeIn_0.2s_ease-out]">
            <div className="bg-white w-[700px] max-h-[85vh] rounded-3xl shadow-2xl flex flex-col overflow-hidden">
              <div className="flex justify-between items-center px-6 py-4 border-b border-slate-200 bg-slate-50 shrink-0">
                <h2 className="text-lg font-bold text-slate-800 flex items-center gap-2">
                  <span className="text-xl">👁️</span> 문항 및 정답 미리보기
                </h2>
                <button onClick={() => setSingleQuestionPreview(null)} className="text-slate-400 hover:text-rose-600 transition-colors bg-white p-2 rounded-full shadow-sm">
                  <svg className="w-5 h-5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"></path></svg>
                </button>
              </div>

              <div className="p-6 overflow-y-auto bg-slate-100 flex-1 flex flex-col gap-6 custom-scrollbar">
                 {/* 문제 영역: question -> image_url -> image_2_url -> question_2 */}
                 <div>
                    <h3 className="text-sm font-bold text-slate-500 mb-2 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-blue-500"></span>문제
                    </h3>
                    {(qText || qImg || qImg2 || qText2) ? (
                      <div className="space-y-3 bg-white p-5 rounded-xl border border-slate-200 shadow-sm">
                        {qText && (
                          <div className="text-slate-700 whitespace-pre-wrap leading-relaxed">
                            {qText}
                          </div>
                        )}
                        {qImg && <img src={qImg} alt="문제1" className="w-full object-contain rounded" />}
                        {qImg2 && <img src={qImg2} alt="문제2" className="w-full object-contain mt-2 border-t border-slate-100 pt-2 rounded" />}
                        {qText2 && (
                          <div className="text-slate-700 whitespace-pre-wrap leading-relaxed pt-2 border-t border-slate-100">
                            {qText2}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div className="w-full h-32 bg-white rounded-xl border border-slate-200 flex items-center justify-center text-slate-400 font-bold text-sm shadow-sm">등록된 문제 데이터가 없습니다.</div>
                    )}
                 </div>

                 {/* 정답 및 해설 영역 */}
                 <div>
                    <h3 className="text-sm font-bold text-slate-500 mb-2 flex items-center gap-1.5">
                      <span className="w-2 h-2 rounded-full bg-emerald-500"></span>정답 및 해설
                    </h3>
                    <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm flex flex-col gap-4">
                        {/* 텍스트 정답 */}
                        {aText && (
                            <div className="text-lg font-bold text-brand bg-blue-50 p-3 rounded-lg text-center border border-blue-100">
                               정답: {aText}
                            </div>
                        )}
                        
                        {/* 이미지 정답 */}
                        {(aImg || aImg2) && (
                          <div className="space-y-2">
                             {aImg && <img src={aImg} alt="정답 이미지" className="w-full object-contain rounded-lg border border-slate-100" />}
                             {aImg2 && <img src={aImg2} alt="정답 이미지 2" className="w-full object-contain rounded-lg border border-slate-100" />}
                          </div>
                        )}

                        {/* 텍스트 풀이 및 해설 */}
                        {(expText || solText) && (
                          <div className="mt-2 text-sm text-slate-700 bg-slate-50 p-4 rounded-lg border border-slate-100 whitespace-pre-wrap leading-relaxed">
                            {solText && <div className="mb-2"><strong className="text-slate-800">풀이:</strong><br/>{solText}</div>}
                            {expText && <div><strong className="text-slate-800">해설:</strong><br/>{expText}</div>}
                          </div>
                        )}

                        {!aText && !aImg && !aImg2 && !expText && !solText && (
                          <div className="text-slate-400 font-bold text-sm text-center py-4">등록된 정답/해설 데이터가 없습니다.</div>
                        )}
                    </div>
                 </div>
              </div>
              
              <div className="px-6 py-4 bg-white border-t border-slate-200 flex justify-end shrink-0">
                <button onClick={() => setSingleQuestionPreview(null)} className="px-6 py-2.5 bg-slate-800 hover:bg-slate-900 text-white font-bold rounded-xl shadow-sm transition-colors">
                   닫기
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {isBulkModalOpen && (
        <div className="fixed inset-0 z-[100] flex justify-center items-center bg-slate-900/60 backdrop-blur-sm animate-[fadeIn_0.2s_ease-out]">
          <div className="bg-white w-[600px] rounded-2xl shadow-2xl flex flex-col overflow-hidden">
            <div className="flex justify-between items-center px-6 py-4 border-b border-slate-200 bg-violet-50 shrink-0">
              <h2 className="text-lg font-bold text-violet-800 flex items-center gap-2">
                <span className="text-xl">🖨️</span>
                [{currentView.className}] 전원 맞춤 오답유사 일괄 생성
              </h2>
              <button disabled={bulkStatus.isRunning} onClick={() => setIsBulkModalOpen(false)} className="text-slate-400 hover:text-slate-600 transition-colors disabled:opacity-30">
                <svg className="w-6 h-6" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M6 18L18 6M6 6l12 12"></path></svg>
              </button>
            </div>

            <div className="p-6 flex flex-col gap-6 bg-white">
              {bulkStatus.isRunning ? (
                <div className="flex flex-col items-center justify-center py-10 gap-4">
                   <div className="text-4xl animate-bounce">🚀</div>
                   <h3 className="text-xl font-bold text-slate-800">일괄 배부 진행 중입니다...</h3>
                   <div className="w-full bg-slate-100 rounded-full h-4 mt-2 overflow-hidden shadow-inner">
                      <div className="bg-violet-500 h-full transition-all duration-300" style={{ width: `${(bulkStatus.current / bulkStatus.total) * 100}%` }}></div>
                   </div>
                   <p className="text-sm font-bold text-slate-500">
                     ({bulkStatus.current} / {bulkStatus.total}) <span className="text-violet-600">{bulkStatus.studentName}</span> 생성 중...
                   </p>
                </div>
              ) : (
                <>
                  <div className="flex flex-col gap-2">
                    <label className="text-sm font-bold text-slate-800">1. 오답 추출 기간 설정</label>
                    <div className="flex items-center gap-3">
                      <input type="date" style={{ colorScheme: 'light' }} value={bulkStartDate} onChange={e => setBulkStartDate(e.target.value)} className="flex-1 px-4 py-3 bg-slate-50 border border-slate-300 rounded-xl font-bold text-slate-700 outline-none focus:border-violet-500" />
                      <span className="text-slate-400 font-bold">~</span>
                      <input type="date" style={{ colorScheme: 'light' }} value={bulkEndDate} onChange={e => setBulkEndDate(e.target.value)} className="flex-1 px-4 py-3 bg-slate-50 border border-slate-300 rounded-xl font-bold text-slate-700 outline-none focus:border-violet-500" />
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 border-t border-slate-200 pt-4 mt-2">
                    <label className="text-sm font-bold text-slate-800">2. 오답 지정 범위 설정</label>
                    <div className="flex flex-wrap gap-4 bg-slate-50 border border-slate-200 rounded-xl p-4 shadow-sm">
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={bulkFilters.exam} onChange={e => setBulkFilters(p => ({...p, exam: e.target.checked}))} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                        <span className="text-[13px] font-bold text-slate-700">주간/중간테스트</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={bulkFilters.homework} onChange={e => setBulkFilters(p => ({...p, homework: e.target.checked}))} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                        <span className="text-[13px] font-bold text-slate-700">과제</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={bulkFilters.overdue} onChange={e => setBulkFilters(p => ({...p, overdue: e.target.checked}))} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                        <span className="text-[13px] font-bold text-slate-700">미완료과제</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={bulkFilters.print} onChange={e => setBulkFilters(p => ({...p, print: e.target.checked}))} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                        <span className="text-[13px] font-bold text-slate-700">오답</span>
                      </label>
                      <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" checked={bulkFilters.similar} onChange={e => setBulkFilters(p => ({...p, similar: e.target.checked}))} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                        <span className="text-[13px] font-bold text-slate-700">오답유사</span>
                      </label>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 border-t border-slate-200 pt-4 mt-2">
                    <label className="text-sm font-bold text-slate-800">3. 생성 옵션 설정</label>
                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-5 text-[14px] font-bold text-slate-600 leading-loose shadow-sm break-keep">
                      해당 기간 오답의 <span className="text-violet-500 font-bold">쌍둥이</span>
                      <select value={bulkTwin} onChange={e => setBulkTwin(Number(e.target.value))} className="border border-slate-300 rounded-md mx-2 p-1.5 outline-none text-slate-800 bg-white focus:border-violet-500 font-bold shadow-sm">
                        {[0, 1, 2, 3].map(n => <option key={n} value={n}>{n}</option>)}
                      </select>개와 <span className="text-violet-500 font-bold">유사</span>
                      <select value={bulkSim} onChange={e => setBulkSim(Number(e.target.value))} className="border border-slate-300 rounded-md mx-2 p-1.5 outline-none text-slate-800 bg-white focus:border-violet-500 font-bold shadow-sm">
                        {[0, 1, 2, 3].map(n => <option key={n} value={n}>{n}</option>)}
                      </select>개로 학습지를 만듭니다. 난이도는
                      <select value={bulkDiff} onChange={e => setBulkDiff(e.target.value)} className="border border-slate-300 rounded-md mx-2 p-1.5 outline-none text-slate-800 bg-white focus:border-violet-500 font-bold shadow-sm">
                        <option value="그대로">그대로</option><option value="더 쉽게">더 쉽게</option><option value="더 어렵게">더 어렵게</option>
                      </select> 출제합니다.
                      
                      <div className="mt-4 pt-4 border-t border-slate-200 flex flex-col gap-3">
                        <label className="flex items-center gap-2 cursor-pointer group w-max">
                          <input type="checkbox" checked={bulkExclude} onChange={e => setBulkExclude(e.target.checked)} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                          <span className="text-[13px] font-bold text-slate-700 group-hover:text-slate-900 transition-colors">기존에 이미 틀렸던 원본 문제는 포함하지 않기</span>
                        </label>

                        <div className="flex items-center gap-6">
                          <label className="flex items-center gap-2 cursor-pointer group w-max">
                            <input type="checkbox" checked={bulkExcludeMain} onChange={e => setBulkExcludeMain(e.target.checked)} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                            <span className="text-[13px] font-bold text-slate-700 group-hover:text-slate-900 transition-colors">주교재 제외</span>
                          </label>
                          <label className="flex items-center gap-2 cursor-pointer group w-max">
                            <input type="checkbox" checked={bulkExcludeWorkbook} onChange={e => setBulkExcludeWorkbook(e.target.checked)} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                            <span className="text-[13px] font-bold text-slate-700 group-hover:text-slate-900 transition-colors">워크북 제외</span>
                          </label>
                        </div>

                        <div className="flex items-center gap-3">
                          <label className="flex items-center gap-2 cursor-pointer group">
                            <input type="checkbox" checked={bulkLimitActive} onChange={(e) => setBulkLimitActive(e.target.checked)} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                            <span className="text-[13px] font-bold text-slate-700 group-hover:text-slate-900 transition-colors">한 유형당 최대 </span>
                          </label>
                          <div className={`flex items-center border rounded shadow-sm overflow-hidden transition-colors ${bulkLimitActive ? 'border-slate-300 bg-white' : 'border-slate-200 bg-slate-50'}`}>
                            <button onClick={() => setBulkLimit(p => Math.max(1, p - 1))} disabled={!bulkLimitActive} className="px-3 py-1.5 text-slate-400 hover:bg-slate-50 border-r border-slate-200 transition-colors font-bold disabled:opacity-40">−</button>
                            <input type="text" value={bulkLimit} readOnly className="w-10 text-center text-[13px] font-bold text-slate-700 outline-none bg-transparent" />
                            <button onClick={() => setBulkLimit(p => p + 1)} disabled={!bulkLimitActive} className="px-3 py-1.5 text-slate-400 hover:bg-slate-50 border-l border-slate-200 transition-colors font-bold disabled:opacity-40">+</button>
                          </div>
                          <span className="text-[13px] font-bold text-slate-700">문제까지만 제한</span>
                        </div>

                        <div className="flex items-center gap-3">
                          <label className="flex items-center gap-2 cursor-pointer group">
                            <input type="checkbox" checked={bulkTotalLimitActive} onChange={(e) => setBulkTotalLimitActive(e.target.checked)} className="w-4 h-4 rounded border-slate-300 accent-violet-500" />
                            <span className="text-[13px] font-bold text-slate-700 group-hover:text-slate-900 transition-colors">학생당 총 출제 문항 수 제한</span>
                          </label>
                          <div className={`flex items-center border rounded shadow-sm overflow-hidden transition-colors ${bulkTotalLimitActive ? 'border-slate-300 bg-white' : 'border-slate-200 bg-slate-50'}`}>
                            <button onClick={() => setBulkTotalLimit(p => Math.max(1, p - 1))} disabled={!bulkTotalLimitActive} className="px-3 py-1.5 text-slate-400 hover:bg-slate-50 border-r border-slate-200 transition-colors font-bold disabled:opacity-40">−</button>
                            <input type="text" value={bulkTotalLimit} readOnly className="w-10 text-center text-[13px] font-bold text-slate-700 outline-none bg-transparent" />
                            <button onClick={() => setBulkTotalLimit(p => p + 1)} disabled={!bulkTotalLimitActive} className="px-3 py-1.5 text-slate-400 hover:bg-slate-50 border-l border-slate-200 transition-colors font-bold disabled:opacity-40">+</button>
                          </div>
                          <span className="text-[13px] font-bold text-slate-700">문제까지만 출제</span>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-col gap-2 border-t border-slate-200 pt-4 mt-2">
                    <label className="flex items-center gap-2 cursor-pointer group w-max">
                      <input 
                        type="checkbox" 
                        checked={isBulkTargetDateActive} 
                        onChange={e => setIsBulkTargetDateActive(e.target.checked)} 
                        className="w-4 h-4 rounded border-slate-300 accent-violet-500 cursor-pointer" 
                      />
                      <span className="text-sm font-bold text-slate-800">
                        4. 클리닉 수행 목표일 지정 <span className="text-xs text-slate-400 font-medium">(선택)</span>
                      </span>
                    </label>
                    <div className={`flex items-center gap-3 transition-opacity ${!isBulkTargetDateActive ? 'opacity-40 pointer-events-none' : ''}`}>
                      <input 
                        type="date" 
                        style={{ colorScheme: 'light' }}
                        value={bulkTargetDate} 
                        onChange={e => setBulkTargetDate(e.target.value)} 
                        disabled={!isBulkTargetDateActive}
                        className="flex-1 px-4 py-3 bg-violet-50 border border-violet-200 rounded-xl font-bold text-violet-700 outline-none focus:border-violet-500 shadow-sm disabled:bg-slate-100 disabled:border-slate-200 disabled:text-slate-400" 
                      />
                      <span className="text-[12px] font-bold text-slate-500 flex-1 pl-2">
                        지정된 날짜가 학생 화면에 표시되어, <br/> 언제 풀어야 하는지 명확히 인지하게 합니다.
                      </span>
                    </div>
                  </div>

                  <div className="flex gap-3 mt-4">
                    <button onClick={() => setIsBulkModalOpen(false)} className="flex-1 py-4 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold rounded-xl transition-colors">취소</button>
                    <button onClick={handleRunBulkPrint} className="flex-1 py-4 bg-violet-500 hover:bg-violet-600 text-white font-bold rounded-xl shadow-md transition-colors">🚀 전원 일괄 배부하기</button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

    </div>
  );
}