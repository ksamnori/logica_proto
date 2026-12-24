// src/app/clinic/viewer/page.tsx
"use client";

import React, { useEffect, useState, useRef, useCallback } from "react";
import { useRouter } from "next/navigation";
import { supabase as supabaseClient } from "@/lib/supabase";
import { setActiveCall, clearActiveCall, setActiveRecheck, setAway, clearAway, checkAndBumpToggleCooldown } from "@/lib/clinicSession";
import { useToggleCooldown, TOGGLE_COOLDOWN_MS } from "@/hooks/useToggleCooldown";
import { getActiveSeatLayout } from "@/app/actions/clinicSeatLayout";
import { spendPoints } from "@/app/actions/shopPoints";
import { BOOK_TYPE_COLORS } from "@/lib/clinicHomework";
import PointBadge from "@/components/clinic/PointBadge";

import { generateIncorrectPrint, finalizeSessionData } from '@/lib/clinicPrintActions';
import { appendToExistingIncorrectPrintAction } from '@/app/actions/clinicActions';
import { isConfidentialExamText, isConfidentialQuestionObj } from '@/lib/confidentialExamGuard';
import { triggerRealtimeQuestionCalibration } from '@/lib/questionRateCalibrationClient';
import { useClinicTimer } from "./hooks/useClinicTimer";
import { useClinicDataFetch } from "./hooks/useClinicDataFetch";
import { useClinicRealtime } from "./hooks/useClinicRealtime";

import { ClinicCanvas, flushActiveClinicCanvas } from "./components/ClinicCanvas";
import { StageScrollBar } from "./components/StageScrollBar";
import { ClinicKeypad } from "./components/ClinicKeypad";
import { ClinicQuestionNav } from "./components/ClinicQuestionNav";
import { QuestionDisplay } from "./components/QuestionDisplay";
import { ViewerModals } from "./components/ViewerModals";
import { HintRevealBox } from "./components/HintRevealBox"; 

import {
  SUPABASE_URL, SUPABASE_ANON_KEY,
  PEN_COLORS, formatMathTextForWeb,
  saveHintState, keypadAnswersMatch, isKeypadEnterable, mcAnswersMatch, isObjectiveQuestion,
  captureCompositeQuestionImage,
  measureStageDimensions,
  STAGE_PADDING_PX,
  STAGE_BOTTOM_PADDING_PX
} from "./utils";

// 대문항(그룹) 기준 균등 배점 + 서브문항((1),(2) 등) 분할 배점 및 TO/RO 부분점수(score_ratio) 계산 유틸리티

/**
 * 소수점 첫째 자리까지 반올림 (예: 97.5 -> 97.5, 100.0 -> 100)
 */
function roundScore(val: number): number {
  const num = Number(val);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 10) / 10;
}

/**
 * 채점 기호(O, TO, RO, X, TX 등)와 문항 배점(assignedScore), 마스터 채점 기준(metaMap)을 바탕으로
 * 획득 점수(newEarned), 정답 여부(isCorrectEq), 적용 비율(ratio)을 계산합니다.
 */
function calcScoreRatio(
  code: string | null | undefined,
  assignedScore: number,
  metaMap?: Record<string, any>,
  isAdmission: boolean = false
): { newEarned: number; isCorrectEq: boolean; ratio: number } {
  if (!code) return { newEarned: 0, isCorrectEq: false, ratio: 0 };
  const c = String(code).trim();
  if (!c) return { newEarned: 0, isCorrectEq: false, ratio: 0 };

  const meta = metaMap?.[c];
  let ratio = 0;
  let isCorrectEq = false;

  if (meta) {
    const rawRatio =
      isAdmission && meta.admission_ratio !== undefined && meta.admission_ratio !== null
        ? meta.admission_ratio
        : meta.score_ratio;
    ratio = parseFloat(rawRatio);
    if (isNaN(ratio)) ratio = 0;
    if (ratio > 1) ratio = ratio / 100;

    if (isAdmission) {
      isCorrectEq = ratio > 0;
    } else {
      isCorrectEq =
        meta.is_correct === true ||
        String(meta.is_correct).toLowerCase() === "true" ||
        ["O", "TO", "RO", "a", "b", "c"].includes(c);
    }
  } else {
    if (["O", "a", "b", "c"].includes(c)) {
      ratio = 1.0;
      isCorrectEq = true;
    } else if (c === "TO" || c === "RO") {
      ratio = isAdmission && c === "TO" ? 1.0 : 0.8;
      isCorrectEq = isAdmission ? ratio > 0 : true;
    } else if (c === "q") {
      ratio = isAdmission ? 0.0 : 0.5;
      isCorrectEq = false;
    } else {
      ratio = 0.0;
      isCorrectEq = false;
    }
  }

  const base = Number(assignedScore) || 0;
  const newEarned = Math.round((base * ratio + Number.EPSILON) * 1000) / 1000;
  return { newEarned, isCorrectEq, ratio };
}

/**
 * layout_settings에서 userMergedTextQuestions 배열을 안전하게 추출합니다.
 */
function extractMergedQuestionGroups(layoutSettings: any): string[][] {
  if (!layoutSettings) return [];
  let s = layoutSettings;
  if (typeof s === "string") {
    try {
      s = JSON.parse(s);
    } catch {
      return [];
    }
  }
  if (Array.isArray(s?.userMergedTextQuestions)) {
    return s.userMergedTextQuestions
      .filter((arr: any) => Array.isArray(arr) && arr.length > 0)
      .map((arr: any[]) => arr.map((id: any) => String(id)));
  }
  return [];
}

/**
 * 시험 문항 목록(items)과 layout_settings(userMergedTextQuestions)를 기반으로
 * 대문항(그룹)당 배점을 먼저 구한 뒤(예: 20대문항이면 대문항당 5점),
 * 그룹 내 서브문항 개수로 나눈 세부 배점(예: 서브문항 2개면 각 2.5점) 맵을 반환합니다.
 */
function buildExamQuestionScoreMap(
  items: { question_id: any; sort_order?: number; assigned_score?: any }[],
  layoutSettings?: any,
  examType?: string,
  totalQuestionsFallback?: number
): {
  scoreByQuestionId: Map<string, number>;
  groupCount: number;
  groups: { id: string; is_merged_text: boolean; items: any[]; groupScore: number; subScore: number }[];
} {
  const mergedArrays = extractMergedQuestionGroups(layoutSettings);
  const customGroupMap = new Map<string, string>();
  const customGroupSizeMap = new Map<string, number>();

  mergedArrays.forEach((arr, idx) => {
    const gId = `custom_group_${idx}`;
    customGroupSizeMap.set(gId, arr.length);
    arr.forEach((qid) => customGroupMap.set(String(qid), gId));
  });

  const scoreByQuestionId = new Map<string, number>();

  if (!items || items.length === 0) {
    const flatCount = totalQuestionsFallback || 1;
    const extraSubItems = mergedArrays.reduce(
      (acc, arr) => acc + Math.max(0, arr.length - 1),
      0
    );
    const groupCount = Math.max(1, flatCount - extraSubItems);
    const baseGroupScore = 100 / groupCount;

    mergedArrays.forEach((arr) => {
      const subScore = baseGroupScore / (arr.length || 1);
      arr.forEach((qid) => scoreByQuestionId.set(String(qid), subScore));
    });

    return { scoreByQuestionId, groupCount, groups: [] };
  }

  const sortedItems = [...items].sort(
    (a, b) => (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0)
  );

  const groupMap = new Map<
    string,
    { id: string; is_merged_text: boolean; items: any[]; groupScore: number; subScore: number }
  >();
  const groups: {
    id: string;
    is_merged_text: boolean;
    items: any[];
    groupScore: number;
    subScore: number;
  }[] = [];

  sortedItems.forEach((item, idx) => {
    const qidStr = String(item.question_id);
    const customGId = customGroupMap.get(qidStr);
    const gId = customGId || `single_${qidStr}_${idx}`;

    if (!groupMap.has(gId)) {
      const newG = {
        id: gId,
        is_merged_text: !!customGId,
        items: [] as any[],
        groupScore: 0,
        subScore: 0,
      };
      groupMap.set(gId, newG);
      groups.push(newG);
    }
    groupMap.get(gId)!.items.push(item);
  });

  const groupCount = groups.length || 1;
  const baseGroupScore = 100 / groupCount;
  const isAdmissionExam = Boolean(
    examType && (examType.includes("입학테스트") || examType.includes("진단평가"))
  );

  groups.forEach((g) => {
    const explicitMax = Math.max(
      ...g.items.map((i: any) => parseFloat(i.assigned_score) || 0)
    );
    const groupMaxScore =
      isAdmissionExam && explicitMax > 0 ? explicitMax : baseGroupScore;
    const subScore = groupMaxScore / (g.items.length || 1);

    g.groupScore = groupMaxScore;
    g.subScore = subScore;

    g.items.forEach((item: any) => {
      scoreByQuestionId.set(String(item.question_id), subScore);
    });
  });

  return { scoreByQuestionId, groupCount, groups };
}


// 공용 싱글톤 supabaseClient 사용 (중복 GoTrue 인스턴스 생성 방지)

export default function ClinicViewer() {
  const router = useRouter();

  const [isStarted, setIsStarted] = useState(false);
  const [studentInfo, setStudentInfo] = useState({ id: '', name: '학생', classes: [] as string[] });
  
  const [params, setParams] = useState({ round: 0, className: '', weekType: 'odd', assignmentId: '', homeworkIdsStr: '', assignmentIdsStr: '', overdue: false, retry: false });
  
  const [points, setPoints] = useState<number | null>(null);
  const [timeIsUp, setTimeIsUp] = useState(false);
  const [currentQIndex, setCurrentQIndex] = useState(0);
  const [bookFilter, setBookFilter] = useState<string | 'all'>('all');

  const [, setUiTrigger] = useState(0);
  const forceUpdate = useCallback(() => setUiTrigger(p => p + 1), []);

  const studentAnswers = useRef<Record<number, string | null>>({});
  const studentDrawings = useRef<Record<number, string>>({});
  const keypadAnswers = useRef<Record<number, string>>({});
  const keypadCursor = useRef<Record<number, number>>({});
  const answerModes = useRef<Record<number, 'keypad' | 'pen'>>({});
  const qBoxStatus = useRef<any>({});
  const callState = useRef<Record<number, boolean>>({});
  const recheckState = useRef<Record<number, 'pending' | null>>({});
  const taHintState = useRef<Record<number, boolean>>({});
  const hintState = useRef<Record<number, any>>({});
  const totalQuestionsInRoundRef = useRef(0);
  const correctSolvedCountRef = useRef(0);
  const examAssignmentTotalsRef = useRef<Record<string, number>>({});
  
  const mySeatRef = useRef<string | null>(null);
  const seatKeysRef = useRef<string[]>([]);
  const clinicSessionStateRef = useRef<any>(null);

  const [editorLocked, setEditorLocked] = useState(false);
  const [recheckToast, setRecheckToast] = useState("");
  const [myAwayActive, setMyAwayActive] = useState(false);
  const [pendingRecheckReview, setPendingRecheckReview] = useState<any[]>([]);
  const [, setSessionInfo] = useState<any>(null);
  const [canvasClearTrigger, setCanvasClearTrigger] = useState(0); 

  const callCooldown = useToggleCooldown(TOGGLE_COOLDOWN_MS);
  const awayCooldown = useToggleCooldown(TOGGLE_COOLDOWN_MS);

  const [callCooldownUntil, setCallCooldownUntil] = useState<number>(0);
  const [remainCallSec, setRemainCallSec] = useState(0);

  const autoLeaveTimerRef = useRef<NodeJS.Timeout | null>(null);
  const timeUpHandledRef = useRef<boolean>(false);
  const sessionEndProcessedRef = useRef<boolean>(false);
  
  const sourceTypeRef = useRef<string>('시험지');

  const [dynamicTimeLimitMin, setDynamicTimeLimitMin] = useState<number>(20);

  useEffect(() => {
    if (callCooldownUntil <= 0) return;
    const tick = () => {
      const remain = Math.ceil((callCooldownUntil - Date.now()) / 1000);
      if (remain <= 0) {
        setRemainCallSec(0);
      } else {
        setRemainCallSec(remain);
      }
    };
    tick(); 
    const interval = setInterval(tick, 1000);
    return () => clearInterval(interval);
  }, [callCooldownUntil]);

  useEffect(() => {
      return () => {
          if (autoLeaveTimerRef.current) clearInterval(autoLeaveTimerRef.current);
      };
  }, []);

  useEffect(() => {
    const sId = localStorage.getItem('logica_student_id');
    const sName = localStorage.getItem('logica_student_name');
    if (!sId || !sName) { alert("로그인 세션이 만료되었습니다."); router.push('/student/login'); return; }
    setStudentInfo(prev => ({ ...prev, id: sId, name: sName }));

    const p = new URLSearchParams(window.location.search);
    const round = parseInt(p.get('round') || '0', 10);
    const className = p.get('class') ? decodeURIComponent(p.get('class')!) : '';
    const weekType = p.get('week') === 'even' ? 'even' : 'odd';
    const assignmentId = p.get('assignment_id') || '';
    const homeworkIdsStr = p.get('homework_ids') || '';
    const assignmentIdsStr = p.get('assignment_ids') || '';
    const overdue = p.get('overdue') === '1';
    const retry = p.get('retry') === 'true';

    if (!round || isNaN(round) || !className) {
      alert('잘못된 접근입니다. 포털에서 다시 시작해주세요.');
      router.push('/student/portal'); return;
    }

    setParams({ round, className, weekType, assignmentId, homeworkIdsStr, assignmentIdsStr, overdue, retry });
    
    initMathJax();
    initSession(sId, round, className);

    const handleUnload = () => untrackPresence();
    window.addEventListener('beforeunload', handleUnload);
    return () => {
      window.removeEventListener('beforeunload', handleUnload);
      untrackPresence();
    };
  }, []);

  const { questions, pendingQCount, globalExamTitle, isTimedRound: fetchedIsTimedRound, fetchQuestions } = useClinicDataFetch({
    supabaseClient, studentInfo, params, forceUpdate,
    refs: { studentAnswers, studentDrawings, keypadAnswers, answerModes, qBoxStatus, totalQuestionsInRoundRef, hintState, correctSolvedCountRef, examAssignmentTotalsRef }
  });

  useEffect(() => {
    if (!studentInfo.id || params.round === 0) return;
    const fetchSourceType = async () => {
      const targetAssignId = questions[0]?.examAssignmentId || params.assignmentId;
      if (targetAssignId) {
        const { data } = await supabaseClient.from('exam_assignment').select('exam_master!inner(exam_type)').eq('assignment_id', targetAssignId).maybeSingle();
        if (data && data.exam_master) {
          const m = Array.isArray(data.exam_master) ? data.exam_master[0] : data.exam_master;
          if (m.exam_type) {
            sourceTypeRef.current = m.exam_type;
          }
        }
      } else if (params.homeworkIdsStr || params.assignmentIdsStr) {
        sourceTypeRef.current = '과제';
      }
    };
    fetchSourceType();
  }, [params, studentInfo.id, questions]);

  const isTimedRound = fetchedIsTimedRound && !params.retry;

  useEffect(() => {
    if (questions.length > 0 && typeof window !== 'undefined' && (window as any).__dynamicTimeLimit) {
        setDynamicTimeLimitMin((window as any).__dynamicTimeLimit / 60);
    }
  }, [questions]);

  const processCorrectAnswerRef = useRef<any>(null);
  const handleTimeUpRef = useRef<any>(null);
  const persistExamAnswersToDBRef = useRef<any>(null);
  const onForceResetRef = useRef<(() => void) | null>(null);
  const roundRemainingSecRef = useRef<number>(0);
  const resetSnapshotRestoredRef = useRef<boolean>(false);
  const getAnswerMode = (idx: number, qItem: any): 'pen' | 'keypad' => {
    const explicit = answerModes.current[idx];
    if (explicit) return explicit;
    if (studentDrawings.current[idx]) return 'pen';
    if (qItem && !isKeypadEnterable(qItem.answer)) return 'pen';
    return 'keypad';
  };

  const { initSession, untrackPresence, sendAction } = useClinicRealtime({
    supabaseClient, studentInfo, params, questions, currentQIndex, isTimedRound,
    mySeatRef, seatKeysRef, clinicSessionStateRef, callState, recheckState, taHintState, qBoxStatus,
    studentAnswers, studentDrawings, keypadAnswers, keypadCursor, correctSolvedCountRef,
    setEditorLocked, setRecheckToast, setMyAwayActive, setPendingRecheckReview, setSessionInfo, setPoints, setCanvasClearTrigger, forceUpdate,
    processCorrectAnswer: (...args) => processCorrectAnswerRef.current(...args),
    handleTimeUp: (...args) => handleTimeUpRef.current(...args),
    persistExamAnswersToDB: () => persistExamAnswersToDBRef.current(),
    onForceReset: () => onForceResetRef.current?.(),
    getAnswerMode, router, callCooldown, awayCooldown
  });

  const penGradeCache = useRef<Record<number, boolean>>({});
  const penGradeMetaCache = useRef<Record<number, any>>({});
  const penGradeInFlight = useRef<Record<number, Promise<void> | undefined>>({});
  const hintRequestInFlightRef = useRef(false);

  const [currentPenWidth, setCurrentPenWidth] = useState(3);
  const [currentPenColor, setCurrentPenColor] = useState(PEN_COLORS[0]);
  const [isEraserMode, setIsEraserMode] = useState(false);
  const [keypadCollapsed, setKeypadCollapsed] = useState(false);
  const [hintPanelExpanded, setHintPanelExpanded] = useState(true);
  
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [isBatchGrading, setIsBatchGrading] = useState(false); 

  const [resultModal, setResultModal] = useState<any>(null);
  const [timeUpModal] = useState(false);
  const [sessionTimeUpModal, setSessionTimeUpModal] = useState(false);
  const [submitConfirmModal, setSubmitConfirmModal] = useState(false);
  const [submitResultModal, setSubmitResultModal] = useState(false);
  const [hintModal, setHintModal] = useState<any>(null);
  const [emptyState, setEmptyState] = useState<any>(null);
  
  const [awaitingReview, setAwaitingReview] = useState(false);
  const awaitingReviewSinceRef = useRef<string | null>(null);
  const [autoLeaveSec, setAutoLeaveSec] = useState(10);
  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [logoutTarget, setLogoutTarget] = useState<'portal' | 'login'>('portal');

  const optionsRef = useRef<HTMLDivElement>(null);
  const stageScrollRef = useRef<HTMLDivElement>(null);
  const mathJaxRef = useRef(false);
  const lastGradingContextRef = useRef<any>(null);

  const { clinicRemainingStr, isClinicUrgent, roundRemainingSec } = useClinicTimer({
    isStarted, isTimedRound, timeIsUp, clinicSessionStateRef, supabaseClient, handleTimeUp: (f, s) => handleTimeUpRef.current(f, s)
  });
  roundRemainingSecRef.current = roundRemainingSec;

  // 🌟 관리자(/supervisor) 강제 좌석 리셋 수신 시: 모든 잠금/프리징 상태를 즉시 해제하고 풀이 스냅샷을 백업한 뒤 안내 메시지 표시
  onForceResetRef.current = () => {
    try {
      flushActiveClinicCanvas();
    } catch {}

    callState.current = {};
    recheckState.current = {};
    setMyAwayActive(false);
    setEditorLocked(false);
    setIsSubmitting(false);
    setIsBatchGrading(false);
    setResultModal(null);
    setHintModal(null);
    setSubmitConfirmModal(false);
    setAwaitingReview(false);
    setCallCooldownUntil(0);
    setRemainCallSec(0);

    try {
      const baseSnap = {
        urlSearch: window.location.search,
        studentId: studentInfo.id,
        savedAt: Date.now(),
        isStarted,
        currentQIndex,
        keypadAnswers: keypadAnswers.current,
        answerModes: answerModes.current,
        qBoxStatus: qBoxStatus.current,
        taHintState: taHintState.current,
        roundRemainingSec: isTimedRound ? roundRemainingSecRef.current : null,
      };
      try {
        sessionStorage.setItem(
          'logica_clinic_viewer_reset_snapshot',
          JSON.stringify({
            ...baseSnap,
            studentAnswers: studentAnswers.current,
            studentDrawings: studentDrawings.current,
          })
        );
      } catch {
        // 필기 이미지 총량이 sessionStorage 용량을 초과하면 현재 문항 필기와 비이미지 답안만 안전하게 백업
        const lightAnswers: Record<number, string | null> = {};
        Object.entries(studentAnswers.current).forEach(([k, v]) => {
          const idx = Number(k);
          if (!v || !String(v).startsWith('data:image') || idx === currentQIndex) {
            lightAnswers[idx] = v;
          }
        });
        const lightDrawings: Record<number, string> = {};
        if (studentDrawings.current[currentQIndex]) {
          lightDrawings[currentQIndex] = studentDrawings.current[currentQIndex];
        }
        try {
          sessionStorage.setItem(
            'logica_clinic_viewer_reset_snapshot',
            JSON.stringify({
              ...baseSnap,
              studentAnswers: lightAnswers,
              studentDrawings: lightDrawings,
            })
          );
        } catch {
          sessionStorage.setItem('logica_clinic_viewer_reset_snapshot', JSON.stringify(baseSnap));
        }
      }
    } catch {}

    setRecheckToast('🔄 관리자가 좌석 상태를 리셋했습니다. 잠시 후 화면을 새로고침합니다...');
    forceUpdate();
  };

  useEffect(() => {
    const myTenantId = localStorage.getItem("logica_tenant_id") || "hq";
    getActiveSeatLayout(myTenantId).then(layout => {
      seatKeysRef.current = layout.seats.map(s => String(s.number));
    });
  }, []);

  useEffect(() => {
    if (bookFilter === 'all') return;
    const cur = questions[currentQIndex];
    if (!cur || cur.bookType !== bookFilter) setBookFilter('all');
  }, [currentQIndex, questions, bookFilter]);

  useEffect(() => {
    if (params.round > 0 && studentInfo.id) {
      fetchQuestions();
    }
  }, [params, studentInfo.id, fetchQuestions]);

  useEffect(() => {
    if (questions.length === 0 || !studentInfo.id || resetSnapshotRestoredRef.current) return;
    resetSnapshotRestoredRef.current = true;

    try {
      const raw = sessionStorage.getItem('logica_clinic_viewer_reset_snapshot');
      if (!raw) return;
      sessionStorage.removeItem('logica_clinic_viewer_reset_snapshot');
      const snap = JSON.parse(raw);
      if (
        !snap ||
        snap.studentId !== studentInfo.id ||
        snap.urlSearch !== window.location.search ||
        Date.now() - Number(snap.savedAt || 0) > 120000
      ) {
        return;
      }

      if (snap.keypadAnswers && typeof snap.keypadAnswers === 'object') {
        Object.entries(snap.keypadAnswers).forEach(([k, v]) => {
          const idx = Number(k);
          if (!isNaN(idx) && typeof v === 'string' && !keypadAnswers.current[idx]) {
            keypadAnswers.current[idx] = v;
          }
        });
      }
      if (snap.studentDrawings && typeof snap.studentDrawings === 'object') {
        Object.entries(snap.studentDrawings).forEach(([k, v]) => {
          const idx = Number(k);
          if (!isNaN(idx) && typeof v === 'string' && !studentDrawings.current[idx]) {
            studentDrawings.current[idx] = v;
          }
        });
      }
      if (snap.studentAnswers && typeof snap.studentAnswers === 'object') {
        Object.entries(snap.studentAnswers).forEach(([k, v]) => {
          const idx = Number(k);
          if (!isNaN(idx) && v != null && !studentAnswers.current[idx]) {
            studentAnswers.current[idx] = String(v);
          }
        });
      }
      if (snap.answerModes && typeof snap.answerModes === 'object') {
        Object.entries(snap.answerModes).forEach(([k, v]) => {
          const idx = Number(k);
          if (!isNaN(idx) && (v === 'pen' || v === 'keypad')) {
            answerModes.current[idx] = v;
          }
        });
      }
      if (snap.taHintState && typeof snap.taHintState === 'object') {
        Object.entries(snap.taHintState).forEach(([k, v]) => {
          const idx = Number(k);
          if (!isNaN(idx) && v) taHintState.current[idx] = true;
        });
      }
      if (typeof snap.roundRemainingSec === 'number' && snap.roundRemainingSec > 0) {
        (window as any).__restoredRoundRemainingSec = snap.roundRemainingSec;
      }
      const safeIdx = Math.max(0, Math.min(Number(snap.currentQIndex) || 0, questions.length - 1));
      setCurrentQIndex(safeIdx);
      if (snap.isStarted) {
        setIsStarted(true);
        setTimeout(() => { (window as any).MathJax?.typesetPromise?.().catch(() => {}); }, 150);
      }
      setRecheckToast('✅ 화면 리셋이 완료되었습니다. 이어서 풀이해주세요!');
      setTimeout(() => setRecheckToast(""), 3500);
      forceUpdate();
    } catch {}
  }, [questions, studentInfo.id, forceUpdate]);

  useEffect(() => {
    if (questions.length === 0) return;
    const draft = clinicSessionStateRef.current?.draft_progress;
    if (!draft) return;
    if (draft.round !== params.round || draft.className !== params.className || draft.weekType !== params.weekType ||
        draft.assignmentId !== params.assignmentId || draft.homeworkIdsStr !== params.homeworkIdsStr) return;
    const idx = draft.qIndex;
    if (idx < 0 || idx >= questions.length) return;

    const qItem = questions[idx];
    if (draft.mode === 'pen') {
      studentDrawings.current[idx] = draft.answer;
      studentAnswers.current[idx] = draft.answer;
    } else if (isObjectiveQuestion(qItem)) {
      studentAnswers.current[idx] = draft.answer;
    } else {
      keypadAnswers.current[idx] = draft.answer;
    }
    setCurrentQIndex(idx);
    forceUpdate();
  }, [questions, params]);

  // 객관식 보기(Options) 수식 MathJax 렌더링 보장
  useEffect(() => {
    if (!isStarted || !optionsRef.current) return;
    const mj = (window as any).MathJax;
    if (mj && mj.typesetPromise) {
      mj.typesetPromise([optionsRef.current]).catch((err: any) => console.error("MathJax 보기 타이프셋 에러:", err));
    }
  }, [isStarted, currentQIndex, questions]);

  const initMathJax = () => {
    if (!document.getElementById("MathJax-script") && !mathJaxRef.current) {
      mathJaxRef.current = true;
      (window as any).MathJax = { tex: { inlineMath: [["$", "$"], ["\\(", "\\)"]], displayMath: [["$$", "$$"], ["\\[", "\\]"]], processEscapes: true }, chtml: { displayAlign: 'left' } };
      const script = document.createElement("script"); script.id = "MathJax-script"; script.src = "https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-mml-chtml.js"; script.async = true;
      script.onload = () => { (window as any).MathJax?.typesetPromise?.().catch((err: any) => console.error("MathJax 타이프셋 에러:", err)); };
      document.head.appendChild(script);
    }
  };

  const handleClearCanvas = () => {
    delete studentDrawings.current[currentQIndex];
    delete penGradeCache.current[currentQIndex];
    delete penGradeMetaCache.current[currentQIndex];
    studentAnswers.current[currentQIndex] = null;
    setCanvasClearTrigger(p => p + 1);
    forceUpdate();
  };

  const toggleAnswerMode = () => {
    const qCur = questions[currentQIndex];
    const current = getAnswerMode(currentQIndex, qCur);
    const mode = current === 'pen' ? 'keypad' : 'pen';
    if (mode === 'keypad' && !isKeypadEnterable(qCur?.answer)) {
      alert("이 문제는 수식이나 문자가 포함되어 있어 손글씨(펜)로만 답을 작성할 수 있습니다.");
      return;
    }
    answerModes.current[currentQIndex] = mode;
    studentAnswers.current[currentQIndex] = mode === 'pen' ? (studentDrawings.current[currentQIndex] || null) : (keypadAnswers.current[currentQIndex] || null);
    forceUpdate();
  };

  const toggleEraser = () => {
    setIsEraserMode(!isEraserMode);
  };

  const handleCallAction = async () => {
    const now = Date.now();
    if (now < callCooldownUntil) {
      const remainSec = Math.ceil((callCooldownUntil - now) / 1000);
      alert(`장난 호출을 막기 위해 1분의 대기 시간이 있습니다.\n${remainSec}초 후에 다시 눌러주세요!`);
      return;
    }

    if (!callState.current[currentQIndex] && myAwayActive) { 
      alert('자리비움 중에는 호출 불가합니다.'); 
      return; 
    }
    
    const willCall = !callState.current[currentQIndex];
    callState.current[currentQIndex] = willCall;
    forceUpdate();
    
    const qItem = questions[currentQIndex];
    const callPayload = { qNum: currentQIndex + 1, questionText: qItem.questionText, questionText2: qItem.questionText2 || '', imageUrl: qItem.imageUrl, image2Url: qItem.image2Url || '', options: qItem.options, answer: qItem.answer, explanation: qItem.explanation, source: qItem.source };
    sendAction(willCall ? 'call' : 'cancel_call', willCall ? callPayload : { qNum: currentQIndex + 1 });
    
    const sid = clinicSessionStateRef.current?.id;
    if (sid) {
      willCall ? setActiveCall(supabaseClient, sid, currentQIndex + 1, callPayload) : clearActiveCall(supabaseClient, sid, currentQIndex + 1);
    }

    setCallCooldownUntil(Date.now() + 60000);
    setRemainCallSec(60);

    if (willCall) {
      setTimeout(() => {
        alert("선생님을 호출했습니다. 자리에서 잠시만 기다려주세요!");
      }, 100);
    }
  };

  const handleAwayToggle = async () => {
    if (awayCooldown.isActive) return;
    const sid = clinicSessionStateRef.current?.id;
    if (sid) {
      const cooldown = await checkAndBumpToggleCooldown(supabaseClient, sid, 'away');
      awayCooldown.startUntil(new Date(cooldown.cooldownUntil).getTime());
      if (!cooldown.ok) return;
    } else { awayCooldown.start(); }
    
    const next = !myAwayActive;
    setMyAwayActive(next);
    sendAction(next ? 'away' : 'cancel_away');
    if (sid) { next ? setAway(supabaseClient, sid) : clearAway(supabaseClient, sid); }
  };

  const hasActiveCallForGuard = Object.values(callState.current).some(v => v);
  const hasPendingRecheckForGuard = Object.values(recheckState.current).some(v => v === 'pending');
  const isNavigationBlocked = myAwayActive || hasActiveCallForGuard || hasPendingRecheckForGuard || awaitingReview;

  useEffect(() => {
    const handleBeforeUnload = (e: BeforeUnloadEvent) => { 
      if ((window as any).__isForceRefreshing) return;
      if (!isNavigationBlocked) return; 
      e.preventDefault(); 
      e.returnValue = ''; 
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isNavigationBlocked]);

  useEffect(() => {
    if (!isNavigationBlocked) return;
    const blockBack = () => { window.history.pushState(null, '', window.location.href); alert('자리비움/호출/재확인 처리 중에는 화면을 이동할 수 없습니다. 상태 해제 후 다시 시도해주세요.'); };
    window.history.pushState(null, '', window.location.href);
    window.addEventListener('popstate', blockBack);
    return () => window.removeEventListener('popstate', blockBack);
  }, [isNavigationBlocked]);

  useEffect(() => {
    if (!awaitingReview || !studentInfo.id) return;
    let cancelled = false;
    const since = awaitingReviewSinceRef.current;
    const check = async () => {
      const { data } = await supabaseClient.from('exam_assignment')
        .select('assignment_id, created_at, exam_master!inner(exam_type)')
        .eq('student_id', studentInfo.id).eq('exam_master.exam_type', '오답프린트')
        .gt('created_at', since || new Date(0).toISOString()).limit(1);
      if (!cancelled && data && data.length > 0) setAwaitingReview(false);
    };
    check();
    const itv = setInterval(check, 5000);
    const rebroadcast = () => sendAction('submit', { score: correctSolvedCountRef.current });
    rebroadcast();
    const rebroadcastItv = setInterval(rebroadcast, 8000);
    return () => { cancelled = true; clearInterval(itv); clearInterval(rebroadcastItv); };
  }, [awaitingReview, studentInfo.id]);

  const startClinic = () => {
    if (questions.length === 0) return;
    setIsStarted(true);
    
    if (params.retry) {
        const firstWrongIdx = questions.findIndex((_, i) => {
            const st = qBoxStatus.current[i];
            return !st || st === 'wrong_red' || st === 'B' || st === 'X' || st === 'TX';
        });
        if (firstWrongIdx !== -1) {
            setCurrentQIndex(firstWrongIdx);
        } else {
            setEmptyState({ title: '모든 오답을 해결했습니다!', desc: '더 이상 풀 문제가 없습니다. 홈으로 돌아가세요.' });
        }
    } else if (!isTimedRound && questions.length === 0) {
      setEmptyState({ title: '모든 오답을 해결했습니다!', desc: '더 이상 풀 문제가 없습니다. 홈으로 돌아가세요.' });
    }
    setTimeout(() => { if ((window as any).MathJax) (window as any).MathJax.typesetPromise(); }, 100);
  };

  const gradeHandwrittenAnswerWithGemini = async (
    dataUrl: string,
    correct: string,
    qText: string,
    qMeta?: { question_id?: any; tq_id?: any }
  ): Promise<any> => {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 30000);
    const activeStudentId =
      studentInfo.id ||
      (typeof window !== 'undefined' ? localStorage.getItem('logica_student_id') || '' : '');
    try {
      const res = await fetch('/api/clinic-grade', { 
        method: 'POST', 
        headers: { 'Content-Type': 'application/json' }, 
        signal: controller.signal,
        body: JSON.stringify({
          imageDataUrl: dataUrl,
          correct,
          questionText: qText,
          studentId: activeStudentId,
          questionId: qMeta?.question_id ?? null,
          tqId: qMeta?.tq_id ?? null,
        }) 
      });
      const rawText = await res.text();
      let data: any = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        throw new Error(`채점 서버 응답 오류 (${res.status})`);
      }
      if (!res.ok) throw new Error(data?.error || `채점 서버 연결 오류 (${res.status})`);
      return data;
    } catch (err: any) {
      if (err?.name === 'AbortError') {
        throw new Error('채점 응답 시간이 초과되었습니다. 네트워크 상태를 확인 후 다시 시도해주세요.');
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
    }
  };

  const reportTutorOutcome = (qMeta: any, resolutionCode: string) => {
    const qid = qMeta?.question_id;
    const activeStudentId =
      studentInfo.id ||
      (typeof window !== 'undefined' ? localStorage.getItem('logica_student_id') || '' : '');
    if (!qid || !activeStudentId || !['RO', 'TO', 'TX', 'TC'].includes(resolutionCode)) return;
    void fetch('/api/clinic-hint', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        studentId: activeStudentId,
        questionId: qid,
        resolutionCode,
      }),
    }).catch(() => {});
  };

  const generateAiHint = async (
    qText: string,
    qMeta?: { question_id?: any; tq_id?: any },
    wrongAns?: string | null,
    hintStage: number = 1,
    fallbackText?: string | null
  ): Promise<string> => {
    const activeStudentId =
      studentInfo.id ||
      (typeof window !== 'undefined' ? localStorage.getItem('logica_student_id') || '' : '');
    const safeWrong =
      wrongAns && !String(wrongAns).startsWith('data:image') ? String(wrongAns).slice(0, 160) : null;
    const genericFallback = fallbackText || '문제의 조건을 다시 한번 꼼꼼히 읽고 식을 세워보세요.';
    try {
      const res = await fetch('/api/clinic-hint', { 
        method: 'POST', 
        headers: { 'Content-Type': 'application/json' }, 
        body: JSON.stringify({
          questionText: qText,
          studentId: activeStudentId,
          questionId: qMeta?.question_id ?? null,
          tqId: qMeta?.tq_id ?? null,
          lastWrongAnswer: safeWrong,
          hintStage,
        }) 
      });
      if (!res.ok) throw new Error('API 오류');
      const data = await res.json();
      return (data.hint || '').trim() || genericFallback;
    } catch (e) { return genericFallback; }
  };

  const ensurePenGraded = useCallback((idx: number): Promise<void> => {
    if (idx === currentQIndex) {
      flushActiveClinicCanvas();
    }
    if (penGradeCache.current[idx] !== undefined) return Promise.resolve();
    if (penGradeInFlight.current[idx]) return penGradeInFlight.current[idx];
    const qItem = questions[idx];
    const isSubj = qItem && !isObjectiveQuestion(qItem);
    const mode = getAnswerMode(idx, qItem);
    const drawing = studentDrawings.current[idx];
    if (!qItem || !isSubj || mode !== 'pen' || !drawing) return Promise.resolve();
    const stageEl = (typeof document !== 'undefined' && idx === currentQIndex) ? document.getElementById('clinic-question-stage') : null;
    const p = captureCompositeQuestionImage(stageEl, drawing)
      .then((compUrl) => gradeHandwrittenAnswerWithGemini(compUrl || drawing, qItem.answer, qItem.questionText, qItem))
      .then((meta: any) => { penGradeCache.current[idx] = !!meta.is_correct; penGradeMetaCache.current[idx] = meta; })
      .catch(() => {})
      .finally(() => { delete penGradeInFlight.current[idx]; });
    penGradeInFlight.current[idx] = p;
    return p;
  }, [questions, currentQIndex]);

  const isQuestionCorrect = useCallback(async (idx: number): Promise<boolean> => {
    const qItem = questions[idx];
    if (!qItem) return false;
    const isSubj = !isObjectiveQuestion(qItem);
    const mode = getAnswerMode(idx, qItem);
    if (isSubj && mode === 'pen') { await ensurePenGraded(idx); return !!penGradeCache.current[idx]; }
    if (isSubj) return keypadAnswersMatch(studentAnswers.current[idx], qItem.answer) || mcAnswersMatch(studentAnswers.current[idx], qItem.answer);
    return mcAnswersMatch(studentAnswers.current[idx], qItem.answer) || keypadAnswersMatch(studentAnswers.current[idx], qItem.answer);
  }, [questions, ensurePenGraded]);

  useEffect(() => {
    if (!isTimedRound || !isStarted) return;
    const leavingIdx = currentQIndex;
    return () => { ensurePenGraded(leavingIdx); };
  }, [currentQIndex, isTimedRound, isStarted, ensurePenGraded]);

  // 🌟 student_answer_exam_assignment_id_fkey (23503) 외래키 위반 방지 헬퍼:
  // 1) URL의 params.assignmentId 대신 실제 로드된 문항의 qItem.examAssignmentId를 우선 사용하고,
  // 2) 풀이 도중 강사의 재출제/삭제 등으로 기존 assignment_id가 exam_assignment에서 사라진 경우
  //    현재 학생에게 새로 배정된 동일 시험지(또는 동일 유형)의 유효한 assignment_id를 자동 탐색하여 교체합니다.
  const resolveValidExamAssignmentId = async (preferredId?: string | number | null): Promise<string | null> => {
    const rawCandidate = preferredId || questions[0]?.examAssignmentId || params.assignmentId;
    const candidate = rawCandidate ? String(rawCandidate).trim() : '';
    if (!candidate || !studentInfo.id) return null;

    const { data: existing } = await supabaseClient
      .from('exam_assignment')
      .select('assignment_id')
      .eq('assignment_id', candidate)
      .maybeSingle();

    if (existing?.assignment_id) {
      return String(existing.assignment_id);
    }

    const { data: fallbackRows } = await supabaseClient
      .from('exam_assignment')
      .select('assignment_id, status, created_at, exam_master!inner(title, exam_type)')
      .eq('student_id', studentInfo.id)
      .order('created_at', { ascending: false })
      .limit(15);

    const rows = fallbackRows || [];
    const targetTitle = String(globalExamTitle || questions[0]?.source || '').replace(/\s*\([0-9]+분\s*제한\)\s*$/, '').trim();
    const targetType = String(sourceTypeRef.current || '').trim();
    const isActiveStatus = (st: any) => !['채점완료', '완료', '최종완료'].includes(String(st || '').trim());

    let matched = rows.find((r: any) => {
      const m = Array.isArray(r.exam_master) ? r.exam_master[0] : r.exam_master;
      const t = String(m?.title || '').trim();
      return targetTitle && t === targetTitle && (params.retry || isActiveStatus(r.status));
    });

    if (!matched && targetType) {
      matched = rows.find((r: any) => {
        const m = Array.isArray(r.exam_master) ? r.exam_master[0] : r.exam_master;
        const ty = String(m?.exam_type || '').trim();
        return ty === targetType && (params.retry || isActiveStatus(r.status));
      });
    }

    if (matched?.assignment_id) {
      const newAssignId = String(matched.assignment_id);
      questions.forEach((qItem: any) => {
        if (!qItem.examAssignmentId || String(qItem.examAssignmentId) === candidate) {
          qItem.examAssignmentId = newAssignId;
        }
      });
      if (examAssignmentTotalsRef.current[candidate] !== undefined && examAssignmentTotalsRef.current[newAssignId] === undefined) {
        examAssignmentTotalsRef.current[newAssignId] = examAssignmentTotalsRef.current[candidate];
      }
      return newAssignId;
    }

    return null;
  };

  const persistExamAnswersToDB = async (): Promise<number> => {
    flushActiveClinicCanvas();
    const rawAssignId = questions[0]?.examAssignmentId || params.assignmentId;
    if (!isTimedRound || !rawAssignId) return 0;

    const validAssignId = await resolveValidExamAssignmentId(rawAssignId);
    if (validAssignId) {
      await supabaseClient.from('student_answer').delete().eq('exam_assignment_id', validAssignId).eq('student_id', studentInfo.id);
    }

    const inserts: any[] = []; const incUpserts: any[] = []; let totalScore = 0;
    for (let idx = 0; idx < questions.length; idx++) {
      const qItem = questions[idx];
      const ans = studentAnswers.current[idx] ? String(studentAnswers.current[idx]).trim() : '미입력';
      const isCorrect = await isQuestionCorrect(idx);
      const score = isCorrect ? (qItem.assigned_score ?? (100 / (totalQuestionsInRoundRef.current || 1))) : 0;
      totalScore += score;

      if (validAssignId) {
        inserts.push({ exam_assignment_id: validAssignId, student_id: studentInfo.id, question_id: qItem.question_id, student_input: ans, is_correct: isCorrect, earned_score: score, grading_code: isCorrect ? 'O' : 'X', grading_status: '대기' });
      }
      const isConfDiag = isConfidentialExamText(sourceTypeRef.current) || isConfidentialExamText(globalExamTitle) || isConfidentialQuestionObj(qItem);
      if (!isCorrect && qItem.question_id && !isConfDiag) { incUpserts.push({ student_id: studentInfo.id, question_id: qItem.question_id, source_type: sourceTypeRef.current, status: ans === '미입력' ? 'B' : 'X', resolved_at: null }); }
    }

    if (validAssignId && inserts.length > 0) await supabaseClient.from('student_answer').insert(inserts);
    if (incUpserts.length > 0) await supabaseClient.from('student_incorrect_record').upsert(incUpserts, { onConflict: 'student_id, question_id' });
    return roundScore(totalScore);
  };
  persistExamAnswersToDBRef.current = persistExamAnswersToDB;

  const saveExamResultsToDB = async () => {
    const rawAssignId = questions[0]?.examAssignmentId || params.assignmentId;
    if (!isTimedRound || !rawAssignId) return;
    const totalScore = await persistExamAnswersToDB();
    const validAssignId = await resolveValidExamAssignmentId(questions[0]?.examAssignmentId || params.assignmentId);
    if (validAssignId) {
      await supabaseClient.from('exam_assignment').update({ status: '제출완료', total_score: totalScore }).eq('assignment_id', validAssignId);
    }
    if (clinicSessionStateRef.current?.id) {
      await supabaseClient.from('clinic_session_state').update({ last_seen_at: new Date().toISOString() }).eq('id', clinicSessionStateRef.current.id);
    }
    sendAction('submit', { score: totalScore });
  };

  const processSessionEnd = async () => {
    if (sessionEndProcessedRef.current) return;
    sessionEndProcessedRef.current = true;
    try {
        const incorrectQIds: number[] = []; const unansweredQIds: number[] = []; const statusMap: Record<number, string> = {};
        let corrects = 0;

        questions.forEach((qItem, i) => {
            const status = qBoxStatus.current[i];
            const isResolved = status === 'correct_blue' || status === 'correct_yellow' || status === 'retry_yellow' || status === 'O' || status === 'TO' || status === 'RO';

            if (isResolved) {
                corrects++;
            } else if (qItem.question_id) {
                const isSubj = !isObjectiveQuestion(qItem);
                const mode = getAnswerMode(i, qItem);
                const ans = isSubj && mode === 'pen' ? studentDrawings.current[i] : studentAnswers.current[i];
                const isBlank = !ans || String(ans).trim() === '' || String(ans).trim() === '미입력';

                if (isBlank) {
                    unansweredQIds.push(qItem.question_id);
                } else {
                    incorrectQIds.push(qItem.question_id);
                    statusMap[qItem.question_id] = 'X';
                }
            }
        });
        correctSolvedCountRef.current = corrects;
        
        const isTestType = !['과제', '과제프린트', '미완료과제', '오답프린트', '오답'].includes(sourceTypeRef.current);
        const finalIncorrectQIds = isTestType ? [] : incorrectQIds;

        await finalizeSessionData(supabaseClient, studentInfo, params, globalExamTitle, isTimedRound, finalIncorrectQIds, unansweredQIds, statusMap, questions);
    } catch (err) { console.error('Error during processSessionEnd:', err); }
  };

  const handleTimeUp = async (forceAction?: string, sessionExpired = false) => {
    if (timeUpHandledRef.current) return;
    try { flushActiveClinicCanvas(); } catch {}
    timeUpHandledRef.current = true;
    setTimeIsUp(true); setIsBatchGrading(true);

    const wholeSessionEnd = sessionExpired || forceAction === 'force_checkout' || forceAction === 'force_checkout_by_ta';
    const reviewList: any[] = [];

    try {
      if (isTimedRound) {
          let corrects = 0;
          for (let idx = 0; idx < questions.length; idx++) {
              const currentStatus = qBoxStatus.current[idx];
              if (currentStatus === 'correct_blue' || currentStatus === 'correct_yellow' || currentStatus === 'retry_yellow' || currentStatus === 'O' || currentStatus === 'TO' || currentStatus === 'RO') {
                  corrects++;
                  continue;
              }

              const qItem = questions[idx];
              const isSubj = !isObjectiveQuestion(qItem);
              const mode = getAnswerMode(idx, qItem);
              const ans = isSubj && mode === 'pen' ? studentDrawings.current[idx] : studentAnswers.current[idx];
              const isBlank = !ans || String(ans).trim() === '' || String(ans).trim() === '미입력';

              if (isBlank) {
                  qBoxStatus.current[idx] = 'wrong_red';
              } else {
                  const isCorrect = await isQuestionCorrect(idx);
                  if (isCorrect) {
                      qBoxStatus.current[idx] = 'correct_blue';
                      corrects++;
                  } else {
                      qBoxStatus.current[idx] = 'wrong_red';
                  }
              }
          }
          correctSolvedCountRef.current = corrects;
          forceUpdate(); 
      }

      await processSessionEnd(); 

      setLogoutTarget(wholeSessionEnd ? 'login' : 'portal');
      setPendingRecheckReview(reviewList);
      
      if (isTimedRound) await saveExamResultsToDB();
    } catch (err) {
      console.error('제출/종료 일괄 처리 중 오류:', err);
      setLogoutTarget(wholeSessionEnd ? 'login' : 'portal');
    } finally {
      setIsBatchGrading(false);
    }

    if (forceAction) setSessionTimeUpModal(true);
    else if (isTimedRound) setSubmitResultModal(true);
    else setSessionTimeUpModal(true);

    if (reviewList.length === 0) {
      if (autoLeaveTimerRef.current) {
        clearInterval(autoLeaveTimerRef.current);
        autoLeaveTimerRef.current = null;
      }
      let sec = 10; setAutoLeaveSec(sec);
      const timerId = setInterval(() => { 
          sec--; 
          setAutoLeaveSec(sec); 
          if (sec <= 0) { 
              clearInterval(timerId);
              if (autoLeaveTimerRef.current) {
                clearInterval(autoLeaveTimerRef.current);
                autoLeaveTimerRef.current = null;
              }
              (wholeSessionEnd ? finalizeAndGoToLogin : leaveAndGoHome)(); 
          } 
      }, 1000);
      autoLeaveTimerRef.current = timerId;
    }
  };
  handleTimeUpRef.current = handleTimeUp;

  const appendToExistingIncorrectPrint = async (qItem: any) => {
    if (!qItem.question_id || !studentInfo.id) return;
    if (sourceTypeRef.current === '오답프린트' || sourceTypeRef.current === '오답') return;
    if (isConfidentialExamText(sourceTypeRef.current) || isConfidentialExamText(globalExamTitle) || isConfidentialQuestionObj(qItem)) return;

    try {
      await appendToExistingIncorrectPrintAction(studentInfo.id, qItem.question_id);
    } catch (err) { console.error('오답 프린트 추가 실패:', err); }
  };

  const submitSingleAnswer = async () => {
    const currentStatus = qBoxStatus.current[currentQIndex];
    const isAlreadyCorrect = currentStatus === 'correct_blue' || currentStatus === 'correct_yellow' || currentStatus === 'retry_yellow' || currentStatus === 'O' || currentStatus === 'TO' || currentStatus === 'RO' || currentStatus === 'TC';
    
    if (isSubmitting || timeIsUp || callState.current[currentQIndex] || recheckState.current[currentQIndex] === 'pending' || isAlreadyCorrect) return;
    
    const qItem = questions[currentQIndex];
    const isSubjective = !isObjectiveQuestion(qItem);
    const useAI = isSubjective && getAnswerMode(currentQIndex, qItem) === 'pen';
    // 🌟 제출 직전 캔버스를 0ms 동기 플러시하여 마지막 획(예: 분수 1/2의 분자 '1') 누락 원천 차단
    const flushedDrawing = useAI ? flushActiveClinicCanvas() : null;
    const myAns = useAI
      ? (flushedDrawing || studentDrawings.current[currentQIndex] || studentAnswers.current[currentQIndex])
      : studentAnswers.current[currentQIndex];

    if (!myAns) { alert(useAI ? "답을 먼저 그려주세요!" : "정답을 먼저 입력해주세요!"); return; }

    setIsSubmitting(true);
    try {
      const stageEl = typeof document !== 'undefined' ? document.getElementById('clinic-question-stage') : null;
      const stageDims = useAI
        ? await measureStageDimensions(stageEl, myAns)
        : { stageWidth: 720, stageHeight: 540, cropHeight: 420, stagePadding: STAGE_PADDING_PX };
      const aiCompositeAns = useAI ? ((await captureCompositeQuestionImage(stageEl, myAns, stageDims.cropHeight)) || myAns) : myAns;

      if (useAI && qItem.aiGradable === false) { requestManualGradingDirect(currentQIndex, qItem, myAns, stageDims); return; }

      let isCorrect = false; let gradingMeta: any = null;

      if (useAI) {
        try {
          gradingMeta = await gradeHandwrittenAnswerWithGemini(aiCompositeAns, qItem.answer, qItem.questionText, qItem);
          isCorrect = !!gradingMeta.is_correct;
          penGradeMetaCache.current[currentQIndex] = gradingMeta;
        } catch (err: any) {
          const safeMsg = String(err?.message || '잠시 후 다시 시도해주세요.')
            .replace(/AI\s*/gi, '')
            .replace(/Gemini\s*/gi, '')
            .replace(/제미나이\s*/g, '')
            .trim();
          alert('답안 확인 중 일시적인 문제가 발생했습니다.\n' + (safeMsg || '잠시 후 다시 제출해주세요.'));
          return;
        }
      } else if (isSubjective) { isCorrect = keypadAnswersMatch(myAns, qItem.answer) || mcAnswersMatch(myAns, qItem.answer); } 
      else { isCorrect = mcAnswersMatch(myAns, qItem.answer) || keypadAnswersMatch(myAns, qItem.answer); }

      lastGradingContextRef.current = useAI ? { idx: currentQIndex, uid: qItem.uid, q: qItem, imageDataUrl: myAns, stageDims, gradingMeta } : null;
      const gotTaHint = !!taHintState.current[currentQIndex];

      if (isCorrect) {
        await processCorrectAnswer(qItem, currentQIndex, false);
        setResultModal({ isCorrect: true, note: gotTaHint ? '선생님 힌트를 받아 해결했어요.' : null, canRecheck: false });
      } else if (useAI) {
        if (gotTaHint && qItem.record_id) {
            await supabaseClient.from('student_incorrect_record').update({ status: 'TX' }).eq('record_id', qItem.record_id);
            await appendToExistingIncorrectPrint(qItem);
        }
        const usedAiHintOnPen = !!(hintState.current[currentQIndex] && hintState.current[currentQIndex].revealed);
        if (gotTaHint || usedAiHintOnPen) reportTutorOutcome(qItem, 'TX');
        recheckState.current[currentQIndex] = 'pending';
        const payload = {
          uid: qItem.uid, qNum: currentQIndex + 1,
          questionText: qItem.questionText, questionText2: qItem.questionText2 || '',
          imageUrl: qItem.imageUrl || '', image2Url: qItem.image2Url || '',
          stageWidth: stageDims.stageWidth, stageHeight: stageDims.stageHeight, cropHeight: stageDims.cropHeight, stagePadding: stageDims.stagePadding,
          correctAnswer: qItem.answer,
          imageDataUrl: myAns, recognizedText: gradingMeta?.recognized_text || '', aiExplanation: gradingMeta?.explanation || '', aiConfidence: gradingMeta?.confidence || null, initial: true,
        };
        sendAction('recheck_request', payload);
        const sid = clinicSessionStateRef.current?.id;
        if (sid) setActiveRecheck(supabaseClient, sid, qItem.uid, payload);
        setRecheckToast('✏️ 선생님이 꼼꼼하게 확인하고 있어요. 잠시만 기다려주세요.'); setTimeout(() => setRecheckToast(""), 4000);
        forceUpdate();
      } else {
        qBoxStatus.current[currentQIndex] = 'wrong_red';
        if (qItem.record_id) { await bumpIncorrectRecord(qItem.record_id, gotTaHint ? 'TX' : 'X', false); await appendToExistingIncorrectPrint(qItem); }
        if (!isTimedRound) {
          const rawAssignId = qItem.examAssignmentId || params.assignmentId;
          const assignId = rawAssignId ? await resolveValidExamAssignmentId(rawAssignId) : null;
          
          if (assignId) {
              const gradingCode = gotTaHint ? 'TX' : 'X';
              const { data: existingAns } = await supabaseClient.from('student_answer').select('answer_id, earned_score').eq('exam_assignment_id', assignId).eq('student_id', studentInfo.id).eq('question_id', qItem.question_id).maybeSingle();
              
              const ansPayload: any = { 
                  exam_assignment_id: assignId, 
                  student_id: studentInfo.id, 
                  question_id: qItem.question_id, 
                  student_input: myAns, 
                  is_correct: false, 
                  grading_code: gradingCode, 
                  grading_status: '완료' 
              };
              
              if (params.retry) {
                  ansPayload.earned_score = existingAns?.earned_score || 0; 
              }
              
              if (existingAns) await supabaseClient.from('student_answer').update(ansPayload).eq('answer_id', existingAns.answer_id);
              else await supabaseClient.from('student_answer').insert(ansPayload);
              triggerRealtimeQuestionCalibration({ questionIds: [qItem.question_id], studentIds: [studentInfo.id] });
              
              if (!qItem.record_id && qItem.question_id) { qItem.record_id = await upsertIncorrectRecord(qItem, gradingCode); await appendToExistingIncorrectPrint(qItem); }
          } else if (rawAssignId) {
              const gradingCode = gotTaHint ? 'TX' : 'X';
              if (!qItem.record_id && qItem.question_id) { qItem.record_id = await upsertIncorrectRecord(qItem, gradingCode); await appendToExistingIncorrectPrint(qItem); }
          } else if (qItem.homework_id) {
              const { data: existing } = await supabaseClient.from('student_homework_answer').select('hw_answer_id, wrong_attempts_log').eq('homework_id', qItem.homework_id).eq('student_id', studentInfo.id).eq('tq_id', qItem.tq_id).maybeSingle();
              let wrongLog = existing?.wrong_attempts_log || [];
              if (typeof wrongLog === 'string') try { wrongLog = JSON.parse(wrongLog); } catch(e){ wrongLog=[]; }
              if (!Array.isArray(wrongLog)) wrongLog = [];
              wrongLog.push({ input: myAns, at: new Date().toISOString() });
              const gradingCode = gotTaHint ? 'TX' : 'X';
              const payload = { homework_id: qItem.homework_id, student_id: studentInfo.id, tq_id: qItem.tq_id, student_input: myAns, is_correct: false, grading_code: gradingCode, earned_score: 0, wrong_attempts_log: wrongLog };
              if (existing) await supabaseClient.from('student_homework_answer').update(payload).eq('hw_answer_id', existing.hw_answer_id);
              else await supabaseClient.from('student_homework_answer').insert(payload);
              triggerRealtimeQuestionCalibration({ questionIds: [qItem.question_id], tqIds: [qItem.tq_id], studentIds: [studentInfo.id] });
              if (!qItem.record_id && (qItem.tq_id || qItem.question_id)) { qItem.record_id = await upsertIncorrectRecord(qItem, gradingCode); await appendToExistingIncorrectPrint(qItem); }
          }
        }
        const usedAiHintOnKey = !!(hintState.current[currentQIndex] && hintState.current[currentQIndex].revealed);
        if (gotTaHint || usedAiHintOnKey) reportTutorOutcome(qItem, 'TX');
        setResultModal({ isCorrect: false, note: gotTaHint ? '선생님 힌트를 받았지만 아직 오답이에요. (TX로 기록됨)' : null, canRecheck: false });
      }
    } catch (err: any) {
      console.error('정답 제출 처리 중 오류:', err);
      alert('답안 저장 중 일시적인 오류가 발생했습니다. 다시 시도해주세요.\n' + (err?.message || ''));
    } finally {
      setIsSubmitting(false);
    }
  };

  const requestManualGradingDirect = (idx: number, qItem: any, imageDataUrl: string, stageDims?: { stageWidth: number; stageHeight: number; cropHeight: number; stagePadding?: number }) => {
    recheckState.current[idx] = 'pending';
    const payload = {
      uid: qItem.uid, qNum: idx + 1,
      questionText: qItem.questionText, questionText2: qItem.questionText2 || '',
      imageUrl: qItem.imageUrl || '', image2Url: qItem.image2Url || '',
      stageWidth: stageDims?.stageWidth || 720, stageHeight: stageDims?.stageHeight || 540, cropHeight: stageDims?.cropHeight || 420, stagePadding: stageDims?.stagePadding ?? STAGE_PADDING_PX,
      correctAnswer: qItem.answer, imageDataUrl, recognizedText: '', aiExplanation: '', aiConfidence: null, initial: true
    };
    sendAction('recheck_request', payload);
    const sid = clinicSessionStateRef.current?.id;
    if (sid) setActiveRecheck(supabaseClient, sid, qItem.uid, payload);
    setRecheckToast('✏️ 이 문제는 선생님이 직접 확인해요. 잠시만 기다려주세요.'); setTimeout(() => setRecheckToast(""), 4000);
    forceUpdate();
  };

  const findNextUnresolvedIndex = (fromIdx: number) => {
    const isResolved = (i: number) => {
        const st = qBoxStatus.current[i];
        return st === 'correct_blue' || st === 'correct_yellow' || st === 'retry_yellow' || st === 'O' || st === 'TO' || st === 'RO' || st === 'TC';
    };
    const n = questions.length;
    for (let step = 1; step <= n; step++) { const i = (fromIdx + step) % n; if (!isResolved(i)) return i; }
    return null;
  };

  const processCorrectAnswer = async (qItem: any, idx: number, fromRecheck: boolean, explicitTaCode?: string) => {
    const currentStatus = qBoxStatus.current[idx];
    const isAlreadyCorrect = currentStatus === 'correct_blue' || currentStatus === 'correct_yellow' || currentStatus === 'retry_yellow' || currentStatus === 'O' || currentStatus === 'TO' || currentStatus === 'RO' || currentStatus === 'TC';
    if (isAlreadyCorrect) return; 

    const usedHint = hintState.current[idx] && hintState.current[idx].revealed;
    const helped = taHintState.current[idx] || usedHint;
    const wasWrongBefore = currentStatus === 'wrong_red' || currentStatus === 'X' || currentStatus === 'TX' || currentStatus === 'B';
    const newStatus = explicitTaCode || (helped ? 'TO' : (wasWrongBefore || params.retry ? 'RO' : 'O'));
    if (['RO', 'TO', 'TC'].includes(newStatus)) {
      reportTutorOutcome(qItem, newStatus);
    }
    
    // O, RO, TO, TC 모두 문항 마무리 완료 처리 (resolved_at 기록)
    const resolved = true;

    correctSolvedCountRef.current++;
    qBoxStatus.current[idx] =
      explicitTaCode === 'TC'
        ? 'correct_yellow'
        : wasWrongBefore
          ? 'retry_yellow'
          : helped
            ? 'correct_yellow'
            : 'correct_blue';
    forceUpdate();

    // 조교/강사가 실시간으로 이미 DB(student_answer / student_homework_answer / student_incorrect_record)에 반영한 경우
    // 패드가 RO/TO(점수 인정)로 덮어쓰지 않도록 답안 덮어쓰기를 건너뛰고 완료 상태만 동기화합니다.
    if (!explicitTaCode) {
      if (fromRecheck && wasWrongBefore && !helped) {
        if (qItem.record_id) {
          await supabaseClient.from('student_incorrect_record').delete().eq('record_id', qItem.record_id); qItem.record_id = null;
        } else {
          const filterCol = qItem.tq_id ? 'tq_id' : 'question_id'; const filterVal = qItem.tq_id ?? qItem.question_id;
          if (filterVal) { await supabaseClient.from('student_incorrect_record').delete().eq('student_id', studentInfo.id).eq(filterCol, filterVal); }
        }
      } else {
        if (qItem.record_id) { await bumpIncorrectRecord(qItem.record_id, newStatus, resolved); }
        else {
          const filterCol = qItem.tq_id ? 'tq_id' : 'question_id'; const filterVal = qItem.tq_id ?? qItem.question_id;
          if (filterVal) {
            const { data: matches } = await supabaseClient.from('student_incorrect_record').select('record_id').eq('student_id', studentInfo.id).eq(filterCol, filterVal).is('resolved_at', null);
            for (const m of (matches || [])) await bumpIncorrectRecord(m.record_id, newStatus, resolved);
          }
        }
      }
    }

    if (!isTimedRound) {
        const rawAssignId = qItem.examAssignmentId || params.assignmentId;
        const assignId = rawAssignId ? await resolveValidExamAssignmentId(rawAssignId) : null;
        
        if (assignId) {
            if (!explicitTaCode) {
                const gradingCode = helped ? 'TO' : (params.retry || wasWrongBefore ? 'RO' : 'O');
                const { data: existingAns } = await supabaseClient.from('student_answer').select('answer_id, earned_score').eq('exam_assignment_id', assignId).eq('student_id', studentInfo.id).eq('question_id', qItem.question_id).maybeSingle();
                
                const ansPayload: any = { 
                    exam_assignment_id: assignId, 
                    student_id: studentInfo.id, 
                    question_id: qItem.question_id, 
                    student_input: studentAnswers.current[idx], 
                    is_correct: true, 
                    grading_code: gradingCode, 
                    grading_status: '완료' 
                };
                
                if (params.retry) {
                    ansPayload.earned_score = existingAns?.earned_score || 0; 
                }
                
                if (existingAns) await supabaseClient.from('student_answer').update(ansPayload).eq('answer_id', existingAns.answer_id);
                else await supabaseClient.from('student_answer').insert(ansPayload);
                triggerRealtimeQuestionCalibration({ questionIds: [qItem.question_id], studentIds: [studentInfo.id] });
            }
            
            if (!params.retry) {
                const remaining = (examAssignmentTotalsRef.current[assignId] || 1) - 1;
                examAssignmentTotalsRef.current[assignId] = remaining;
                if (remaining <= 0) await supabaseClient.from('exam_assignment').update({ status: '제출완료' }).eq('assignment_id', assignId);
            }
        } else if (qItem.homework_id) {
            if (!explicitTaCode) {
                const gradingCode = helped ? 'TO' : (wasWrongBefore ? 'RO' : 'O');
                const { data: existing } = await supabaseClient.from('student_homework_answer').select('hw_answer_id').eq('homework_id', qItem.homework_id).eq('student_id', studentInfo.id).eq('tq_id', qItem.tq_id).maybeSingle();
                const payload = { homework_id: qItem.homework_id, student_id: studentInfo.id, tq_id: qItem.tq_id, student_input: studentAnswers.current[idx], is_correct: true, grading_code: gradingCode, earned_score: 1 };
                if (existing) await supabaseClient.from('student_homework_answer').update(payload).eq('hw_answer_id', existing.hw_answer_id);
                else await supabaseClient.from('student_homework_answer').insert(payload);
                triggerRealtimeQuestionCalibration({ questionIds: [qItem.question_id], tqIds: [qItem.tq_id], studentIds: [studentInfo.id] });
            }
            const { data: hwRes } = await supabaseClient.from('student_homework_result').select('hw_result_id, completed_tq_ids, homework_assignment(target_questions)').eq('homework_id', qItem.homework_id).eq('student_id', studentInfo.id).maybeSingle();
            if (hwRes) {
                let comp = typeof hwRes.completed_tq_ids === 'string' ? JSON.parse(hwRes.completed_tq_ids) : hwRes.completed_tq_ids;
                if (!Array.isArray(comp)) comp = [];
                const cSet = new Set(comp.map(Number)); cSet.add(Number(qItem.tq_id));
                
                const hwAssign: any = Array.isArray(hwRes.homework_assignment) 
                    ? hwRes.homework_assignment[0] 
                    : hwRes.homework_assignment;

                let tq = typeof hwAssign?.target_questions === 'string' 
                    ? JSON.parse(hwAssign.target_questions) 
                    : hwAssign?.target_questions;
                
                if (!Array.isArray(tq)) tq = [];
                const allDone = tq.length > 0 && tq.every((id:any) => cSet.has(Number(id)));
                await supabaseClient.from('student_homework_result').update({ completed_tq_ids: [...cSet], status: allDone ? '채점완료' : undefined, checked_at: allDone ? new Date().toISOString() : undefined }).eq('hw_result_id', hwRes.hw_result_id);
            } else {
                const { data: hwAssign } = await supabaseClient.from('homework_assignment').select('target_questions').eq('homework_id', qItem.homework_id).maybeSingle();
                let tq = typeof hwAssign?.target_questions === 'string' ? JSON.parse(hwAssign.target_questions) : hwAssign?.target_questions;
                if (!Array.isArray(tq)) tq = [];
                const cSet = new Set([Number(qItem.tq_id)]);
                const allDone = tq.length > 0 && tq.every((id:any) => cSet.has(Number(id)));
                await supabaseClient.from('student_homework_result').insert({
                    homework_id: qItem.homework_id,
                    student_id: studentInfo.id,
                    completed_tq_ids: [...cSet],
                    status: allDone ? '채점완료' : '진행중',
                    checked_at: allDone ? new Date().toISOString() : null
                });
            }
        }
    }

    const nextIdx = findNextUnresolvedIndex(idx);
    if (nextIdx === null) {
      setEmptyState({ title: '모든 문제를 해결했습니다!', desc: '수고하셨습니다. 이제 홈으로 돌아가세요.', awaited: false });
      sendAction('submit', { score: correctSolvedCountRef.current });
      
      const allAssignIds = Array.from(new Set(questions.map((q: any) => q.examAssignmentId).filter(Boolean)));
      if (allAssignIds.length === 0 && params.assignmentId) allAssignIds.push(params.assignmentId);
      const targetFinalStatus = params.retry || ['오답유사', '과제오답유사', '오답프린트', '오답', '과제', '과제프린트', '미완료과제'].includes(sourceTypeRef.current)
        ? '최종완료'
        : '제출완료';
      for (const rawAid of allAssignIds) {
          const validAid = await resolveValidExamAssignmentId(rawAid);
          if (validAid) {
              await supabaseClient.from('exam_assignment').update({ status: targetFinalStatus }).eq('assignment_id', validAid);
          }
      }
      
      try { localStorage.setItem(`logica_clinic_${studentInfo.id}_${params.className}_round${params.round}_score`, JSON.stringify({ correct: correctSolvedCountRef.current, total: totalQuestionsInRoundRef.current, savedAt: new Date().toISOString() })); } catch(e){}
      
      const incorrectQIds: number[] = []; const statusMap: Record<number, string> = {};
      questions.forEach((qi, i) => { const st = qBoxStatus.current[i]; if ((st === 'wrong_red' || st === 'X' || st === 'TX') && qi.question_id) { incorrectQIds.push(qi.question_id); statusMap[qi.question_id] = 'X'; } });
      
      const isTestType = !['과제', '과제프린트', '미완료과제', '오답프린트', '오답'].includes(sourceTypeRef.current);
      if (incorrectQIds.length > 0 && !isTestType) { 
        await generateIncorrectPrint(supabaseClient, studentInfo, incorrectQIds, globalExamTitle, isTimedRound, statusMap); 
      }
    } else {
      setCurrentQIndex(nextIdx);
    }
    forceUpdate();
  };
  processCorrectAnswerRef.current = processCorrectAnswer;

  const requestRecheck = () => {
    if (!lastGradingContextRef.current) return;
    const { idx, uid, q, imageDataUrl, stageDims, gradingMeta } = lastGradingContextRef.current;
    if (idx === currentQIndex) {
      flushActiveClinicCanvas();
    }
    const latestImg = studentDrawings.current[idx] || imageDataUrl;
    setResultModal(null); recheckState.current[idx] = 'pending';
    const recheckPayload = {
      uid, qNum: idx + 1,
      questionText: q.questionText, questionText2: q.questionText2 || '',
      imageUrl: q.imageUrl || '', image2Url: q.image2Url || '',
      stageWidth: stageDims?.stageWidth || 720, stageHeight: stageDims?.stageHeight || 540, cropHeight: stageDims?.cropHeight || 420, stagePadding: stageDims?.stagePadding ?? STAGE_PADDING_PX,
      correctAnswer: q.answer, imageDataUrl: latestImg, recognizedText: gradingMeta?.recognized_text || '', aiExplanation: gradingMeta?.explanation || '', aiConfidence: gradingMeta?.confidence || null
    };
    sendAction('recheck_request', recheckPayload);
    const sid = clinicSessionStateRef.current?.id;
    if (sid) setActiveRecheck(supabaseClient, sid, uid, recheckPayload);
    lastGradingContextRef.current = null;
    setRecheckToast('🔄 선생님께 다시 확인해 달라고 요청했어요. 잠시만 기다려주세요.'); setTimeout(() => setRecheckToast(""), 4000);
    forceUpdate();
  };

  const requestRecheckForReviewItem = (item: any) => {
    recheckState.current[item.idx] = 'pending';
    const qRef = questions[item.idx] || {};
    const recheckPayload = {
      uid: item.uid, qNum: item.qNum,
      questionText: item.questionText || qRef.questionText || '',
      questionText2: item.questionText2 || qRef.questionText2 || '',
      imageUrl: item.imageUrl || qRef.imageUrl || '',
      image2Url: item.image2Url || qRef.image2Url || '',
      stageWidth: item.stageWidth,
      stageHeight: item.stageHeight,
      cropHeight: item.cropHeight,
      stagePadding: item.stagePadding ?? STAGE_PADDING_PX,
      correctAnswer: item.correctAnswer, imageDataUrl: studentDrawings.current[item.idx] || item.imageDataUrl, recognizedText: item.recognizedText, aiExplanation: item.aiExplanation, aiConfidence: item.aiConfidence,
      recordId: item.recordId, tqId: item.tqId, questionId: item.questionId, examAssignmentId: item.examAssignmentId, deferredWrite: true,
    };
    sendAction('recheck_request', recheckPayload);
    const sid = clinicSessionStateRef.current?.id;
    if (sid) setActiveRecheck(supabaseClient, sid, item.uid, recheckPayload);
    setPendingRecheckReview(prev => prev.map(r => r.uid === item.uid ? { ...r, requested: true } : r));
  };

  const bumpIncorrectRecord = async (recordId: number, status: string, resolved: boolean) => {
    const { data: cur } = await supabaseClient.from('student_incorrect_record').select('retry_count').eq('record_id', recordId).maybeSingle();
    await supabaseClient.from('student_incorrect_record').update({ status, retry_count: (cur?.retry_count || 0) + 1, resolved_at: resolved ? new Date().toISOString() : null, source_type: sourceTypeRef.current }).eq('record_id', recordId);
  };

  const upsertIncorrectRecord = async (qData: any, status: string): Promise<number | undefined> => {
    if (isConfidentialExamText(sourceTypeRef.current) || isConfidentialExamText(globalExamTitle) || isConfidentialQuestionObj(qData)) return undefined;
    const filterCol = qData.tq_id ? 'tq_id' : 'question_id'; const filterVal = qData.tq_id ?? qData.question_id;
    if (!filterVal) return undefined;
    const { data: existingRows } = await supabaseClient.from('student_incorrect_record').select('record_id').eq('student_id', studentInfo.id).eq(filterCol, filterVal).limit(1);
    
    if (existingRows?.[0]) { 
      await supabaseClient.from('student_incorrect_record').update({ status, resolved_at: null, source_type: sourceTypeRef.current }).eq('record_id', existingRows[0].record_id); 
      return existingRows[0].record_id; 
    }
    
    const { data: newRecord } = await supabaseClient.from('student_incorrect_record').insert({ 
      student_id: studentInfo.id, tq_id: qData.tq_id ?? null, question_id: qData.question_id ?? null, source_type: sourceTypeRef.current, status, resolved_at: null 
    }).select('record_id').single();
    
    return newRecord?.record_id;
  };

  const leaveAndGoHome = async () => {
    if (autoLeaveTimerRef.current) clearInterval(autoLeaveTimerRef.current);
    setIsLoggingOut(true); sendAction('depart'); await untrackPresence(); router.push('/student/portal');
  };

  const requestLeaveToHome = () => {
    const hasActiveCall = Object.values(callState.current).some(v => v);
    const hasPendingRecheck = Object.values(recheckState.current).some(v => v === 'pending');
    if (myAwayActive || hasActiveCall || hasPendingRecheck) { alert('자리비움/질문/재확인 처리 중에는 포탈로 나갈 수 없습니다. 상태 해제 후 다시 시도해주세요.'); return; }
    if (window.confirm('아직 모든 문제를 푼 게 아니에요. 임시저장하고 밖으로 나갈까요?')) leaveAndGoHome();
  };

  const finalizeAndGoToLogin = async () => {
    if (autoLeaveTimerRef.current) clearInterval(autoLeaveTimerRef.current);
    setIsLoggingOut(true); await processSessionEnd(); sendAction('depart'); await untrackPresence();
    localStorage.removeItem('logica_student_id'); localStorage.removeItem('logica_student_name'); localStorage.removeItem('logica_student_phone');
    router.push('/student/login');
  };

  const handleLeaveByTarget = (target: 'portal' | 'login') => { if (target === 'login') finalizeAndGoToLogin(); else leaveAndGoHome(); };

  const q = questions[currentQIndex];
  const availableBooks = [...new Map(questions.filter(qq => qq.bookType != null).map(qq => [qq.bookType, qq])).values()]
    .map(qq => ({ bookType: qq.bookType, count: questions.filter(x => x.bookType === qq.bookType).length }));
  const visibleIndices = questions.map((_, i) => i).filter(i => bookFilter === 'all' || questions[i].bookType === bookFilter);
  
  const switchBookFilter = (bookType: string | 'all') => {
    setBookFilter(bookType);
    if (bookType !== 'all') {
      const idx = questions.findIndex(qq => qq.bookType === bookType);
      if (idx !== -1 && idx !== currentQIndex) { setCurrentQIndex(idx); }
    }
  };

  const isSubjective = q && !isObjectiveQuestion(q);
  const curAnsMode = getAnswerMode(currentQIndex, q);
  const isCall = !!callState.current[currentQIndex];
  const isRecheck = recheckState.current[currentQIndex] === 'pending';
  const isCurrentAlreadyCorrect = qBoxStatus.current[currentQIndex] === 'correct_blue' || qBoxStatus.current[currentQIndex] === 'correct_yellow' || qBoxStatus.current[currentQIndex] === 'retry_yellow' || qBoxStatus.current[currentQIndex] === 'O' || qBoxStatus.current[currentQIndex] === 'TO' || qBoxStatus.current[currentQIndex] === 'RO';

  if (!isStarted) {
    let remainCount = 0; 
    questions.forEach((_, i) => { 
        const st = qBoxStatus.current[i]; 
        if (!st || st === 'wrong_red' || st === 'B' || st === 'X' || st === 'TX') remainCount++; 
    });

    const noQuestionsLeft = questions.length === 0 || (params.retry && remainCount === 0);

    const displayPendingInfo = params.retry 
        ? `${globalExamTitle || '시험 오답 정정'} : 남은 문제 ${remainCount}문항`
        : pendingQCount;

    return (
      <div className="fixed inset-0 bg-slate-900/50 backdrop-blur-sm flex items-center justify-center z-50 font-pretendard">
        {recheckToast && (
          <div className="fixed top-6 left-1/2 transform -translate-x-1/2 z-[100] animate-[fadeIn_0.2s_ease-out]">
            <div className="bg-slate-800 text-white px-6 py-3 rounded-full shadow-lg font-bold text-sm">
              {recheckToast}
            </div>
          </div>
        )}
        <div className="bg-white rounded-4xl shadow-2xl p-10 w-full max-w-2xl text-center animate-[fadeIn_0.3s_ease-out]">
          <img src="https://kfwlmbwornivkrvoeqdh.supabase.co/storage/v1/object/public/system_images/logica_logo.png" alt="Logica" className="h-10 mx-auto mb-6 object-contain" />
          <h2 className="text-3xl font-bold text-brand tracking-tighter mb-4">학습 클리닉</h2>
          <p className="text-base text-slate-500 font-bold mb-8">
              {params.retry 
                ? (remainCount === 0 ? '🎉 오답이 없습니다! 완벽합니다.' : '채점이 확정되었습니다. 틀린 문제를 다시 고쳐보세요!') 
                : (isTimedRound ? '그동안의 노력을 테스트해보세요!' : params.round===3?'이번 회차 전에 끝내지 못한 과제를 마무리해봐요!':'배부된 과제를 풀어봐요!')}
          </p>
          <div className="mb-8 bg-slate-50 border border-slate-200 rounded-2xl p-6">
            <p className="text-sm font-bold text-slate-400 mb-1">학생 이름</p><p className="text-3xl font-bold text-slate-800">{studentInfo.name}</p>
            <div className="mt-4 flex flex-col items-center gap-2">
              <span className="text-sm font-bold text-rose-500 bg-rose-100 px-5 py-2 rounded-full shadow-sm">{displayPendingInfo}</span>
            </div>
          </div>
          
          {!noQuestionsLeft ? (
              <button onClick={startClinic} className="w-full bg-brand hover:bg-blue-950 text-white font-bold py-5 text-xl rounded-2xl shadow-md transition-all">
                {params.retry ? '🚀 오답 정정 시작하기' : (isTimedRound ? `⏱️ ${dynamicTimeLimitMin}분 타이머 시작하기` : '🚀 풀이 시작하기')}
              </button>
          ) : (
              <div className="flex flex-col gap-4 mt-2">
                <div className="bg-emerald-50 text-emerald-600 font-bold py-4 rounded-xl border border-emerald-200 text-lg">
                  {params.retry ? '💯 모든 문제를 맞췄습니다! 완료 처리합니다.' : '풀 문제가 없습니다!'}
                </div>
                <button 
                  onClick={async () => {
                    setIsSubmitting(true);
                    if (params.retry) {
                        const retryAssignId = await resolveValidExamAssignmentId(questions[0]?.examAssignmentId || params.assignmentId);
                        if (retryAssignId) {
                            await supabaseClient.from('exam_assignment').update({ status: '최종완료' }).eq('assignment_id', retryAssignId);
                        }
                    }
                    await processSessionEnd();
                    leaveAndGoHome();
                  }} 
                  className="w-full bg-emerald-600 hover:bg-emerald-700 text-white font-bold py-4 text-xl rounded-2xl shadow-md transition-all"
                >
                  ✅ 완료하고 홈으로 가기
                </button>
              </div>
          )}
          
          {questions.length === 0 && !params.retry && (
            <div className="flex gap-4 mt-6">
              <button onClick={() => router.back()} className="flex-1 bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold py-4 text-lg rounded-2xl transition-all">이전 화면으로</button>
              <button onClick={leaveAndGoHome} className="flex-1 bg-rose-600 hover:bg-rose-700 text-white font-bold py-4 text-lg rounded-2xl shadow-md transition-all">홈으로 가기</button>
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="bg-slate-100 h-screen flex flex-col font-pretendard select-none">
      {(isSubmitting || isBatchGrading) && (
        <div className="fixed inset-0 bg-slate-900/40 backdrop-blur-[2px] z-9999 flex items-center justify-center px-4 animate-[fadeIn_0.2s_ease-out]">
          <div className="bg-white rounded-2xl shadow-2xl p-6 md:p-8 flex flex-col items-center max-w-sm w-full text-center">
            <div className="w-12 h-12 border-4 border-blue-100 border-t-brand rounded-full animate-spin mb-4 shadow-sm"></div>
            <h2 className="text-lg md:text-xl font-bold text-slate-800 mb-2 tracking-tight">답안을 꼼꼼히 채점 중입니다</h2>
            <p className="text-slate-500 font-medium text-xs md:text-sm">선생님의 채점 기준을 바탕으로 분석하고 있어요.<br/>잠시만 기다려주세요...</p>
          </div>
        </div>
      )}

      {isLoggingOut && (
        <div className="fixed inset-0 bg-slate-900/85 z-9999 flex flex-col items-center justify-center text-white text-center px-8 backdrop-blur-md animate-[fadeIn_0.2s_ease-out]">
          <span className="text-7xl mb-4 animate-bounce">👋</span>
          <div className="font-lexend tracking-tight font-bold text-3xl">안전하게 나가는 중입니다...</div>
          <div className="text-base mt-4 text-slate-300">잠시 후 자동으로 이동합니다.</div>
        </div>
      )}

      {editorLocked && (
        <div className="fixed inset-0 bg-slate-900/70 backdrop-blur-sm z-999 flex items-center justify-center px-6">
          <div className="bg-white rounded-3xl shadow-2xl p-10 text-center max-w-sm">
            <div className="text-5xl mb-4">🔒</div>
            <h3 className="text-xl font-bold text-slate-800 mb-2">좌석 배치 수정 중입니다</h3>
            <p className="text-sm text-slate-500">선생님이 좌석 배치를 편집하는 동안에는<br />기능이 잠시 멈춥니다. 잠시만 기다려주세요.</p>
          </div>
        </div>
      )}

      <header className="bg-white shadow-sm px-6 py-4 flex justify-between items-center shrink-0 z-20">
        <div className="flex items-center gap-4">
          <img src="https://kfwlmbwornivkrvoeqdh.supabase.co/storage/v1/object/public/system_images/logica_logo.png" alt="Logica" className="h-7 object-contain" />
          <div className="w-px h-6 bg-slate-300"></div>
          <h1 className="text-lg md:text-xl font-bold text-slate-800"><span>{studentInfo.name}</span> 학생의 오답 클리닉</h1>
        </div>
        <div className="flex items-center gap-4">
          <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full shadow-sm transition-colors ${isClinicUrgent ? 'bg-rose-100 border-rose-300 animate-pulse text-rose-600' : 'bg-indigo-50 border border-indigo-200 text-indigo-600'}`} title="전체 이용 가능 시간">
            <span className="text-xl">🕐</span>
            <span className="text-xs font-bold opacity-80">남은 시간</span>
            <span className="text-base font-lexend font-bold">{clinicRemainingStr}</span>
          </div>
          {isTimedRound && (
            <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full shadow-sm ${roundRemainingSec <= 60 ? 'bg-rose-100 animate-pulse text-rose-600' : 'bg-rose-50 border border-rose-200 text-rose-600'}`}>
              <span className="text-xl">⏱️</span>
              <span className="text-xs font-bold opacity-80">타이머</span>
              <span className="text-base font-lexend font-bold">{String(Math.floor(roundRemainingSec/60)).padStart(2,'0')}:{String(roundRemainingSec%60).padStart(2,'0')}</span>
            </div>
          )}
          <div className="flex items-center gap-1.5 bg-yellow-50 border border-yellow-200 rounded-full px-3 py-1.5 shadow-sm">
             <span className="text-xs font-bold text-yellow-700 pl-1">나의 포인트</span>
             <PointBadge points={points} className="bg-transparent border-none text-yellow-700 shadow-none px-1 py-0" />
          </div>
          {(!isTimedRound || params.retry) && (
            <>
              <div className="w-px h-5 bg-slate-300"></div>
              <button onClick={requestLeaveToHome} className="text-base font-bold text-slate-400 hover:text-slate-600 transition-colors">나가기</button>
            </>
          )}
        </div>
      </header>

      <main className="flex-1 overflow-hidden p-6 flex justify-center relative">
        {emptyState && (
          <div className="absolute inset-0 bg-slate-100 flex flex-col items-center justify-center z-50 animate-[fadeIn_0.3s_ease-out]">
            <span className="text-7xl mb-4">🎉</span>
            <h2 className="text-3xl font-bold text-slate-700">{emptyState.title}</h2>
            <p className="text-lg text-slate-500 font-medium mt-3">
              {emptyState.desc}
            </p>
            {isTimedRound && <p className="text-lg font-bold text-brand bg-white border border-slate-200 rounded-full px-5 py-1.5 mt-5 shadow-sm">정답률 {correctSolvedCountRef.current}/{totalQuestionsInRoundRef.current}</p>}
            <div className="flex gap-3 mt-8">
              <button onClick={() => router.back()} className="bg-slate-200 hover:bg-slate-300 text-slate-700 font-bold px-8 py-3 text-lg rounded-xl transition-all">이전 화면으로</button>
              <button onClick={leaveAndGoHome} className="bg-brand hover:bg-blue-900 text-white font-bold px-8 py-3 text-lg rounded-xl shadow-md transition-all">홈으로 돌아가기</button>
            </div>
          </div>
        )}

        {q && !emptyState && (
          <div className="w-full max-w-[1920px] grid grid-cols-[65fr_35fr] gap-6 md:gap-8 h-full relative">
            <div className="bg-white rounded-3xl shadow-lg flex flex-col overflow-hidden border border-slate-200 relative">
              <div className="flex items-center gap-3 p-6 border-b border-slate-100 bg-slate-50 shrink-0">
                <div className="flex items-center shrink-0">
                  <span className="text-4xl font-bold text-brand leading-none">{String(currentQIndex + 1).padStart(2, '0')}</span>
                  {(!isTimedRound && q.pageNum) && (
                    <div className="flex flex-col ml-3 pl-3 border-l-2 border-blue-200 justify-center h-8">
                      <span className="text-xs font-bold text-blue-400 leading-tight">p.{q.pageNum}</span>
                      {q.questionNum && <span className="text-xs font-bold text-brand leading-tight">{q.questionNum}번</span>}
                    </div>
                  )}
                </div>
                
                <div className="flex items-center gap-2 ml-2">
                  <h2 className="text-sm font-bold text-slate-500 bg-white border border-slate-200 px-3 py-1 rounded-full shadow-sm">원본: {q.source}</h2>
                  {q.bookType && (
                    <span className={`text-xs font-bold px-3 py-1 rounded-full border shadow-sm ${BOOK_TYPE_COLORS[q.bookType]?.pill || 'bg-slate-100 text-slate-600 border-slate-200'}`}>{q.bookType}</span>
                  )}
                </div>

                <div className="ml-auto flex items-center gap-3 shrink-0">
                  {isSubjective && curAnsMode === 'pen' && (
                    <span className="hidden md:inline-block bg-slate-100 text-slate-500 border border-slate-200 text-xs font-bold px-3 py-1.5 rounded-full shadow-sm">
                      ✍️ 캔버스에 자유롭게 적으세요
                    </span>
                  )}
                  <button 
                    onClick={handleCallAction} 
                    disabled={timeIsUp || remainCallSec > 0 || (!callState.current[currentQIndex] && myAwayActive) || isRecheck} 
                    className={`font-bold text-sm px-5 py-2.5 rounded-xl shadow-sm transition-colors disabled:opacity-40 disabled:cursor-not-allowed ${isCall ? 'bg-rose-700 text-white' : 'bg-rose-500 text-white hover:bg-rose-600'}`}
                  >
                    {remainCallSec > 0 ? `⏳ ${remainCallSec}초 대기` : isCall ? '🚨 선생님 부르기 취소' : '🙋 선생님 부르기'}
                  </button>
                </div>

              </div>

              <StageScrollBar scrollRef={stageScrollRef} qIndex={currentQIndex} enabled={isSubjective && curAnsMode === 'pen'} />

              <div className="flex-1 relative overflow-hidden">
                <div ref={stageScrollRef} className={`h-full overflow-y-auto custom-scrollbar p-2 md:p-3 ${!isTimedRound ? 'pb-28' : ''}`}>
                  <div
                    id="clinic-question-stage"
                    className="relative min-h-full"
                    style={{
                      padding: `${STAGE_PADDING_PX}px ${STAGE_PADDING_PX}px ${STAGE_BOTTOM_PADDING_PX}px ${STAGE_PADDING_PX}px`,
                    }}
                  >
                    <div className={`transition-opacity text-2xl md:text-3xl lg:text-[36px] leading-loose lg:leading-[2.2] font-semibold text-slate-800 ${isSubjective && curAnsMode === 'pen' ? 'opacity-70 pointer-events-none' : ''}`}>
                      <QuestionDisplay html={q.questionText} imageUrl={q.imageUrl} image2Url={q.image2Url} html2={q.questionText2} />
                    </div>
                    {isSubjective && curAnsMode === 'pen' && (
                      <ClinicCanvas
                        qIndex={currentQIndex}
                        currentPenWidth={currentPenWidth}
                        currentPenColor={currentPenColor}
                        isEraserMode={isEraserMode}
                        studentDrawings={studentDrawings}
                        studentAnswers={studentAnswers}
                        forceUpdate={forceUpdate}
                        clearTrigger={canvasClearTrigger}
                        onStrokeSaved={(savedIdx) => {
                          delete penGradeCache.current[savedIdx];
                          delete penGradeMetaCache.current[savedIdx];
                        }}
                      />
                    )}
                  </div>
                </div>
              </div>

              {isCall && <div className="bg-rose-50 border-t border-rose-100 px-6 py-3 text-center text-base font-bold text-rose-600 shrink-0">🚨 {currentQIndex + 1}번 문제를 선생님께 질문했어요. 잠시 기다려주세요!</div>}
              {taHintState.current[currentQIndex] && <div className="bg-amber-50 border-t border-amber-100 px-6 py-3 text-center text-sm font-bold text-amber-600 shrink-0">🧑‍🏫 선생님의 힌트를 받았어요. 이어서 푼 뒤 제출해보세요!</div>}

              {!isTimedRound && (
                <div className="absolute left-0 right-0 bottom-0 z-30 p-5 bg-blue-50/95 backdrop-blur-sm border-t border-blue-100 rounded-b-3xl shadow-[0_-12px_30px_-10px_rgba(15,23,42,0.18)]">
                  {q.hasHint !== false && hintState.current[currentQIndex]?.revealed && (
                    <div className="flex justify-end items-center mb-2">
                      <button onClick={() => setHintPanelExpanded(!hintPanelExpanded)} className="flex items-center gap-1 pl-2 pr-1.5 py-1 rounded-md bg-blue-100 text-blue-600 text-xs font-bold shrink-0">
                        {hintPanelExpanded ? '힌트 닫기' : '힌트 펼치기'}
                        <span className={`text-xs transition-transform ${hintPanelExpanded ? 'rotate-180' : ''}`}>▲</span>
                      </button>
                    </div>
                  )}
                  <div className="flex gap-3">
                    {q.hasHint !== false && (() => {
                      const hs = hintState.current[currentQIndex];
                      const stages: string[] = Array.isArray(q.hintStages) ? q.hintStages : [];
                      const shownStage = hs?.revealed ? (hs.stage || 1) : 0;
                      const canOpenNext = !hs?.revealed || (stages.length > shownStage);
                      const nextStage = shownStage + 1;
                      const cost = shownStage === 0 ? 30 : 20;
                      const label = !hs?.revealed
                        ? (stages.length > 0 ? `💡 1단계 힌트 열어보기 (-${cost} 포인트)` : `💡 힌트 열어보기 (-${cost} 포인트)`)
                        : canOpenNext
                          ? `💡 ${nextStage}단계 힌트 보기 (-${cost} 포인트)`
                          : '💡 힌트 열람 완료';
                      return (
                        <button 
                          onClick={() => setHintModal({ cost, stage: nextStage })} 
                          disabled={!canOpenNext} 
                          className={`flex-1 border text-base py-3 rounded-xl shadow-sm font-bold transition-colors ${!canOpenNext ? 'bg-slate-100 text-slate-400 border-slate-200' : 'bg-white border-blue-200 hover:bg-blue-100 text-blue-700'}`}
                        >
                          {label}
                        </button>
                      );
                    })()}
                    <button onClick={handleAwayToggle} disabled={awayCooldown.isActive || (!myAwayActive && Object.values(callState.current).some(v=>v))} className={`shrink-0 border text-base font-bold py-3 px-6 rounded-xl shadow-sm transition-colors ${myAwayActive ? 'bg-amber-500 border-amber-500 text-white' : 'bg-white border-slate-300 hover:bg-slate-100 text-slate-600 disabled:opacity-40 disabled:cursor-not-allowed'}`}>{awayCooldown.isActive ? `⏳ ${Math.ceil(awayCooldown.remainingMs / 1000)}초` : myAwayActive ? '↩️ 자리 복귀' : '🚶 화장실 다녀오기'}</button>
                  </div>
                  {q.hasHint !== false && hintState.current[currentQIndex]?.revealed && (
                    <div className={`overflow-hidden transition-all duration-300 ${hintPanelExpanded ? 'max-h-75 opacity-100' : 'max-h-0 opacity-0'}`}>
                      <HintRevealBox revealedText={hintState.current[currentQIndex].hintText} />
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-col gap-5 min-h-0 overflow-y-auto custom-scrollbar">
              
              <ClinicQuestionNav 
                questions={questions} currentQIndex={currentQIndex} setCurrentQIndex={setCurrentQIndex}
                bookFilter={bookFilter} switchBookFilter={switchBookFilter} availableBooks={availableBooks} visibleIndices={visibleIndices}
                qBoxStatus={qBoxStatus as any} studentAnswers={studentAnswers} callState={callState}
                setCanvasClearTrigger={setCanvasClearTrigger} isTimedRound={isTimedRound} timeIsUp={timeIsUp} setSubmitConfirmModal={setSubmitConfirmModal}
              />

              <div className="bg-white rounded-3xl shadow-lg p-6 flex-1 flex flex-col border border-slate-200 relative overflow-hidden">
                {(isCall || isRecheck) && (
                  <div className="absolute inset-0 z-20 bg-white/50 flex flex-col items-center pt-4 backdrop-blur-[2px]">
                    <div className={`border text-sm font-bold rounded-xl p-4 text-center w-[90%] shadow-sm ${isCall ? 'bg-rose-50 border-rose-200 text-rose-600' : 'bg-indigo-50 border-indigo-200 text-indigo-600'}`}>
                      {isCall ? <>🙋 선생님을 불렀어요!<br/>오실 때까지 잠시만 기다려주세요.</> : q.aiGradable === false ? <>✏️ 선생님이 꼼꼼히 확인하고 있어요<br/>확인이 끝날 때까지 잠시만 기다려주세요.</> : <>🕐 선생님께 다시 확인해 달라고 부탁했어요<br/>확인이 끝날 때까지 잠시만 기다려주세요.</>}
                    </div>
                  </div>
                )}

                <div className="flex items-center justify-between gap-3 mb-4 shrink-0">
                  <h3 className="font-bold text-slate-700 text-base md:text-lg"><span className="text-brand text-xl md:text-2xl font-bold mr-1">{currentQIndex + 1}</span>번 정답 입력</h3>
                  
                  {isSubjective && (
                    <div className="flex items-center gap-3">
                      <button onClick={() => setKeypadCollapsed(!keypadCollapsed)} className="w-12 h-12 rounded-xl bg-slate-100 text-slate-500 flex items-center justify-center hover:bg-slate-200 transition-colors">
                        <span className={`text-base font-bold transition-transform ${keypadCollapsed ? 'rotate-180' : ''}`}>◁</span>
                      </button>
                      <button onClick={toggleAnswerMode} className="text-lg md:text-xl font-bold text-brand bg-blue-50 px-8 py-3.5 rounded-xl border-[3px] border-blue-300 hover:bg-blue-100 shadow-sm transition-colors flex items-center gap-2">
                        <span className="text-2xl md:text-3xl">{curAnsMode === 'pen' ? '🔢' : '✍️'}</span> {curAnsMode === 'pen' ? '키패드로 풀기' : '손글씨로 풀기'}
                      </button>
                    </div>
                  )}
                </div>

                <div ref={optionsRef} className="flex flex-col gap-3 flex-1 min-h-0 overflow-y-auto">
                  {q.options && q.options.length > 0 ? (
                    q.options.map((opt: string, oIdx: number) => (
                      <label key={oIdx} className={`w-full px-5 py-4 border-2 rounded-xl text-left font-bold cursor-pointer transition-colors flex gap-4 shadow-sm items-center text-lg md:text-xl ${studentAnswers.current[currentQIndex] === String(oIdx + 1) ? 'bg-brand border-brand text-white' : 'border-slate-200 text-slate-600 hover:bg-slate-50'}`}>
                        <input type="radio" name="omr" className="hidden" checked={studentAnswers.current[currentQIndex] === String(oIdx + 1)} onChange={() => { studentAnswers.current[currentQIndex] = String(oIdx + 1); forceUpdate(); }} />
                        <span className={`w-8 h-8 rounded-full flex items-center justify-center text-sm shrink-0 ${studentAnswers.current[currentQIndex] === String(oIdx + 1) ? 'bg-white/20 text-white' : 'bg-slate-100 text-slate-500'}`}>{oIdx + 1}</span>
                        <span className="font-myungjo" dangerouslySetInnerHTML={{ __html: formatMathTextForWeb(opt).replace(/<\s*b\s*>/gi, '<b>').replace(/<\s*\/\s*b\s*>/gi, '</b>') }} />
                      </label>
                    ))
                  ) : curAnsMode === 'pen' ? (
                    <div className="w-full h-full flex flex-col gap-2 items-center justify-center py-2 overflow-y-auto custom-scrollbar">
                      <p className="text-sm md:text-base font-bold text-slate-400 text-center shrink-0 leading-snug break-keep">✍️ 빈 공간에 자유롭게 풀이 과정을 적고 정답을 구해보세요!</p>
                      <div className="w-full flex flex-col gap-2 my-auto shrink-0 py-2">
                        <div className="flex items-center justify-center gap-3">
                          <button onClick={() => { const w = Math.max(1, currentPenWidth - 1); setCurrentPenWidth(w); }} className="w-12 h-12 rounded-xl bg-slate-100 text-slate-500 font-bold text-2xl">−</button>
                          <span className="text-lg font-bold text-slate-500 w-8 text-center">{currentPenWidth}</span>
                          <button onClick={() => { const w = Math.min(10, currentPenWidth + 1); setCurrentPenWidth(w); }} className="w-12 h-12 rounded-xl bg-slate-100 text-slate-500 font-bold text-2xl">+</button>
                        </div>
                        <div className={`flex items-center justify-center gap-3 transition-opacity ${isEraserMode ? 'opacity-30 pointer-events-none' : ''}`}>
                          {PEN_COLORS.map(color => (
                            <button key={color} onClick={() => { setCurrentPenColor(color); }} className={`w-10 h-10 rounded-full border-4 transition-transform ${currentPenColor === color ? 'border-brand scale-110' : 'border-white'} shadow-sm`} style={{ backgroundColor: color }}></button>
                          ))}
                        </div>
                        <div className="flex items-center gap-3 mt-2">
                          <button onClick={toggleEraser} className={`flex-1 text-lg font-bold py-3 rounded-xl ${isEraserMode ? 'bg-amber-500 text-white' : 'bg-slate-100 text-slate-500'}`}>🧽 {isEraserMode ? '지우개 쓰는 중' : '지우개로 지우기'}</button>
                          <button onClick={handleClearCanvas} className="flex-1 text-lg font-bold text-rose-500 bg-rose-50 py-3 rounded-xl">🗑️ 모두 지우기</button>
                        </div>
                        <div className="flex items-center gap-3 mt-3 w-full">
                          <button onClick={toggleAnswerMode} className="flex-1 text-xl font-bold text-brand bg-blue-50 py-4 rounded-xl border-2 border-blue-200 hover:bg-blue-100 shadow-sm transition-colors flex items-center justify-center gap-2">
                            <span className="text-2xl">🔢</span> 키패드로 돌아가기
                          </button>
                        </div>
                      </div>
                      <p className="text-xs md:text-xs text-slate-400 font-medium text-center shrink-0 px-2 break-keep">
                        {isKeypadEnterable(q?.answer) ? '✍️ 손글씨로 작성한 정답도 또렷하게 적으면 바로 채점돼요' : '✍️ 이 문제는 정답의 형태가 복잡해서 손글씨로만 답을 적을 수 있어요'}
                      </p>
                    </div>
                  ) : (
                    <ClinicKeypad 
                      currentQIndex={currentQIndex} keypadAnswers={keypadAnswers} keypadCursor={keypadCursor}
                      studentAnswers={studentAnswers} keypadCollapsed={keypadCollapsed} forceUpdate={forceUpdate}
                    />
                  )}
                </div>
              </div>

              {!isTimedRound && (
                <div className="flex flex-col gap-3 mt-auto shrink-0">
                  <button 
                    onClick={submitSingleAnswer} 
                    disabled={timeIsUp || isCall || isRecheck || isSubmitting || isCurrentAlreadyCorrect} 
                    className="w-full bg-brand hover:bg-blue-900 text-white font-bold text-xl py-5 rounded-xl shadow-md transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    {isCurrentAlreadyCorrect ? '✅ 채점 통과' : isSubmitting ? '채점 중...' : '✅ 정답 제출하기'}
                  </button>
                </div>
              )}
            </div>
          </div>
        )}
      </main>

      <ViewerModals
        hintModal={hintModal}
        setHintModal={setHintModal}
        onConfirmHint={async () => {
          if (hintRequestInFlightRef.current) return;
          hintRequestInFlightRef.current = true;
          try {
            const cost = hintModal.cost;
            const stages: string[] = Array.isArray(q.hintStages) ? q.hintStages : [];
            const hqCur = hintState.current[currentQIndex];
            const shownStage = hqCur?.revealed ? (hqCur.stage || 1) : 0;
            const targetStage = Math.max(1, Number(hintModal.stage) || shownStage + 1);
            const isStaged = stages.length > 0;
            if (hqCur?.revealed && (!isStaged || targetStage <= shownStage || targetStage > stages.length)) {
              setHintModal(null);
              return;
            }
            setHintModal((prev: any) => prev && { ...prev, loading: true });

            const prevWrongAns =
              penGradeMetaCache.current[currentQIndex]?.recognized_text ||
              studentAnswers.current[currentQIndex] ||
              null;

            let finalHintText = q.hintText;
            if (isStaged) {
              // 개편 교재: 서버가 검증된 단계 발문을 돌려주고, 처음 보는 오답이면 맞춤 힌트를 만듭니다.
              finalHintText = await generateAiHint(q.questionText, q, prevWrongAns, targetStage, stages[targetStage - 1]);
            } else if (!finalHintText && q.needsAiHint) {
              finalHintText = await generateAiHint(q.questionText, q, prevWrongAns);
            } else if (!finalHintText) {
              finalHintText = "등록된 힌트가 없습니다.";
            }

            const res = await spendPoints(studentInfo.id, cost);
            if (!res.success) { setHintModal(null); alert(res.message || '포인트가 부족합니다.'); return; }
            setPoints(res.balance);
            
            const hq = hintState.current[currentQIndex] || { revealed: false, hintText: '' };
            hq.revealed = true; 
            if (isStaged) {
              const block = `<b>[${targetStage}단계 힌트]</b><br/>${finalHintText}`;
              hq.hintText = hq.hintText ? `${hq.hintText}<br/><br/>${block}` : block;
              hq.stage = targetStage;
            } else {
              hq.hintText = finalHintText;
            }
            hintState.current[currentQIndex] = hq; 
            saveHintState(studentInfo.id, q, hq);
            setHintPanelExpanded(true);
            sendAction('hint', { qNum: currentQIndex + 1, level: isStaged ? targetStage : 1 });
            setHintModal(null); 
            forceUpdate();
          } catch (err) {
            console.error('힌트 열람 오류:', err);
            setHintModal(null);
            alert('힌트를 불러오는 중 오류가 발생했습니다. 다시 시도해주세요.');
          } finally {
            hintRequestInFlightRef.current = false;
          }
        }}
        resultModal={resultModal}
        setResultModal={setResultModal}
        onRetry={() => {
          studentAnswers.current[currentQIndex] = null;
          delete studentDrawings.current[currentQIndex];
          delete keypadAnswers.current[currentQIndex];
          delete keypadCursor.current[currentQIndex];
          setCanvasClearTrigger(p=>p+1);
          forceUpdate();
        }}
        onRequestRecheck={requestRecheck}
        sessionTimeUpModal={sessionTimeUpModal}
        timeUpModal={timeUpModal}
        submitConfirmModal={submitConfirmModal}
        setSubmitConfirmModal={setSubmitConfirmModal}
        onSubmitConfirm={() => handleTimeUpRef.current()}
        submitResultModal={submitResultModal}
        pendingRecheckReview={pendingRecheckReview}
        requestRecheckForReviewItem={requestRecheckForReviewItem}
        recheckToast={recheckToast}
        autoLeaveSec={autoLeaveSec}
        correctSolvedCount={correctSolvedCountRef.current}
        totalQuestions={totalQuestionsInRoundRef.current}
        unansweredCount={questions.filter((_, i) => !studentAnswers.current[i] || studentAnswers.current[i] === '미입력').length}
        logoutTarget={logoutTarget}
        onLeave={handleLeaveByTarget}
        timeLimitMinutes={dynamicTimeLimitMin}
      />
    </div>
  );
}
