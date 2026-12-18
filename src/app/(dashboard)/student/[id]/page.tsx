// src/app/(dashboard)/student/[id]/page.tsx
"use client";

import React, { useState, useEffect, useMemo, useRef, Suspense } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { supabase } from "@/lib/supabase";
import StudentEditModal from "@/components/student/StudentEditModal";
import ConsultModal from "@/components/student/ConsultModal";
import StudentDiagnosisProfileTab from "@/components/student/StudentDiagnosisProfileTab";
import { BillingModal, PaymentModal } from "@/components/student/BillingModals";
import { deleteConsultLog as deleteConsultLogAction } from "@/app/actions/consultation";
import { deleteStudentCompletely } from "@/app/actions/consultation";
import {
  getParentProfileAction,
  getStudentPortalExtraDataAction,
  getStudentPortalExamDataAction,
} from "@/app/actions/parentAuth";
import { getStudentMessageHistoryAction } from "@/app/actions/alimtalk";
import { normalizeMasterCategoryRow } from "@/lib/normalize";
import { isIncompleteGradeCode, shouldPreferAnswerCandidate } from "@/lib/gradingCodes";
import { calcInitialExamItemEarned } from "@/lib/examScore";

const DOUBLE_SURNAMES = ["남궁", "황보", "제갈", "선우", "독고", "사공", "서문", "소봉", "장곡", "강전"];

function getStudentAvatarDisplayName(rawName: string | null | undefined): string {
  const name = String(rawName || "").trim();
  if (!name) return "-";
  if (name.length === 1) return name;
  if (name.length === 2) return name.slice(1); // 2글자 -> 뒤 1글자
  if (name.length === 3) return name.slice(1); // 3글자 -> 뒤 2글자
  // 4글자 이상: 복성(남궁, 황보 등)으로 시작하면 앞 2글자 제외, 그 외(김로지B, 성1+이름3 등)는 앞 1글자 제외(뒤 3글자)
  if (DOUBLE_SURNAMES.some((s) => name.startsWith(s)) && name.length >= 4) {
    return name.slice(2, 5);
  }
  return name.slice(1, 4);
}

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
    examType &&
      (examType.includes("입학테스트") ||
        examType.includes("진단평가") ||
        examType.includes("분기평가") ||
        examType.includes("분기테스트"))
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


// ---------------------------------------------------------
// 1. 공통 유틸리티 함수
// ---------------------------------------------------------
const unwrap = <T,>(obj: T | T[] | undefined | null): T | undefined => {
  if (Array.isArray(obj)) return obj[0];
  return obj || undefined;
};

const ENDED_ENROLLMENT_STATUSES = ["수강종료", "종료", "퇴원", "취소"];
const isEndedEnrollment = (e: any): boolean => {
  if (!e) return true;
  if (ENDED_ENROLLMENT_STATUSES.includes(String(e.status || "").trim())) return true;
  if (e.end_date) return true;
  return false;
};


const safeParseIds = (raw: any): number[] => {
  if (!raw) return [];
  try {
    let val = raw;
    if (typeof val === 'string') {
      if (val === "null" || val.trim() === "") return [];
      val = JSON.parse(val);
    }
    if (Array.isArray(val)) return val.map(Number);
  } catch (err) {
    return [];
  }
  return [];
};

const getTodayKST = () => {
  const d = new Date();
  d.setHours(d.getHours() + 9);
  return d.toISOString().split('T')[0];
};

type TestSubTabId = "weekly" | "weekly_incorrect" | "midterm" | "quarterly";

function classifyStudentTestSubTab(master: any): TestSubTabId | null {
  if (!master) return null;
  const typeStr = String(master.exam_type || "").normalize("NFC").trim();
  const titleStr = String(master.title || "").normalize("NFC").trim();
  const subTitleStr = String(master.sub_title || "").normalize("NFC").trim();
  const tagsStr = String(master.exam_tags || "").normalize("NFC").trim();

  // 1) 미완료과제 · 과제 · 진단평가(입학테스트) · [통합] 누적 오답 클리닉 제외
  if (
    typeStr === "미완료과제" ||
    /^\[미완료\s*과제\]/.test(titleStr) ||
    /미완료\s*프린트/.test(titleStr)
  ) {
    return null;
  }
  if (["과제", "과제프린트", "과제오답유사"].includes(typeStr)) {
    return null;
  }
  if (
    ["입학테스트", "진단평가"].some(
      (kw) =>
        typeStr.includes(kw) ||
        titleStr.includes(kw) ||
        subTitleStr.includes(kw) ||
        tagsStr.includes(kw)
    )
  ) {
    return null;
  }
  if (titleStr.includes("[통합]") || subTitleStr === "누적 오답 모음") {
    return null;
  }

  // 2) n주차 오답 (주간테스트에 섞이지 않도록 최우선 판별)
  const combinedText = `${titleStr} ${subTitleStr} ${typeStr}`;
  const hasWeekKeyword = /([0-9xX]+\s*주차|[0-9]+\s*주|주차|주간)/.test(combinedText);
  const hasWrongKeyword = /오답\s*(?:프린트|클리닉|노트|유사)?/.test(combinedText);
  if (
    (hasWeekKeyword && hasWrongKeyword) ||
    (["오답프린트", "오답"].includes(typeStr) && !/과제|중간평가|분기평가|단원평가/.test(titleStr))
  ) {
    return "weekly_incorrect";
  }

  // 3) 분기평가
  const isQuarterly =
    !/오답/.test(titleStr) &&
    (typeStr === "분기평가" ||
      typeStr === "분기테스트" ||
      typeStr.includes("분기평가") ||
      typeStr.includes("분기테스트") ||
      (!["주간테스트", "중간평가", "중간테스트", "단원평가"].includes(typeStr) &&
        (titleStr.includes("분기평가") ||
          titleStr.includes("분기테스트") ||
          subTitleStr.includes("분기평가") ||
          tagsStr.includes("분기평가"))));
  if (isQuarterly) return "quarterly";

  // 4) 중간평가
  const isMidterm =
    !/오답/.test(titleStr) &&
    (typeStr === "중간평가" ||
      typeStr === "중간테스트" ||
      typeStr.includes("중간평가") ||
      typeStr.includes("중간테스트") ||
      (!["주간테스트", "분기평가", "분기테스트", "단원평가"].includes(typeStr) &&
        (titleStr.includes("중간평가") ||
          titleStr.includes("중간테스트") ||
          subTitleStr.includes("중간평가") ||
          tagsStr.includes("중간평가"))));
  if (isMidterm) return "midterm";

  // 5) 주간테스트
  const isWeekly =
    !/오답/.test(titleStr) &&
    (typeStr === "주간테스트" ||
      /[0-9xX]+\s*주차\s*(?:평가|테스트)/.test(titleStr) ||
      /[0-9xX]+\s*주차\s*(?:평가|테스트)/.test(subTitleStr));
  if (isWeekly) return "weekly";

  return null;
}

function stripStudentPrefixFromTitle(rawTitle: string, studentName?: string): string {
  let t = String(rawTitle || "").trim();
  if (!t) return "";
  if (studentName) {
    const escaped = studentName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    t = t.replace(new RegExp(`^\\[${escaped}\\]\\s*`), "").trim();
  }
  if (!t.startsWith("[통합]") && !t.startsWith("[미완료")) {
    t = t.replace(/^\[[^\]]{1,12}\]\s*/, "").trim();
  }
  return t;
}

function extractExamWeekNumber(title?: string, subTitle?: string): number | null {
  const src = `${title || ""} ${subTitle || ""}`;
  const mSpecific = src.match(/(\d+)\s*주차\s*(?:평가|테스트|주간|오답)/);
  if (mSpecific) return parseInt(mSpecific[1], 10);
  const mAny = src.match(/(\d+)\s*주차/);
  if (mAny) return parseInt(mAny[1], 10);
  return null;
}

function TabInitHandler({
  setActiveTab,
  setActiveExamSubTab,
}: {
  setActiveTab: (tab: string) => void;
  setActiveExamSubTab: (sub: TestSubTabId) => void;
}) {
  const searchParams = useSearchParams();
  const tabParam = searchParams.get("tab");
  const subParam = searchParams.get("sub");
  useEffect(() => {
    if (tabParam && tabParam !== "clinic") setActiveTab(tabParam);
    if (
      subParam === "weekly" ||
      subParam === "weekly_incorrect" ||
      subParam === "midterm" ||
      subParam === "quarterly"
    ) {
      setActiveExamSubTab(subParam);
    }
  }, [tabParam, subParam, setActiveTab, setActiveExamSubTab]);
  return null;
}

// ---------------------------------------------------------
// 2. 메인 페이지 컴포넌트 (데이터 로딩 및 상태 관리)
// ---------------------------------------------------------
export default function StudentDetailPage() {
  const params = useParams();
  const router = useRouter();
  const studentId = params.id as string;

  const [currentUser, setCurrentUser] = useState({ instId: "", name: "", isAdmin: false });
  const [activeTab, setActiveTab] = useState<string>("info");
  const [activeExamSubTab, setActiveExamSubTab] = useState<TestSubTabId>("weekly");

  const handleSelectTab = (nextTab: string) => {
    setActiveTab(nextTab);
    if (typeof window !== "undefined") {
      try {
        const paramsObj = new URLSearchParams(window.location.search);
        paramsObj.set("tab", nextTab);
        if (nextTab === "exam") {
          paramsObj.set("sub", activeExamSubTab);
        } else {
          paramsObj.delete("sub");
        }
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}?${paramsObj.toString()}`
        );
      } catch {}
    }
  };

  const handleSelectExamSubTab = (nextSub: TestSubTabId) => {
    setActiveExamSubTab(nextSub);
    if (typeof window !== "undefined") {
      try {
        const paramsObj = new URLSearchParams(window.location.search);
        paramsObj.set("tab", "exam");
        paramsObj.set("sub", nextSub);
        window.history.replaceState(
          null,
          "",
          `${window.location.pathname}?${paramsObj.toString()}`
        );
      } catch {}
    }
  };
  const [isNotFound, setIsNotFound] = useState(false);
  const [allowedActions, setAllowedActions] = useState<string[]>([]);
  const [isPermLoaded, setIsPermLoaded] = useState(false);

  // 데이터 상태
  const [student, setStudent] = useState<any>(null);
  const [enrollments, setEnrollments] = useState<any[]>([]);
  const [allClasses, setAllClasses] = useState<any[]>([]);
  const [consultLogs, setConsultLogs] = useState<any[]>([]);
  const [attendances, setAttendances] = useState<any[]>([]);
  const [progressBooks, setProgressBooks] = useState<any[]>([]);
  const [mainTextbooks, setMainTextbooks] = useState<any[]>([]);
  const [examResultsBySubTab, setExamResultsBySubTab] = useState<Record<TestSubTabId, any[]>>({
    weekly: [],
    weekly_incorrect: [],
    midterm: [],
    quarterly: [],
  });
  const [categoryAnalysisBySubTab, setCategoryAnalysisBySubTab] = useState<
    Record<"weekly" | "weekly_incorrect", any[]>
  >({
    weekly: [],
    weekly_incorrect: [],
  });
  const [periodicReportsBySubTab, setPeriodicReportsBySubTab] = useState<
    Record<"midterm" | "quarterly", any[]>
  >({
    midterm: [],
    quarterly: [],
  });
  const [isExamLoading, setIsExamLoading] = useState<boolean>(false);
  const [hwList, setHwList] = useState<any[]>([]);
  const [lessonLogList, setLessonLogList] = useState<any[]>([]);
  const [isLessonLogLoading, setIsLessonLogLoading] = useState<boolean>(false);
  const [parentAvatarUrl, setParentAvatarUrl] = useState<string | null>(null);
  const [makeupList, setMakeupList] = useState<any[]>([]); // 🌟 보강 데이터 상태 추가
  const [billingList, setBillingList] = useState<any[]>([]);
  const [msgHistory, setMsgHistory] = useState<{ dbLogs: any[]; solapiLogs: any[]; trackedPhones: string[] }>({
    dbLogs: [],
    solapiLogs: [],
    trackedPhones: [],
  });
  const [isMsgLoading, setIsMsgLoading] = useState<boolean>(false);
  const [schoolExams, setSchoolExams] = useState<any[]>([]);

  // 모달 및 폼 상태
  const [isEditModalOpen, setIsEditModalOpen] = useState(false);
  const [isConsultModalOpen, setIsConsultModalOpen] = useState(false);
  const [isBillingModalOpen, setIsBillingModalOpen] = useState(false);
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [isReEnrollModalOpen, setIsReEnrollModalOpen] = useState(false);
  const [isSchoolExamModalOpen, setIsSchoolExamModalOpen] = useState(false);
  const [selectedConsultLog, setSelectedConsultLog] = useState<any>(null);
  const [payFormInit, setPayFormInit] = useState<any>(null);
  const [reEnrollForm, setReEnrollForm] = useState({ classId: "", startDate: getTodayKST() });
  const [schoolExamForm, setSchoolExamForm] = useState({ year: new Date().getFullYear(), semester: 1, examType: "중간고사", subject: "수학", score: "" });
  const [isSavingSchoolExam, setIsSavingSchoolExam] = useState(false);
  const [isSubmittingReEnroll, setIsSubmittingReEnroll] = useState(false);

  // 달력 & 출결 상태
  const [calYear, setCalYear] = useState(new Date().getFullYear());
  const [calMonth, setCalMonth] = useState(new Date().getMonth());
  const [selectedDate, setSelectedDate] = useState<string | null>(getTodayKST());
  const [attendForm, setAttendForm] = useState({ id: "", status: "출석", checkIn: "", checkOut: "", remark: "" });

  useEffect(() => {
    if (typeof window !== "undefined") {
      const instId = localStorage.getItem("logica_instructor_id") || "";
      const name = localStorage.getItem("logica_instructor_name") || "시스템";
      const role = localStorage.getItem("logica_instructor_role") || "";
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const isAdmin = ["ADMIN", "MANAGER", "PRINCIPAL"].includes(role.toUpperCase()) || pos.includes("원장") || pos.includes("실장");
      setCurrentUser({ instId, name, isAdmin });
    }
    if (studentId) {
      loadPermissions(); 
      loadInitialData();
      loadClasses();
    }
  }, [studentId]);

  useEffect(() => {
    if (studentId && student) {
      loadConsultLogs();
      loadAttendance();
    }
  }, [studentId, student, calYear, calMonth]);

  useEffect(() => {
    if (activeTab === "billing") loadBillings();
    if (activeTab === "messages") loadMessageHistory();
    if (activeTab === "exam") { loadAllTestTabData(); loadSchoolExams(); }
    if (activeTab === "hw") loadHwList();
    if (activeTab === "lesson_log") loadLessonLogs();
    if (activeTab === "makeup") loadMakeupList(); // 🌟 보강 데이터 로드 함수 호출
  }, [activeTab]);

  useEffect(() => {
    if (selectedDate) {
      const record = attendances.find(a => a.attendance_date === selectedDate);
      if (record) {
        let st = record.status;
        if (!['조퇴', '결석', '지각'].includes(st) && (st === '등원' || record.check_in_time)) {
          st = '출석';
        }
        setAttendForm({ 
          id: record.attendance_id, 
          status: st || "출석", 
          checkIn: formatTimeForInput(record.check_in_time), 
          checkOut: formatTimeForInput(record.check_out_time), 
          remark: record.remark || "" 
        });
      } else {
        setAttendForm({ id: "", status: "출석", checkIn: "", checkOut: "", remark: "" });
      }
    }
  }, [selectedDate, attendances]);

  const loadPermissions = async () => {
    try {
      const role = localStorage.getItem("logica_instructor_role") || "TEACHER";
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const tId = localStorage.getItem("logica_tenant_id");
      const isTeacherMode = role === "TEACHER";
      const isSA =
        !isTeacherMode &&
        (role === "SUPER_ADMIN" || pos.includes("최고관리자") || pos.includes("대장"));
      const isPrin =
        !isTeacherMode &&
        (role === "ADMIN" || (pos.includes("원장") && !pos.includes("부원장")));

      if (isSA) {
        setAllowedActions([
          "action_view_consult",
          "action_view_exam",
          "action_view_clinic",
          "action_edit_attend",
          "action_view_diagnosis_profile",
        ]);
        return;
      }

      const baseActions = isPrin
        ? ["action_view_consult", "action_view_exam", "action_view_clinic", "action_edit_attend"]
        : [];

      if (tId) {
        const { data } = await supabase
          .from("tenant_role_permissions")
          .select("allowed_menus")
          .eq("tenant_id", tId)
          .eq("role_name", role)
          .maybeSingle();
        const dbMenus: string[] = Array.isArray(data?.allowed_menus) ? data.allowed_menus : [];
        if (isPrin) {
          // 원장도 학습 프로필 진단(action_view_diagnosis_profile)은 최고관리자가 권한 관리에서 명시적으로 허용했을 때만 열람 가능
          const merged = new Set(baseActions);
          if (dbMenus.includes("action_view_diagnosis_profile")) {
            merged.add("action_view_diagnosis_profile");
          }
          setAllowedActions(Array.from(merged));
        } else {
          setAllowedActions(dbMenus);
        }
      } else if (isPrin) {
        setAllowedActions(baseActions);
      }
    } finally {
      setIsPermLoaded(true);
    }
  };

  useEffect(() => {
    if (isPermLoaded && activeTab === "profile" && !allowedActions.includes("action_view_diagnosis_profile")) {
      setActiveTab("info");
    }
  }, [isPermLoaded, activeTab, allowedActions]);

  const loadInitialData = async () => {
    try {
      const { data: stuData, error } = await supabase.from("student").select("*, parent(*)").eq("student_id", studentId).maybeSingle();
      if (error) console.error("데이터 로딩 오류:", error);
      if (!stuData) { setIsNotFound(true); return; }
      setStudent(stuData);

      const parentObj: any = unwrap(stuData.parent);
      if (parentObj) {
        const directImg =
          parentObj.profile_image_url ||
          parentObj.profile_image_url_2 ||
          parentObj.profile_image_url_3 ||
          null;
        if (directImg && String(directImg).startsWith("http")) {
          setParentAvatarUrl(directImg);
        }
        if (parentObj.parent_id) {
          getParentProfileAction(parentObj.parent_id)
            .then((res) => {
              if (res.success && res.profileImageUrl) {
                setParentAvatarUrl(res.profileImageUrl);
              }
            })
            .catch(() => {});
        }
      }

      const { data: enrollData } = await supabase.from("enrollment")
        .select("enrollment_id, class_id, start_date, end_date, status, class(name)")
        .eq("student_id", studentId).order("start_date", { ascending: false });

      const inconsistentIds = (enrollData || [])
        .filter((e: any) => e.end_date && e.status !== "수강종료" && e.enrollment_id)
        .map((e: any) => e.enrollment_id);
      if (inconsistentIds.length > 0) {
        await supabase.from("enrollment").update({ status: "수강종료" }).in("enrollment_id", inconsistentIds);
      }

      const normalizedEnrolls = (enrollData || []).map((e: any) =>
        e.end_date && e.status !== "수강종료" ? { ...e, status: "수강종료" } : e
      );
      setEnrollments(normalizedEnrolls);
      if (normalizedEnrolls.length > 0) {
        const activeClassIds = new Set(
          normalizedEnrolls.filter((e: any) => !isEndedEnrollment(e)).map((e: any) => e.class_id)
        );
        loadProgressData(normalizedEnrolls.map((e: any) => e.class_id), activeClassIds);
      } else {
        setProgressBooks([]);
        setMainTextbooks([]);
      }
    } catch (error) { console.error("로딩 에러:", error); }
  };

  const loadClasses = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let query = supabase.from("class").select("class_id, code, name, level_name, instructor(name)").neq("status", "종료").neq("status", "폐강");
    if (tId) query = query.eq("tenant_id", tId);
    const { data } = await query.order("name");
    setAllClasses(data || []);
  };

  const loadConsultLogs = async () => {
    const { data: regularLogs } = await supabase.from("consultation_log").select("*, instructor(name)").eq("student_id", studentId).order("created_at", { ascending: false }).limit(200);
    const { data: admissionLogs } = await supabase.from("admission_application").select("application_id, counseling_memo, test_result, created_at, admission_session(title)").eq("student_id", studentId).not("counseling_memo", "is", null);

    const formattedAdmissionLogs = (admissionLogs || []).filter((app: any) => app.counseling_memo && app.counseling_memo.trim() !== "").map((app: any) => ({
      consultation_log_id: `admission_${app.application_id}`,
      consultation_type: "입학 상담", contact_method: "방문/테스트",
      content: `[결과: ${app.test_result}]\n${app.counseling_memo}`, created_at: app.created_at, instructor: { name: "입학 담당" }, is_admission: true
    }));

    const mappedRegularLogs = (regularLogs || []).map((log: any) => ({
      ...log, id: log.consultation_log_id, log_id: log.consultation_log_id
    }));

    const combinedLogs = [...mappedRegularLogs, ...formattedAdmissionLogs].sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
    setConsultLogs(combinedLogs);
  };

  const loadAttendance = async () => {
    const prevStartDate = new Date(calYear, calMonth - 1, 1).toISOString().split('T')[0];
    const endDate = new Date(calYear, calMonth + 1, 0).toISOString().split('T')[0];
    const { data } = await supabase.from("attendance").select("*").eq("student_id", studentId).gte("attendance_date", prevStartDate).lte("attendance_date", endDate);
    setAttendances(data || []);
  };

  const loadProgressData = async (classIds: string[], activeClassIds?: Set<string>) => {
    if (classIds.length === 0) { setProgressBooks([]); setMainTextbooks([]); return; }
    const { data: cbDataRaw } = await supabase.from('class_textbook').select('*, textbook(*), class(name)').in('class_id', classIds);

    // 🌟 과정 구분선 라벨용: 이전 반 이력을 포함한 모든 주교재 목록 보존
    const extractedMainBooks = (cbDataRaw || [])
      .map((cb: any) => {
        const tb = unwrap(cb?.textbook);
        const cls = unwrap(cb?.class);
        return {
          class_textbook_id: cb.class_textbook_id,
          class_id: cb.class_id,
          book_id: cb.book_id,
          title: String(tb?.title || "").trim(),
          book_type: String(tb?.book_type || "").trim(),
          status: String(cb.status || "").trim(),
          start_date: cb.start_date || null,
          target_end_date: cb.target_end_date || null,
          actual_end_date: cb.actual_end_date || null,
          created_at: cb.created_at || null,
          className: String(cls?.name || "").trim(),
        };
      })
      .filter((b: any) => {
        if (!b.title) return false;
        if (["워크북", "과제", "부교재", "연산", "테스트"].includes(b.book_type)) return false;
        if (["주교재", "본교재", "개념서", "심화서"].includes(b.book_type)) return true;
        return !/워크북|WORKBOOK|연산|부교재|추가문제|쌍둥이|유사|클리닉|오답/i.test(b.title);
      });
    setMainTextbooks(extractedMainBooks);

    const cbData = (cbDataRaw || []).filter((cb: any) => {
      if (cb.status === '완료') return true;
      return !activeClassIds || activeClassIds.has(cb.class_id);
    });
    if (!cbData || cbData.length === 0) { setProgressBooks([]); return; }

    const bookIds = cbData.map((cb: any) => cb.book_id);
    // 🌟 [버그 픽스] 여러 교재 문항을 함께 조회하므로 1000행 제한 우회
    const qData: any[] = [];
    for (let from = 0; ; from += 1000) {
      const { data } = await supabase.from('textbook_question').select('tq_id, book_id, page_number').in('book_id', bookIds).range(from, from + 999);
      if (!data || data.length === 0) break;
      qData.push(...data);
      if (data.length < 1000) break;
    }

    // 🌟 [중간 합류] 이 학생의 반·교재별 시작 페이지 (조회 실패 시 처음부터)
    const startPageMap: Record<string, number> = {};
    const { data: spRows, error: spErr } = await supabase.from('student_textbook_start')
      .select('class_id, book_id, start_page')
      .eq('student_id', studentId)
      .in('class_id', classIds);
    if (spErr) console.warn("시작 페이지 조회 실패(무시하고 진행):", spErr.message);
    (spRows || []).forEach((r: any) => { startPageMap[`${r.class_id}_${r.book_id}`] = Number(r.start_page); });
    const { data: assignments } = await supabase.from('homework_assignment').select('homework_id, book_id, target_questions, target_student_id, class_id').in('book_id', bookIds).in('class_id', classIds);
    const { data: results } = await supabase.from('student_homework_result').select('homework_id, status, completed_tq_ids').eq('student_id', studentId);

    const resultMap = new Map(results?.map((r: any) => [r.homework_id, r]));
    const statusMap: Record<string, 'done' | 'homework'> = {}; 
    
    assignments?.forEach((hw: any) => {
       const isTarget = !hw.target_student_id || hw.target_student_id === studentId;
       if (!isTarget) return;
       const res = resultMap.get(hw.homework_id);
       const targetQs = safeParseIds(hw.target_questions);
       const completedQs = res ? safeParseIds(res.completed_tq_ids) : [];
       targetQs.forEach(tq => { if (!statusMap[tq]) statusMap[tq] = 'homework'; });
       completedQs.forEach(tq => { statusMap[tq] = 'done'; });
    });

    const books = cbData.map((cb: any) => {
       const bQs = qData?.filter((q: any) => q.book_id === cb.book_id) || [];
       const pageMap: Record<number, number[]> = {};
       bQs.forEach((q: any) => {
          if(!pageMap[q.page_number]) pageMap[q.page_number] = [];
          pageMap[q.page_number].push(q.tq_id);
       });
       const pages = Object.keys(pageMap).map(Number).sort((a,b)=>a-b);
       const pageStatuses: Record<number, string> = {};
       let doneCount = 0;
       const startPage: number | undefined = startPageMap[`${cb.class_id}_${cb.book_id}`];
       const countedCount = startPage !== undefined ? pages.filter(p => p >= startPage).length : pages.length;

       pages.forEach((p: number) => {
          const tqs = pageMap[p];
          const isBeforeStart = startPage !== undefined && p < startPage;
          let d=0, h=0;
          tqs.forEach((tq: any) => { if(statusMap[tq]==='done') d++; else if(statusMap[tq]==='homework') h++; });
          if(d === tqs.length && tqs.length > 0) { pageStatuses[p] = 'done'; if (!isBeforeStart) doneCount++; }
          else if (isBeforeStart) { pageStatuses[p] = 'excluded'; }
          else if(d > 0 || h > 0) { pageStatuses[p] = 'homework'; }
          else { pageStatuses[p] = 'none'; }
       });

       return {
          ...cb, tbTitle: unwrap(cb.textbook)?.title, tbType: unwrap(cb.textbook)?.book_type, className: unwrap(cb.class)?.name,
          pages, pageStatuses, doneCount, countedCount, startPage,
          percent: countedCount > 0 ? Math.min(100, Math.round((doneCount/countedCount)*100)) : 0
       };
    });
    setProgressBooks(books);
  };

  const loadAllTestTabData = async () => {
    setIsExamLoading(true);
    try {
      const portalRes = await getStudentPortalExamDataAction({ studentId });
      if (portalRes && portalRes.success) {
        setExamResultsBySubTab({
          weekly: portalRes.examResultsBySubTab?.weekly || [],
          weekly_incorrect: portalRes.examResultsBySubTab?.weekly_incorrect || [],
          midterm: portalRes.examResultsBySubTab?.midterm || [],
          quarterly: portalRes.examResultsBySubTab?.quarterly || [],
        });
        setCategoryAnalysisBySubTab({
          weekly: portalRes.categoryAnalysisBySubTab?.weekly || [],
          weekly_incorrect: portalRes.categoryAnalysisBySubTab?.weekly_incorrect || [],
        });
        setPeriodicReportsBySubTab({
          midterm: portalRes.periodicReportsBySubTab?.midterm || [],
          quarterly: portalRes.periodicReportsBySubTab?.quarterly || [],
        });
        if (portalRes.mainTextbooks && portalRes.mainTextbooks.length > 0) {
          setMainTextbooks((prev) => (prev && prev.length > 0 ? prev : portalRes.mainTextbooks));
        }
        return;
      }

      const { data: assignments, error } = await supabase
        .from("exam_assignment")
        .select("assignment_id, exam_id, class_id, total_score, status, created_at, exam_master(*)")
        .eq("student_id", studentId)
        .order("created_at", { ascending: false });

      if (error) console.error("시험결과 로드 에러:", error);

      const preStatuses = ["응시전", "미응시", "예정", "대기"];
      const categorized: { assign: any; master: any; subTab: TestSubTabId }[] = [];

      (assignments || []).forEach((a: any) => {
        if (preStatuses.includes(String(a.status || "").trim())) return;
        const master = unwrap(a.exam_master);
        const subTab = classifyStudentTestSubTab(master);
        if (!subTab) return;
        categorized.push({ assign: a, master, subTab });
      });

      if (categorized.length === 0) {
        setExamResultsBySubTab({ weekly: [], weekly_incorrect: [], midterm: [], quarterly: [] });
        setCategoryAnalysisBySubTab({ weekly: [], weekly_incorrect: [] });
        return;
      }

      const examIds = Array.from(
        new Set(categorized.map((c) => c.assign.exam_id).filter(Boolean))
      );

      const [{ data: allAssignmentsForExams }, { data: examItems }, { data: gcData }] =
        await Promise.all([
          supabase
            .from("exam_assignment")
            .select("assignment_id, exam_id, status")
            .in("exam_id", examIds)
            .not("status", "in", '("응시전","미응시","예정","대기")'),
          supabase
            .from("exam_item")
            .select("exam_id, question_id, sort_order, assigned_score")
            .in("exam_id", examIds)
            .order("sort_order"),
          supabase
            .from("master_grading_code")
            .select("code, description, is_correct, score_ratio, admission_ratio"),
        ]);

      const gcMeta: Record<string, any> = {};
      gcData?.forEach((row: any) => {
        if (row.code) gcMeta[row.code] = row;
      });

      const itemsByExam = new Map<string, any[]>();
      examItems?.forEach((it: any) => {
        const k = String(it.exam_id);
        if (!itemsByExam.has(k)) itemsByExam.set(k, []);
        itemsByExam.get(k)!.push(it);
      });

      const examScoreConfigMap = new Map<
        string,
        {
          scoreByQuestionId: Map<string, number>;
          defaultScore: number;
          groupCount: number;
          totalItems: number;
        }
      >();
      categorized.forEach(({ assign, master }) => {
        const k = String(assign.exam_id);
        if (!examScoreConfigMap.has(k)) {
          const items = itemsByExam.get(k) || [];
          const { scoreByQuestionId, groupCount } = buildExamQuestionScoreMap(
            items,
            master?.layout_settings,
            master?.exam_type,
            master?.total_questions || 1
          );
          examScoreConfigMap.set(k, {
            scoreByQuestionId,
            defaultScore: 100 / (groupCount || master?.total_questions || 1),
            groupCount: groupCount || master?.total_questions || items.length || 0,
            totalItems: items.length || master?.total_questions || 0,
          });
        }
      });

      const allAssignIdSet = new Set<any>();
      (allAssignmentsForExams || []).forEach((a: any) => allAssignIdSet.add(a.assignment_id));
      categorized.forEach((c) => allAssignIdSet.add(c.assign.assignment_id));
      const allAssignIds = Array.from(allAssignIdSet);

      let allAnswers: any[] = [];
      for (let i = 0; i < allAssignIds.length; i += 200) {
        const chunk = allAssignIds.slice(i, i + 200);
        const { data: chunkAnswers } = await supabase
          .from("student_answer")
          .select("exam_assignment_id, question_id, grading_code, earned_score, is_correct")
          .in("exam_assignment_id", chunk);
        if (chunkAnswers) allAnswers = allAnswers.concat(chunkAnswers);
      }

      const dedupAnsMap = new Map<string, any>();
      allAnswers.forEach((ans) => {
        if (!ans.grading_code && ans.is_correct == null) return;
        const k = `${ans.exam_assignment_id}_${ans.question_id}`;
        const ex = dedupAnsMap.get(k);
        if (shouldPreferAnswerCandidate(ex, ans, gcMeta)) {
          dedupAnsMap.set(k, ans);
        }
      });

      const assignToExamMap = new Map<any, string>();
      (allAssignmentsForExams || []).forEach((a: any) =>
        assignToExamMap.set(a.assignment_id, String(a.exam_id))
      );
      categorized.forEach(({ assign }) =>
        assignToExamMap.set(assign.assignment_id, String(assign.exam_id))
      );

      const assignCounts: Record<
        string,
        {
          o: number;
          tri: number;
          ro: number;
          to: number;
          tc: number;
          totalAns: number;
          x: number;
          initScore: number;
          finScore: number;
        }
      > = {};
      const myAnswersByAssign = new Map<string, any[]>();
      const myAssignIdSet = new Set(categorized.map((c) => String(c.assign.assignment_id)));

      dedupAnsMap.forEach((ans) => {
        const aId = String(ans.exam_assignment_id);
        if (myAssignIdSet.has(aId)) {
          if (!myAnswersByAssign.has(aId)) myAnswersByAssign.set(aId, []);
          myAnswersByAssign.get(aId)!.push(ans);
        }

        if (!ans.grading_code && ans.is_correct == null) return;
        if (!assignCounts[aId]) {
          assignCounts[aId] = {
            o: 0,
            tri: 0,
            ro: 0,
            to: 0,
            tc: 0,
            totalAns: 0,
            x: 0,
            initScore: 0,
            finScore: 0,
          };
        }
        const c = assignCounts[aId];
        c.totalAns++;
        const exId = assignToExamMap.get(ans.exam_assignment_id) || "";
        const cfg = examScoreConfigMap.get(exId);
        const qScore = cfg?.scoreByQuestionId.get(String(ans.question_id)) ?? cfg?.defaultScore ?? 5;

        const scored = calcInitialExamItemEarned(ans, qScore, gcMeta);
        c.initScore += scored.initEarned;
        c.finScore += scored.finEarned;

        if (scored.isFullInitial) {
          c.o++;
        } else if (scored.isPartialInitial) {
          c.tri++;
        } else if (scored.code === "RO") {
          c.ro++;
        } else if (scored.code === "TO") {
          c.to++;
        } else if (scored.code === "TC") {
          c.tc++;
        } else if (!scored.code || isIncompleteGradeCode(scored.code, gcMeta)) {
          c.x++;
        }
      });

      const examScoreMap = new Map<
        string,
        { initSum: number; finSum: number; count: number }
      >();
      (allAssignmentsForExams || []).forEach((a: any) => {
        const counts = assignCounts[String(a.assignment_id)];
        if (!counts || counts.totalAns === 0) return;

        const initScore = roundScore(counts.initScore);
        const finScore = roundScore(counts.finScore);
        const exKey = String(a.exam_id);

        if (!examScoreMap.has(exKey)) {
          examScoreMap.set(exKey, { initSum: 0, finSum: 0, count: 0 });
        }
        const avgData = examScoreMap.get(exKey)!;
        avgData.initSum += initScore;
        avgData.finSum += finScore;
        avgData.count += 1;
      });

      const groupedResults: Record<TestSubTabId, any[]> = {
        weekly: [],
        weekly_incorrect: [],
        midterm: [],
        quarterly: [],
      };

      const studentDisplayName = student?.name || "";

      categorized.forEach(({ assign, master, subTab }) => {
        const aIdStr = String(assign.assignment_id);
        const counts = assignCounts[aIdStr] || {
          o: 0,
          tri: 0,
          ro: 0,
          to: 0,
          tc: 0,
          totalAns: 0,
          x: 0,
          initScore: 0,
          finScore: 0,
        };
        // 응시중/진행중이면서 채점된 문항도 없고 점수도 없는 배정은 제외
        if (
          ["진행중", "응시중"].includes(String(assign.status || "").trim()) &&
          counts.totalAns === 0 &&
          !(Number(assign.total_score) > 0)
        ) {
          return;
        }

        const originalScore =
          counts.totalAns > 0 ? roundScore(counts.initScore) : roundScore(assign.total_score || 0);
        const finalScore =
          counts.totalAns > 0 ? roundScore(counts.finScore) : roundScore(assign.total_score || 0);

        const exKey = String(assign.exam_id);
        const avgData = examScoreMap.get(exKey);
        const classInitAvg =
          avgData && avgData.count > 0 ? roundScore(avgData.initSum / avgData.count) : originalScore;
        const classFinAvg =
          avgData && avgData.count > 0 ? roundScore(avgData.finSum / avgData.count) : finalScore;

        const rawTitle =
          master?.title ||
          (subTab === "weekly"
            ? "주간테스트"
            : subTab === "weekly_incorrect"
            ? "주차별 오답"
            : subTab === "midterm"
            ? "중간평가"
            : "분기평가");
        const cleanTitle = stripStudentPrefixFromTitle(rawTitle, studentDisplayName) || rawTitle;
        const weekNum = extractExamWeekNumber(cleanTitle, master?.sub_title);
        const cfg = examScoreConfigMap.get(exKey);
        const effectiveDate = master?.exam_date || assign.created_at;
        const totalItemCount = cfg?.totalItems || master?.total_questions || 0;
        const assignStatusStr = String(assign.status || "").trim();
        const isAllResolved =
          ["완료", "채점완료", "최종완료"].includes(assignStatusStr) ||
          (totalItemCount > 0 &&
            counts.o + counts.ro + counts.to + counts.tc >= totalItemCount &&
            counts.x === 0);

        groupedResults[subTab].push({
          assignment_id: assign.assignment_id,
          exam_id: assign.exam_id,
          class_id: assign.class_id || null,
          subTab,
          status: assignStatusStr,
          isAllResolved,
          exam_type: master?.exam_type || "",
          title: cleanTitle,
          raw_title: rawTitle,
          sub_title: master?.sub_title || "",
          major_grade:
            master?.major_grade && master.major_grade !== "공통 과정" ? master.major_grade : "",
          week_num: weekNum,
          main_question_count: cfg?.groupCount || master?.total_questions || 0,
          total_item_count: totalItemCount,
          original_score: originalScore,
          final_score: finalScore,
          oCount: counts.o,
          triCount: counts.tri,
          roCount: counts.ro,
          toCount: counts.to,
          tcCount: counts.tc,
          xCount: counts.x,
          takers: avgData?.count || 1,
          class_init_avg: classInitAvg,
          class_fin_avg: classFinAvg,
          exam_date: master?.exam_date || null,
          effective_date: effectiveDate,
          created_at: assign.created_at,
        });
      });

      // 최신순 정렬 고정
      (Object.keys(groupedResults) as TestSubTabId[]).forEach((k) => {
        groupedResults[k].sort(
          (a, b) =>
            new Date(b.effective_date || b.created_at).getTime() -
            new Date(a.effective_date || a.created_at).getTime()
        );
      });

      setExamResultsBySubTab(groupedResults);

      // 🌟 방사차트 단원별 성취도 분석: 최근 2개월 문항 수 기준 상위 최대 8개 단원 (주간테스트 & n주차 오답)
      const twoMonthsCutoff = new Date();
      twoMonthsCutoff.setMonth(twoMonthsCutoff.getMonth() - 2);
      twoMonthsCutoff.setHours(0, 0, 0, 0);
      const cutoffMs = twoMonthsCutoff.getTime();

      const recentWeeklyAssignIds = groupedResults.weekly
        .filter((r) => new Date(r.effective_date || r.created_at).getTime() >= cutoffMs)
        .map((r) => String(r.assignment_id));
      const recentIncorrectAssignIds = groupedResults.weekly_incorrect
        .filter((r) => new Date(r.effective_date || r.created_at).getTime() >= cutoffMs)
        .map((r) => String(r.assignment_id));

      const targetRecentAssignIds = Array.from(
        new Set([...recentWeeklyAssignIds, ...recentIncorrectAssignIds])
      );

      const qIdsForCatSet = new Set<string>();
      targetRecentAssignIds.forEach((aId) => {
        (myAnswersByAssign.get(aId) || []).forEach((ans) => {
          if (ans.question_id) qIdsForCatSet.add(String(ans.question_id));
        });
      });

      const qIdsForCat = Array.from(qIdsForCatSet);
      if (qIdsForCat.length === 0) {
        setCategoryAnalysisBySubTab({ weekly: [], weekly_incorrect: [] });
        return;
      }

      let questions: any[] = [];
      for (let i = 0; i < qIdsForCat.length; i += 200) {
        const chunk = qIdsForCat.slice(i, i + 200);
        const { data: qData } = await supabase
          .from("question_db")
          .select("question_id, taxonomy_id, item_id")
          .in("question_id", chunk);
        if (qData) questions = questions.concat(qData);
      }

      const qTaxMap = new Map<string, string>();
      const rawTaxSet = new Set<string>();
      questions.forEach((q) => {
        const tid = String(q.taxonomy_id || q.item_id || "").trim().toUpperCase();
        if (!tid || tid === "미분류" || tid === "NULL" || tid === "UNDEFINED") return;
        qTaxMap.set(String(q.question_id), tid);
        rawTaxSet.add(tid);
      });

      const rawTaxArr = Array.from(rawTaxSet);
      if (rawTaxArr.length === 0) {
        setCategoryAnalysisBySubTab({ weekly: [], weekly_incorrect: [] });
        return;
      }

      const itemToCat = new Map<string, string>();
      const catIdsToFetch = new Set<string>();
      const d4PrefixFallbackCodes = new Set<string>();

      for (let i = 0; i < rawTaxArr.length; i += 150) {
        const chunk = rawTaxArr.slice(i, i + 150);
        const { data: mItems } = await supabase
          .from("master_item")
          .select("item_id, category_id")
          .in("item_id", chunk);
        mItems?.forEach((row: any) => {
          const iId = String(row.item_id || "").trim().toUpperCase();
          const cId = String(row.category_id || "").trim().toUpperCase();
          if (iId && cId) {
            itemToCat.set(iId, cId);
            catIdsToFetch.add(cId);
          }
        });
        chunk.forEach((tid) => {
          if (!itemToCat.has(tid)) {
            const parts = tid.split("-");
            if (parts.length >= 6 || (parts.length >= 4 && /^\d{3}$/.test(parts[parts.length - 1]))) {
              const parentCat = parts.slice(0, -1).join("-");
              itemToCat.set(tid, parentCat);
              catIdsToFetch.add(parentCat);
            }
            catIdsToFetch.add(tid);
            if (parts.length >= 2) {
              d4PrefixFallbackCodes.add(parts.slice(0, 2).join("-"));
            }
          }
        });
      }

      const catIdsArr = Array.from(catIdsToFetch);
      const catById = new Map<string, any>();
      for (let i = 0; i < catIdsArr.length; i += 150) {
        const chunk = catIdsArr.slice(i, i + 150);
        const { data: mCats } = await supabase
          .from("master_category")
          .select("category_id, depth1, depth2, depth3, depth4, depth5")
          .in("category_id", chunk);
        mCats?.forEach((rawC: any) => {
          const c = normalizeMasterCategoryRow(rawC);
          catById.set(String(c.category_id || "").trim().toUpperCase(), c);
        });
      }

      // 직접 매칭되지 않은 구형 코드에 대해서만 prefix(E411-01-%) 폴백 조회
      const unresolvedPrefixes = Array.from(d4PrefixFallbackCodes).filter((prefix) => {
        return !rawTaxArr.some((tid) => {
          if (!tid.startsWith(prefix)) return false;
          const cId = itemToCat.get(tid) || tid;
          return catById.has(cId);
        });
      });
      const prefixFallbackName = new Map<string, string>();
      if (unresolvedPrefixes.length > 0) {
        await Promise.all(
          unresolvedPrefixes.map(async (prefix) => {
            try {
              const { data: likeData } = await supabase
                .from("master_category")
                .select("category_id, depth3, depth4")
                .like("category_id", `${prefix}-%`)
                .limit(1);
              if (likeData && likeData.length > 0) {
                const norm = normalizeMasterCategoryRow(likeData[0]);
                if (norm.depth4 || norm.depth3) {
                  prefixFallbackName.set(prefix, norm.depth4 || norm.depth3);
                }
              }
            } catch {}
          })
        );
      }

      const resolveQuestionUnit = (qId: string): { key: string; name: string } | null => {
        const tid = qTaxMap.get(qId);
        if (!tid) return null;
        const cId = itemToCat.get(tid) || tid;
        const cat = catById.get(cId) || catById.get(tid);
        if (cat) {
          const unitName = String(cat.depth4 || cat.depth3 || cat.depth2 || "").trim();
          if (unitName) {
            const unitKey = `${cat.depth1 || ""}|${cat.depth2 || ""}|${unitName}`;
            return { key: unitKey, name: unitName };
          }
        }
        const parts = tid.split("-");
        const prefix = parts.length >= 2 ? parts.slice(0, 2).join("-") : tid;
        const fbName = prefixFallbackName.get(prefix);
        if (fbName) return { key: prefix, name: fbName };
        return null;
      };

      const buildTop8CategoryAnalysis = (assignIds: string[]) => {
        const aggMap = new Map<
          string,
          { code: string; name: string; total: number; initCorrect: number; finCorrect: number }
        >();

        assignIds.forEach((aId) => {
          (myAnswersByAssign.get(aId) || []).forEach((a) => {
            const unit = resolveQuestionUnit(String(a.question_id));
            if (!unit) return;

            if (!aggMap.has(unit.key)) {
              aggMap.set(unit.key, {
                code: unit.key,
                name: unit.name,
                total: 0,
                initCorrect: 0,
                finCorrect: 0,
              });
            }
            const obj = aggMap.get(unit.key)!;
            obj.total += 1;

            if (a.grading_code === "O") {
              obj.initCorrect += 1;
              obj.finCorrect += 1;
            } else if (a.grading_code === "RO" || a.grading_code === "TO") {
              obj.finCorrect += 1;
            } else if (!a.grading_code && a.is_correct) {
              obj.initCorrect += 1;
              obj.finCorrect += 1;
            }
          });
        });

        // 최근 2달간 문항 수(total) 기준 내림차순 정렬 후 최대 8개 항목 제한
        return Array.from(aggMap.values())
          .map((d) => ({
            ...d,
            initial_rate: d.total > 0 ? Math.round((d.initCorrect / d.total) * 100) : 0,
            final_rate: d.total > 0 ? Math.round((d.finCorrect / d.total) * 100) : 0,
          }))
          .sort((a, b) => b.total - a.total || a.code.localeCompare(b.code, "ko", { numeric: true }))
          .slice(0, 8);
      };

      setCategoryAnalysisBySubTab({
        weekly: buildTop8CategoryAnalysis(recentWeeklyAssignIds),
        weekly_incorrect: buildTop8CategoryAnalysis(recentIncorrectAssignIds),
      });
    } catch (err) {
      console.error("테스트 성적 데이터 로드 실패:", err);
      setExamResultsBySubTab({ weekly: [], weekly_incorrect: [], midterm: [], quarterly: [] });
      setCategoryAnalysisBySubTab({ weekly: [], weekly_incorrect: [] });
      setPeriodicReportsBySubTab({ midterm: [], quarterly: [] });
    } finally {
      setIsExamLoading(false);
    }
  };

  const loadHwList = async () => {
    const { data } = await supabase.from("student_homework_result").select("status, completed_tq_ids, checked_at, homework_assignment(homework_title, target_questions, created_at, due_date, textbook(title, book_type))").eq("student_id", studentId).order("checked_at", { ascending: false });
    setHwList(data || []);
  };

  const loadLessonLogs = async () => {
    setIsLessonLogLoading(true);
    try {
      const classIds = Array.from(
        new Set((enrollments || []).map((e: any) => e.class_id).filter(Boolean))
      ) as string[];
      const res = await getStudentPortalExtraDataAction({
        studentId,
        classIds,
      });

      let rawLogs: any[] = [];
      if (res.success && res.lessonLogs) {
        rawLogs = res.lessonLogs;
      } else if (classIds.length > 0) {
        const { data } = await supabase
          .from("daily_lesson_log")
          .select(
            "lesson_log_id, class_id, actual_date, homework_desc, instructor_note, class(name), lesson_log_student_comment(student_id, comment)"
          )
          .in("class_id", classIds)
          .order("actual_date", { ascending: false });
        rawLogs = data || [];
      }

      const classMap = new Map<string, string>();
      (enrollments || []).forEach((e: any) => {
        const cName = unwrap(e.class)?.name;
        if (e.class_id && cName) classMap.set(String(e.class_id), cName);
      });

      const parsed = rawLogs
        .map((log: any) => {
          const desc = log.homework_desc || "";
          const progressMatch = desc.match(
            /\[📖 오늘의 진도\]\n([\s\S]*?)(?=\n\n\[📝 공통 과제\]|\n\n\[🧑‍🎓 개별 과제\]|$)/
          );
          const hwMatch = desc.match(
            /\[📝 공통 과제\]\n([\s\S]*?)(?=\n\n\[🧑‍🎓 개별 과제\]|$)/
          );
          const pDesc = progressMatch ? progressMatch[1].trim() : "";
          let hDesc = hwMatch ? hwMatch[1].trim() : "";
          if (!progressMatch && !hwMatch && desc.trim()) {
            hDesc = desc.trim();
          }
          const myComment = (log.lesson_log_student_comment || []).find(
            (c: any) => String(c.student_id) === String(studentId)
          );
          const cName =
            unwrap(log.class as any)?.name ||
            classMap.get(String(log.class_id)) ||
            "수업";

          return {
            ...log,
            className: cName,
            parsed_progress: pDesc,
            parsed_homework: hDesc,
            my_individual_comment: myComment ? myComment.comment : null,
          };
        })
        .filter(
          (l: any) =>
            l.parsed_progress ||
            l.parsed_homework ||
            l.my_individual_comment ||
            (l.instructor_note && String(l.instructor_note).trim() !== "")
        );

      setLessonLogList(parsed);
    } catch (e) {
      console.error("수업일지 로드 실패:", e);
    } finally {
      setIsLessonLogLoading(false);
    }
  };

  // 🌟 보강(Makeup) 데이터를 불러오는 함수 추가
  const loadMakeupList = async () => {
    const { data } = await supabase
      .from("individual_makeup")
      .select("*, instructor(name)")
      .eq("student_id", studentId)
      .order("schedule_date", { ascending: false });
    setMakeupList(data || []);
  };

  const loadBillings = async () => {
    const { data } = await supabase.from("academy_billing").select("*, class(name)").eq("student_id", studentId).order("billing_month", { ascending: false }).limit(200);
    setBillingList(data || []);
  };

  const loadMessageHistory = async () => {
    setIsMsgLoading(true);
    try {
      const parentObj: any = unwrap(student?.parent);
      const phones = [
        student?.phone,
        parentObj?.phone,
        parentObj?.phone_2,
        parentObj?.phone_3,
      ].filter(Boolean) as string[];

      const res = await getStudentMessageHistoryAction({
        studentId,
        studentName: student?.name || "",
        phones,
      });

      if (res.success) {
        setMsgHistory({
          dbLogs: res.dbLogs || [],
          solapiLogs: res.solapiLogs || [],
          trackedPhones: res.trackedPhones || [],
        });
      }
    } catch (e) {
      console.error("발송 내역 로드 실패:", e);
    } finally {
      setIsMsgLoading(false);
    }
  };

  const loadSchoolExams = async () => {
    const { data } = await supabase.from("student_school_exam").select("*").eq("student_id", studentId).order("year", { ascending: false }).order("semester", { ascending: false }).order("exam_type", { ascending: true });
    setSchoolExams(data || []);
  };

  // 핸들러 함수들
  const handleSaveSchoolExam = async (e: React.FormEvent) => {
    e.preventDefault(); setIsSavingSchoolExam(true);
    try {
      const tId = localStorage.getItem("logica_tenant_id");
      await supabase.from("student_school_exam").insert({ student_id: studentId, year: schoolExamForm.year, semester: schoolExamForm.semester, examType: schoolExamForm.examType, subject: schoolExamForm.subject, score: parseFloat(schoolExamForm.score), tenant_id: tId });
      alert("학교 내신 성적이 등록되었습니다.");
      setIsSchoolExamModalOpen(false); setSchoolExamForm({ ...schoolExamForm, score: "" }); loadSchoolExams();
    } catch (error: any) { alert("저장 실패"); } finally { setIsSavingSchoolExam(false); }
  };

  const deleteSchoolExam = async (id: string) => {
    if (!confirm("삭제하시겠습니까?")) return;
    await supabase.from("student_school_exam").delete().eq("id", id); loadSchoolExams();
  };

  const handleReEnroll = async (e: React.FormEvent) => {
    e.preventDefault(); setIsSubmittingReEnroll(true);
    try {
      const tId = localStorage.getItem("logica_tenant_id");
      await supabase.from("student").update({ status: "재원", updated_at: new Date().toISOString() }).eq("student_id", studentId);
      const existing = enrollments.find((en: any) => String(en.class_id) === String(reEnrollForm.classId));
      if (existing) {
        await supabase.from("enrollment").update({ start_date: reEnrollForm.startDate, end_date: null, status: "수강중" }).eq("enrollment_id", existing.enrollment_id);
      } else {
        await supabase.from("enrollment").insert({ student_id: studentId, class_id: reEnrollForm.classId, start_date: reEnrollForm.startDate, status: "수강중", tenant_id: tId });
      }
      localStorage.setItem("logica_refresh_signal", Date.now().toString());
      alert("재등록 처리 완료"); setIsReEnrollModalOpen(false); loadInitialData(); 
    } catch (err) { alert("실패"); } finally { setIsSubmittingReEnroll(false); }
  };

  const deleteConsultLog = async (targetId: string | number) => {
    if (!confirm("이 기록을 삭제하시겠습니까?")) return;
    if (typeof targetId === 'string' && targetId.startsWith('admission_')) return alert("입학 상담 기록은 입학 관리 메뉴에서 수정/삭제해야 합니다.");
    const res = await deleteConsultLogAction(targetId);
    if (!res.success) alert("삭제 실패: " + res.message); else loadConsultLogs();
  };

  const formatTimeForInput = (isoStr: string | null | undefined) => {
    if (!isoStr) return ""; const d = new Date(isoStr); if (isNaN(d.getTime())) return "";
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  };

  const toIsoString = (timeStr: string, dateStr: string) => {
    if (!timeStr) return null; const [hh, mm] = timeStr.split(':');
    return new Date(`${dateStr}T${hh}:${mm}:00+09:00`).toISOString();
  };

  const handleDateClick = (dateStr: string) => {
    setSelectedDate(dateStr);
  };

  const saveAttendance = async () => {
    if (!selectedDate) return;
    try {
      const { data: enrolls } = await supabase.from('enrollment').select('enrollment_id, class_id, status, end_date').eq('student_id', studentId).order('created_at', { ascending: false });
      const targetEnroll = (enrolls || []).find((en: any) => !isEndedEnrollment(en)) || enrolls?.[0];
      const enrollId = targetEnroll?.enrollment_id;
      const classId = targetEnroll?.class_id || student?.class_id;
      if (!enrollId) return alert("수강 이력이 없습니다.");
      const payload = { student_id: studentId, class_id: classId, enrollment_id: enrollId, attendance_date: selectedDate, status: attendForm.status, check_in_time: toIsoString(attendForm.checkIn, selectedDate), check_out_time: toIsoString(attendForm.checkOut, selectedDate), remark: attendForm.remark };
      if (attendForm.id) await supabase.from('attendance').update(payload).eq('attendance_id', attendForm.id);
      else await supabase.from('attendance').insert(payload);
      alert("출결 기록이 저장되었습니다."); loadAttendance();
    } catch (e) { alert("저장 실패"); }
  };

  const deleteAttendance = async () => {
    if (!attendForm.id || !confirm("해당 날짜의 출결 기록을 삭제하시겠습니까?")) return;
    try {
      await supabase.from('attendance').delete().eq('attendance_id', attendForm.id);
      alert("기록이 삭제되었습니다."); setAttendForm({ id: "", status: "출석", checkIn: "", checkOut: "", remark: "" }); loadAttendance();
    } catch (e) { alert("삭제 실패"); }
  };

  const deleteStudentData = async () => {
    if (!currentUser.isAdmin) return alert("🚫 학생의 모든 데이터를 완전히 삭제하는 기능은 원장 및 관리자만 수행할 수 있습니다.");
    if (!confirm("⚠️ 경고: 학생의 기본 정보뿐만 전적, 출결, 수납 등 모든 기록이 완전히 삭제되며 절대 복구할 수 없습니다.\n\n정말 삭제하시겠습니까?")) return;
    try {
      const res = await deleteStudentCompletely(studentId);
      if (!res.success) {
        alert("삭제 실패: " + res.message);
        return;
      }
      alert("✅ 학생 데이터가 완전히 삭제되었습니다.");
      router.back();
    } catch (error: any) { alert("삭제 실패: " + error.message); }
  };

  const getEnrolledClassNames = () => {
    const activeEnrolls = enrollments.filter((e: any) => !isEndedEnrollment(e));
    const allEnrolledClassNames = Array.from(new Set(activeEnrolls.map((e: any) => unwrap(e.class as any)?.name).filter(Boolean)));
    return allEnrolledClassNames.length > 0 ? allEnrolledClassNames.join(", ") : "미배정";
  };

  // ---------------------------------------------------------
  // 3. 재사용 가능한 UI 블록 렌더링
  // ---------------------------------------------------------
  const calendarDays = useMemo(() => {
    const firstDay = new Date(calYear, calMonth, 1).getDay();
    const daysInMonth = new Date(calYear, calMonth + 1, 0).getDate();
    
    let attendMap: any = {}; 
    attendances.forEach(a => {
      let st = a.status;
      if (!['조퇴', '결석', '지각'].includes(st) && (st === '등원' || a.check_in_time)) {
        st = '출석';
      }
      attendMap[a.attendance_date] = st;
    });
    
    let consultMap: any = {}; 
    consultLogs.forEach(c => consultMap[new Date(c.created_at).toISOString().split('T')[0]] = true);

    const blanks = Array.from({ length: firstDay }).map((_, i) => <div key={`blank-${i}`} className="aspect-square"></div>);
    const days = Array.from({ length: daysInMonth }).map((_, i) => {
      const d = i + 1; const dateStr = `${calYear}-${String(calMonth+1).padStart(2,'0')}-${String(d).padStart(2,'0')}`;
      const status = attendMap[dateStr]; const hasConsult = consultMap[dateStr]; const isActive = dateStr === selectedDate;
      let dotColor = "bg-transparent";
      if (status === "출석") dotColor = "bg-[#10b981]"; else if (status === "지각") dotColor = "bg-[#eab308]";
      else if (status === "조퇴") dotColor = "bg-[#f97316]"; else if (status === "결석") dotColor = "bg-[#ef4444]";
      const bgClass = isActive ? 'bg-brand text-white border-brand shadow-md' : (hasConsult ? 'bg-blue-50 border-blue-200 text-blue-800 hover:bg-blue-100' : 'bg-white border-slate-100 hover:border-slate-300 text-slate-700');
      
      return (
        <div key={d} onClick={() => setSelectedDate(dateStr)} className={`relative aspect-square rounded-lg flex flex-col items-center justify-center font-bold text-[12px] cursor-pointer transition-all border ${bgClass}`}>
          {hasConsult && <span className="absolute -top-1 -right-1 w-3 h-3 bg-blue-500 border-[1.5px] border-white rounded-full shadow-sm z-10" title="상담 기록 있음"></span>}
          <span className="leading-none z-0 mt-0.5">{d}</span>
          <div className={`w-1.5 h-1.5 rounded-full mt-1 ${status && status !== 'NONE' ? dotColor : 'bg-transparent'}`}></div>
        </div>
      );
    });
    return [...blanks, ...days];
  }, [calYear, calMonth, attendances, selectedDate, consultLogs]);

  const attSummary = useMemo(() => {
    let curr = { total: 0, present: 0, leave: 0, absent: 0 }, prev = { total: 0, present: 0, leave: 0, absent: 0 };
    const currStart = new Date(calYear, calMonth, 1).toISOString().split('T')[0], currEnd = new Date(calYear, calMonth + 1, 0).toISOString().split('T')[0];
    const prevStart = new Date(calYear, calMonth - 1, 1).toISOString().split('T')[0], prevEnd = new Date(calYear, calMonth, 0).toISOString().split('T')[0];

    attendances.forEach(a => {
      let st = a.status;
      if (!['조퇴', '결석', '지각'].includes(st) && (st === '등원' || a.check_in_time)) {
        st = '출석';
      }

      if (a.attendance_date >= currStart && a.attendance_date <= currEnd) {
        curr.total++; if (st === "결석") curr.absent++; else if (st === "조퇴") curr.leave++; else if (["출석", "지각"].includes(st)) curr.present++;
      } else if (a.attendance_date >= prevStart && a.attendance_date <= prevEnd) {
        prev.total++; if (st === "결석") prev.absent++; else if (st === "조퇴") prev.leave++; else if (["출석", "지각"].includes(st)) prev.present++;
      }
    });
    return { curr, prev };
  }, [attendances, calYear, calMonth]);

  const renderCalendarBlock = () => (
    <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm w-full flex flex-col items-center">
      <div className="w-full max-w-[260px]">
        <div className="flex justify-between items-center mb-3">
          <h3 className="text-[13px] font-bold text-brand">{calYear}년 {calMonth + 1}월</h3>
          <div className="flex gap-1.5">
            <button onClick={() => { if(calMonth===0){setCalMonth(11); setCalYear(y=>y-1)}else setCalMonth(m=>m-1); setSelectedDate(null); }} className="p-1 rounded bg-slate-50 hover:bg-slate-100 transition-colors"><svg className="w-4 h-4 text-slate-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M15 19l-7-7 7-7"></path></svg></button>
            <button onClick={() => { if(calMonth===11){setCalMonth(0); setCalYear(y=>y+1)}else setCalMonth(m=>m+1); setSelectedDate(null); }} className="p-1 rounded bg-slate-50 hover:bg-slate-100 transition-colors"><svg className="w-4 h-4 text-slate-600" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path strokeLinecap="round" strokeLinejoin="round" strokeWidth="2" d="M9 5l7 7-7 7"></path></svg></button>
          </div>
        </div>
        <div className="grid grid-cols-7 gap-1 text-slate-400 text-xs text-center mb-2 font-bold"><div>일</div><div>월</div><div>화</div><div>수</div><div>목</div><div>금</div><div>토</div></div>
        <div className="grid grid-cols-7 gap-1.5 mb-4">{calendarDays}</div>
        <div className="flex flex-wrap gap-1.5 text-xs font-bold text-slate-500 justify-center bg-slate-50 p-2 rounded-lg border border-slate-100">
          <span className="flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-[#10b981]"></span>출석</span>
          <span className="flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-[#eab308]"></span>지각</span>
          <span className="flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-[#f97316]"></span>조퇴</span>
          <span className="flex items-center gap-1"><span className="w-1.5 h-1.5 rounded-full bg-[#ef4444]"></span>결석</span>
          <span className="flex items-center gap-1"><span className="w-2.5 h-2.5 bg-blue-500 border-[1.5px] border-white shadow-sm rounded-full"></span>상담</span>
        </div>
      </div>
    </div>
  );

  if (isNotFound) return (
    <div className="flex-1 flex flex-col items-center justify-center min-h-[80vh] bg-slate-50 p-10 font-pretendard">
      <div className="bg-white p-8 rounded-2xl shadow-sm border border-slate-200 text-center max-w-md w-full animate-[fadeIn_0.3s_ease-out]">
        <div className="text-5xl mb-4">👻</div><h2 className="text-xl font-bold text-slate-800 mb-2">학생을 찾을 수 없습니다.</h2>
        <button onClick={() => router.back()} className="px-6 py-3 bg-brand text-white font-bold rounded-lg shadow-sm hover:bg-blue-900 transition-colors w-full mt-4">이전 화면으로 돌아가기</button>
      </div>
    </div>
  );

  if (!student) return <div className="p-10 text-center font-bold text-slate-500">데이터를 불러오는 중입니다...</div>;

  const TABS = [
    { id: 'info', name: '상세 정보 및 수강반' },
    ...(allowedActions.includes('action_view_consult') ? [{ id: 'consult', name: '상담 기록' }] : []),
    { id: 'attend', name: '출결 기록' },
    { id: 'progress', name: '진도 기록' },
    ...(allowedActions.includes('action_view_exam') ? [{ id: 'exam', name: '테스트 성적' }] : []),
    { id: 'hw', name: '과제 현황' },
    ...(allowedActions.includes('action_view_diagnosis_profile') ? [{ id: 'profile', name: '🩺 학습 프로필 진단' }] : []),
    { id: 'lesson_log', name: '수업일지' },
    { id: 'makeup', name: '보강 이력' },
    { id: 'billing', name: '수납/청구' },
    { id: 'messages', name: '카톡/문자 내역' }
  ];

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-slate-50 h-full relative overflow-y-auto custom-scroll p-4 pt-20 sm:p-8 sm:pt-24 font-pretendard">
      <Suspense fallback={null}><TabInitHandler setActiveTab={setActiveTab} setActiveExamSubTab={setActiveExamSubTab} /></Suspense>

      <div className="max-w-[1300px] w-full mx-auto space-y-5 pb-20">
        
        <div className="flex justify-between items-start bg-white p-6 rounded-2xl border border-slate-200 shadow-sm relative overflow-hidden shrink-0">
          <div className="absolute top-0 right-0 w-64 h-full bg-gradient-to-l from-blue-50/50 to-transparent"></div>
          <div className="flex items-center gap-5 relative z-10">
            <div className="w-20 h-20 bg-gradient-to-br from-brand to-[#1e3a8a] text-white rounded-full flex items-center justify-center font-bold shadow-md shrink-0 overflow-hidden border-2 border-white">
              {parentAvatarUrl ? (
                <img
                  src={parentAvatarUrl}
                  alt={student.name}
                  className="w-full h-full object-cover"
                  onError={() => setParentAvatarUrl(null)}
                />
              ) : (
                <span
                  className={
                    getStudentAvatarDisplayName(student.name).length >= 3
                      ? "text-xl tracking-tight"
                      : "text-3xl"
                  }
                >
                  {getStudentAvatarDisplayName(student.name)}
                </span>
              )}
            </div>
            <div>
              <div className="flex items-center gap-2 mb-1">
                <h1 className="text-2xl font-bold text-slate-800 tracking-tight">{student.name}</h1>
                <span className={`${student.status === '재원' ? 'bg-emerald-100 text-emerald-700 border-emerald-200' : 'bg-slate-100 text-slate-500 border-slate-200'} px-2 py-0.5 rounded text-xs font-bold border shadow-sm`}>{student.status}</span>
              </div>
              <p className="text-xs font-bold text-slate-500 mt-1">
                <span className="bg-blue-100 text-blue-700 px-1.5 py-0.5 rounded mr-1.5">{getEnrolledClassNames()}</span>
                <span>{student.school || ""} {student.grade || ""}</span>
              </p>
            </div>
          </div>
          <div className="relative z-10 flex items-center gap-2">
            <button onClick={() => router.back()} className="px-3 py-2 bg-white text-slate-600 font-bold rounded-lg shadow-sm border border-slate-200 hover:bg-slate-50 hover:text-slate-800 transition-colors text-xs mr-2">← 목록으로</button>
            {(student.status === "휴원" || student.status === "퇴원") && (
              <button onClick={() => setIsReEnrollModalOpen(true)} className="px-4 py-2 bg-emerald-600 text-white font-bold rounded-lg shadow-sm hover:bg-emerald-700 text-xs animate-pulse">🔄 복귀/재등록</button>
            )}
            {allowedActions.includes("action_view_diagnosis_profile") && (
              <button
                onClick={() => handleSelectTab("profile")}
                className="px-3.5 py-2 bg-indigo-50 text-indigo-700 font-bold rounded-lg border border-indigo-200 shadow-sm hover:bg-indigo-100 text-xs"
                title="기존 채점 데이터 기반 유형 숙달도·오답 습관·힌트 의존도를 확인하고 검증합니다"
              >🩺 학습 진단 검증</button>
            )}
            <button
              onClick={() => window.open(`/print/monthly-report?student_id=${studentId}`, "_blank")}
              className="px-4 py-2 bg-white text-slate-700 font-bold rounded-lg border border-slate-300 shadow-sm hover:bg-slate-50 text-xs"
              title="이 학생의 월간 학습 리포트를 새 창으로 엽니다 (인쇄·PDF 저장 가능)"
            >월간 리포트</button>
            <button onClick={() => setIsEditModalOpen(true)} className="px-4 py-2 bg-brand text-white font-bold rounded-lg shadow-sm hover:bg-blue-900 text-xs">정보 수정</button>
          </div>
        </div>

        <div className="bg-white rounded-2xl border border-slate-200 shadow-sm overflow-hidden flex flex-col min-h-[600px]">
          <div className="flex overflow-x-auto border-b border-slate-200 bg-slate-50/80 px-2 pt-2 custom-scroll shrink-0">
            {TABS.map(tab => (
              <button key={tab.id} onClick={() => handleSelectTab(tab.id)} className={`px-5 py-3 font-bold text-[12px] whitespace-nowrap border-b-2 transition-colors ${activeTab === tab.id ? 'text-brand border-brand' : 'text-slate-400 border-transparent hover:text-slate-700 hover:bg-slate-100/50'}`}>
                {tab.name}
              </button>
            ))}
          </div>

          <div className="p-6 bg-white flex-1 relative overflow-hidden">
            {activeTab === "info" && <InfoTab student={student} enrollments={enrollments} consultLogs={consultLogs} setActiveTab={handleSelectTab} calendarBlock={renderCalendarBlock()} />}
            {activeTab === "consult" && <ConsultTab consultLogs={consultLogs} setSelectedConsultLog={setSelectedConsultLog} setIsConsultModalOpen={setIsConsultModalOpen} deleteConsultLog={deleteConsultLog} calendarBlock={renderCalendarBlock()} />}
            {activeTab === "attend" && <AttendTab calMonth={calMonth} attSummary={attSummary} selectedDate={selectedDate} attendForm={attendForm} setAttendForm={setAttendForm} allowedActions={allowedActions} deleteAttendance={deleteAttendance} saveAttendance={saveAttendance} calendarBlock={renderCalendarBlock()} />}
            {activeTab === "progress" && <ProgressTab progressBooks={progressBooks} />}
            {activeTab === "exam" && (
              <ExamTab
                activeExamSubTab={activeExamSubTab}
                setActiveExamSubTab={handleSelectExamSubTab}
                examResultsBySubTab={examResultsBySubTab}
                categoryAnalysisBySubTab={categoryAnalysisBySubTab}
                periodicReportsBySubTab={periodicReportsBySubTab}
                mainTextbooks={mainTextbooks}
                isExamLoading={isExamLoading}
                schoolExams={schoolExams}
                setIsSchoolExamModalOpen={setIsSchoolExamModalOpen}
                deleteSchoolExam={deleteSchoolExam}
              />
            )}
            {activeTab === "hw" && <HwTab hwList={hwList} />}
            {activeTab === "profile" && allowedActions.includes("action_view_diagnosis_profile") && (
              <StudentDiagnosisProfileTab studentId={studentId} studentName={student.name} />
            )}
            {activeTab === "lesson_log" && <LessonLogTab lessonLogList={lessonLogList} isLoading={isLessonLogLoading} studentName={student.name} />}
            {activeTab === "makeup" && <MakeupTab makeupList={makeupList} />}
            {activeTab === "billing" && <BillingTab billingList={billingList} setIsBillingModalOpen={setIsBillingModalOpen} setPayFormInit={setPayFormInit} setIsPaymentModalOpen={setIsPaymentModalOpen} />}
            {activeTab === "messages" && <MessageHistoryTab msgHistory={msgHistory} isLoading={isMsgLoading} onRefresh={loadMessageHistory} />}
          </div>
        </div>
        
        {currentUser.isAdmin && (
          <div className="flex justify-end pt-4">
            <button onClick={deleteStudentData} className="text-xs font-bold text-rose-400 hover:text-rose-600 underline px-2 py-1">학생 데이터 완전 삭제 (위험)</button>
          </div>
        )}
      </div>

      <StudentEditModal isOpen={isEditModalOpen} studentId={studentId} student={student} enrollments={enrollments} allClasses={allClasses} onClose={() => setIsEditModalOpen(false)} onSuccess={loadInitialData} />
      <ConsultModal isOpen={isConsultModalOpen} studentId={studentId} instId={currentUser.instId} logData={selectedConsultLog} onClose={() => setIsConsultModalOpen(false)} onSuccess={loadConsultLogs} />
      <BillingModal isOpen={isBillingModalOpen} studentId={studentId} enrollments={enrollments} allClasses={allClasses} onClose={() => setIsBillingModalOpen(false)} onSuccess={loadBillings} />
      <PaymentModal isOpen={isPaymentModalOpen} payFormInit={payFormInit} onClose={() => setIsPaymentModalOpen(false)} onSuccess={loadBillings} />

      {isSchoolExamModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-sm rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-[fadeIn_0.2s_ease-out]">
            <div className="bg-indigo-600 p-4 flex justify-between items-center text-white shrink-0">
              <h2 className="font-bold text-sm flex items-center gap-1.5">🏫 학교 성적 등록</h2>
              <button onClick={() => setIsSchoolExamModalOpen(false)} className="text-indigo-200 hover:text-white font-bold text-xl leading-none">&times;</button>
            </div>
            <form onSubmit={handleSaveSchoolExam} className="p-5 bg-slate-50 flex flex-col gap-3">
              <div className="grid grid-cols-2 gap-3">
                <div><label className="block text-xs font-bold text-slate-500 mb-1">연도</label><input type="number" value={schoolExamForm.year} onChange={(e: any) => setSchoolExamForm({...schoolExamForm, year: parseInt(e.target.value)})} className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 font-bold focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 text-sm" /></div>
                <div>
                  <label className="block text-xs font-bold text-slate-500 mb-1">학기</label>
                  <select value={schoolExamForm.semester} onChange={(e: any) => setSchoolExamForm({...schoolExamForm, semester: parseInt(e.target.value)})} className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 font-bold focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 bg-white text-sm"><option value={1}>1학기</option><option value={2}>2학기</option></select>
                </div>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-bold text-slate-500 mb-1">고사</label>
                  <select value={schoolExamForm.examType} onChange={(e: any) => setSchoolExamForm({...schoolExamForm, examType: e.target.value})} className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 font-bold focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 bg-white text-sm"><option value="중간고사">중간고사</option><option value="기말고사">기말고사</option><option value="수행평가">수행평가</option><option value="모의고사">모의고사</option></select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-slate-500 mb-1">과목</label>
                  <select value={schoolExamForm.subject} onChange={(e: any) => setSchoolExamForm({...schoolExamForm, subject: e.target.value})} className="w-full px-2.5 py-1.5 rounded-lg border border-slate-300 font-bold focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500 bg-white text-sm"><option value="수학">수학</option><option value="영어">영어</option><option value="국어">국어</option><option value="과학">과학</option><option value="사회">사회</option><option value="기타">기타</option></select>
                </div>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1">취득 점수</label>
                <div className="relative">
                  <input type="number" step="0.1" required value={schoolExamForm.score} onChange={(e: any) => setSchoolExamForm({...schoolExamForm, score: e.target.value})} className="w-full px-2.5 py-2 rounded-lg border border-slate-300 font-bold text-indigo-700 text-base focus:outline-none focus:border-indigo-500 focus:ring-1 focus:ring-indigo-500" placeholder="예: 95.5" />
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 font-bold text-xs">점</span>
                </div>
              </div>
              <div className="mt-2 flex gap-2">
                <button type="button" onClick={() => setIsSchoolExamModalOpen(false)} className="flex-1 py-2 bg-slate-200 text-slate-600 font-bold rounded-lg hover:bg-slate-300 transition-colors text-xs">취소</button>
                <button type="submit" disabled={isSavingSchoolExam} className="flex-1 py-2 bg-indigo-600 text-white font-bold rounded-lg hover:bg-indigo-700 disabled:opacity-50 transition-colors shadow-sm text-xs">{isSavingSchoolExam ? "저장 중..." : "등록"}</button>
              </div>
            </form>
          </div>
        </div>
      )}

      {isReEnrollModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-sm rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-[fadeIn_0.2s_ease-out]">
            <div className="bg-emerald-600 p-4 flex justify-between items-center text-white shrink-0">
              <h2 className="font-bold text-sm flex items-center gap-1.5">🔄 학생 재원(재등록) 처리</h2>
              <button onClick={() => setIsReEnrollModalOpen(false)} className="text-emerald-200 hover:text-white font-bold text-xl leading-none">&times;</button>
            </div>
            <form onSubmit={handleReEnroll} className="p-5 bg-slate-50 flex flex-col gap-3">
              <div className="text-xs font-bold text-slate-600 mb-1 leading-relaxed"><span className="text-emerald-600">[{student?.name}]</span> 학생을 다시 재원생으로 전환하고 새로운 반에 배정합니다.</div>
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1">배정할 수강 반 <span className="text-rose-500">*</span></label>
                <select required value={reEnrollForm.classId} onChange={(e: any) => setReEnrollForm({...reEnrollForm, classId: e.target.value})} className="w-full px-2.5 py-2 rounded-lg border border-slate-300 font-bold text-slate-700 focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500 bg-white text-sm">
                  <option value="" disabled>반을 선택해주세요</option>
                  {allClasses.map(c => <option key={c.class_id} value={c.class_id}>{c.code?.replace(/\d{4}$/, '').trim() || c.name} ({c.instructor?.name || '미정'})</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1">수강 시작일 (재등록일) <span className="text-rose-500">*</span></label>
                <input type="date" required value={reEnrollForm.startDate} onChange={(e: any) => setReEnrollForm({...reEnrollForm, startDate: e.target.value})} className="w-full px-2.5 py-2 rounded-lg border border-slate-300 font-bold text-slate-700 focus:outline-none focus:border-emerald-500 focus:ring-1 focus:ring-emerald-500 bg-white text-sm" />
              </div>
              <div className="mt-2 flex gap-2">
                <button type="button" onClick={() => setIsReEnrollModalOpen(false)} className="flex-1 py-2 bg-slate-200 text-slate-600 font-bold rounded-lg hover:bg-slate-300 transition-colors text-xs">취소</button>
                <button type="submit" disabled={isSubmittingReEnroll} className="flex-1 py-2 bg-emerald-600 text-white font-bold rounded-lg hover:bg-emerald-700 disabled:opacity-50 transition-colors shadow-sm text-xs">{isSubmittingReEnroll ? "처리 중..." : "재등록 완료"}</button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------
// 4. 분리된 서브 탭 컴포넌트 모음
// ---------------------------------------------------------

function InfoTab({ student, enrollments, consultLogs, setActiveTab, calendarBlock }: any) {
  return (
    <div className="flex flex-col lg:flex-row gap-6 animate-[fadeIn_0.2s_ease-out] h-full">
      <div className="flex-1 min-w-0 flex flex-col gap-4">
        <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 shadow-sm">
          <h3 className="text-[12px] font-bold text-slate-600 mb-3 flex items-center gap-1.5"><span className="w-1 h-3.5 bg-[#0ea5e9] rounded-full"></span>학생 정보</h3>
          <div className="grid grid-cols-3 gap-3">
            <div className="flex flex-col"><span className="text-xs text-slate-400 font-bold">성별</span><span className="text-[13px] font-bold text-slate-700 mt-0.5">{student.gender || "-"}</span></div>
            <div className="flex flex-col"><span className="text-xs text-slate-400 font-bold">학교</span><span className="text-[13px] font-bold text-slate-700 mt-0.5">{student.school || "-"}</span></div>
            <div className="flex flex-col"><span className="text-xs text-slate-400 font-bold">학년</span><span className="text-[13px] font-bold text-slate-700 mt-0.5">{student.grade || "-"}</span></div>
            <div className="flex flex-col"><span className="text-xs text-slate-400 font-bold">학생 연락처</span><span className="text-[13px] font-bold text-slate-700 mt-0.5">{student.phone || "-"}</span></div>
          </div>
        </div>
        <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 shadow-sm">
          <h3 className="text-[12px] font-bold text-slate-600 mb-3 flex items-center gap-1.5"><span className="w-1 h-3.5 bg-emerald-400 rounded-full"></span>학부모 정보</h3>
          <div className="grid grid-cols-3 gap-3">
            <div className="flex flex-col"><span className="text-xs text-slate-400 font-bold">성함</span><span className="text-[13px] font-bold text-slate-700 mt-0.5">{unwrap(student.parent)?.name || "미등록"}</span></div>
            <div className="flex flex-col"><span className="text-xs text-slate-400 font-bold">관계</span><span className="text-[13px] font-bold text-slate-700 mt-0.5">{unwrap(student.parent)?.relationship || "-"}</span></div>
            <div className="flex flex-col"><span className="text-xs text-slate-400 font-bold">연락처</span><span className="text-[13px] font-bold text-slate-700 mt-0.5">{unwrap(student.parent)?.phone || "-"}</span></div>
          </div>
        </div>
        <div className="bg-slate-50 p-4 rounded-xl border border-slate-100 shadow-sm flex-1">
          <h3 className="text-[12px] font-bold text-slate-600 mb-3 flex items-center gap-1.5"><span className="w-1 h-3.5 bg-purple-500 rounded-full"></span>수강 이력</h3>
          <div className="space-y-2">
            {enrollments.length === 0 ? <div className="text-xs text-slate-400 font-bold">이력이 없습니다.</div> : enrollments.map((en: any) => {
              
              let badgeText = '수강중';
              let badgeColorClass = 'bg-emerald-50 text-emerald-600 border-emerald-200';
              
              if (isEndedEnrollment(en)) {
                badgeText = '수강종료';
                badgeColorClass = 'bg-slate-100 text-slate-500 border-slate-200';
              } else if (en.status === '예약') {
                badgeText = '예약중';
                badgeColorClass = 'bg-amber-50 text-amber-600 border-amber-200';
              }

              return (
                <div key={en.enrollment_id} className="flex justify-between items-center bg-white p-2.5 rounded border border-slate-100 shadow-sm">
                  <div className="flex items-center gap-2.5">
                    <span className={`text-xs font-bold px-2 py-0.5 rounded border ${badgeColorClass}`}>
                      {badgeText}
                    </span>
                    <span className="text-[13px] font-bold text-slate-700">{unwrap(en.class)?.name}</span>
                  </div>
                  <span className="text-xs text-slate-400 font-bold">{en.start_date} ~ {en.end_date || '현재'}</span>
                </div>
              );
            })}
          </div>
        </div>
      </div>
      <div className="w-full lg:w-[280px] shrink-0 flex flex-col gap-4">
        {calendarBlock}
        <div className="bg-slate-50 rounded-xl p-4 border border-slate-100 shadow-sm flex-1 overflow-hidden flex flex-col">
          <div className="flex justify-between items-center mb-2 shrink-0">
            <h3 className="text-xs font-bold text-slate-700">최근 상담 요약</h3>
            <button onClick={() => setActiveTab('consult')} className="text-xs text-blue-50 hover:underline font-bold">전체보기</button>
          </div>
          <div className="flex-1 overflow-y-auto custom-scroll space-y-2 pr-1">
             {consultLogs.slice(0, 3).map((log: any, i: number) => (
               <div key={i} className="bg-white p-2.5 rounded-lg border border-slate-200 shadow-sm">
                 <div className="flex justify-between items-start mb-1">
                   <span className="text-xs font-bold text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-100">{log.contact_method}</span>
                   <span className="text-xs text-slate-400 font-bold">{new Date(log.created_at).toLocaleDateString().replace(/\.$/, '')}</span>
                 </div>
                 <p className="text-xs text-slate-600 font-medium line-clamp-2 leading-snug">{log.content}</p>
               </div>
             ))}
             {consultLogs.length === 0 && <div className="text-xs text-slate-400 text-center py-4 font-bold">기록이 없습니다.</div>}
          </div>
        </div>
      </div>
    </div>
  );
}

function ConsultTab({ consultLogs, setSelectedConsultLog, setIsConsultModalOpen, deleteConsultLog, calendarBlock }: any) {
  return (
    <div className="flex flex-col lg:flex-row gap-6 animate-[fadeIn_0.3s_ease-out] h-full">
      <div className="flex-1 min-w-0 flex flex-col h-full">
        <div className="flex justify-between items-center mb-2 border-b border-slate-100 pb-4 shrink-0">
          <h3 className="font-bold text-slate-700">상담 타임라인 전체보기</h3>
          <button onClick={() => { setSelectedConsultLog(null); setIsConsultModalOpen(true); }} className="px-4 py-2 bg-brand text-white font-bold rounded-lg text-xs shadow-sm hover:bg-blue-900 transition-colors flex items-center gap-1">+ 새 상담 기록</button>
        </div>
        <div className="flex-1 overflow-y-auto custom-scroll space-y-4 pb-10 pr-2">
          {consultLogs.length === 0 ? <div className="text-center py-10 text-slate-400 font-bold border border-slate-200 rounded-xl bg-slate-50 text-xs">등록된 상담 기록이 없습니다.</div> : 
            consultLogs.map((log: any, idx: number) => {
              
              let badgeCol = 'bg-indigo-50 text-indigo-600 border-indigo-100';
              let lineCol = 'bg-indigo-400';
              let borderCol = 'border-slate-200';
              
              if (log.is_admission) {
                badgeCol = 'bg-amber-50 text-amber-700 border-amber-200';
                lineCol = 'bg-amber-400';
                borderCol = 'border-amber-200';
              } else {
                switch(log.consultation_type) {
                  case '퇴원상담': badgeCol = 'bg-rose-50 text-rose-600 border-rose-200'; lineCol = 'bg-rose-400'; break;
                  case '신규상담': badgeCol = 'bg-emerald-50 text-emerald-600 border-emerald-200'; lineCol = 'bg-emerald-400'; break;
                  case '성적상담': badgeCol = 'bg-violet-50 text-violet-600 border-violet-200'; lineCol = 'bg-violet-400'; break;
                  case '태도상담': badgeCol = 'bg-amber-50 text-amber-600 border-amber-200'; lineCol = 'bg-amber-400'; break;
                }
              }

              return (
                <div key={log.id || log.log_id || idx} className={`bg-white p-4 rounded-xl border shadow-sm relative overflow-hidden group ${borderCol}`}>
                  <div className={`absolute top-0 left-0 w-1 h-full ${lineCol}`}></div>
                  <div className="flex justify-between items-start mb-2 pl-2">
                    <div className="flex items-center gap-2">
                      <span className={`text-xs font-bold px-2 py-0.5 rounded border ${badgeCol}`}>{log.contact_method}</span>
                      <span className="text-xs font-bold text-slate-800">{log.consultation_type}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      <span className="text-xs font-bold text-slate-400">{new Date(log.created_at).toLocaleDateString('ko-KR', { year: 'numeric', month: 'long', day: 'numeric', hour: '2-digit', minute:'2-digit' })}</span>
                      <div className="opacity-0 group-hover:opacity-100 transition-opacity flex gap-1 ml-1">
                        {!log.is_admission && (
                          <>
                            <button onClick={() => { setSelectedConsultLog(log); setIsConsultModalOpen(true); }} className="text-xs text-slate-400 hover:text-blue-600 font-bold px-1.5 rounded bg-slate-50 hover:bg-blue-50 transition-colors">수정</button>
                            <button onClick={() => deleteConsultLog(log.id || log.log_id)} className="text-xs text-slate-400 hover:text-rose-600 font-bold px-1.5 rounded bg-slate-50 hover:bg-rose-50 transition-colors">삭제</button>
                          </>
                        )}
                      </div>
                    </div>
                  </div>
                  
                  {log.parent_summary && (
                    <div className="mb-2 pl-2 flex items-center gap-1.5">
                      <span className="text-xs font-bold text-indigo-500 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-100 shrink-0">주제</span>
                      <span className="text-[12px] font-bold text-slate-700">{log.parent_summary}</span>
                    </div>
                  )}

                  <p className="text-xs text-slate-600 leading-relaxed whitespace-pre-line mb-2 pl-2">{log.content}</p>
                  <div className="text-xs font-bold text-slate-400 text-right">기록자: {unwrap(log.instructor)?.name || '알 수 없음'} {log.is_admission ? '' : '선생님'}</div>
                </div>
              );
            })
          }
        </div>
      </div>
      <div className="w-full lg:w-[280px] shrink-0 flex flex-col gap-4">{calendarBlock}</div>
    </div>
  );
}

function AttendTab({ calMonth, attSummary, selectedDate, attendForm, setAttendForm, allowedActions, deleteAttendance, saveAttendance, calendarBlock }: any) {
  return (
    <div className="flex flex-col lg:flex-row gap-6 animate-[fadeIn_0.3s_ease-out] h-full">
      <div className="flex-1 min-w-0 flex flex-col h-full gap-4">
        <div className="bg-slate-50 rounded-xl p-5 border border-slate-100 shadow-sm shrink-0">
          <div className="flex flex-col xl:flex-row gap-4">
            <div className="flex-1 opacity-70">
              <h3 className="text-[12px] font-bold text-slate-500 mb-3">{calMonth === 0 ? 12 : calMonth}월 출결 통계 <span className="font-bold font-normal text-xs text-slate-400">(이전달)</span></h3>
              <div className="grid grid-cols-4 gap-2">
                <div className="bg-white border border-slate-200 rounded-lg p-2.5 text-center shadow-sm"><div className="text-xs font-bold text-slate-500 mb-0.5">전체</div><div className="text-base font-bold text-slate-800">{attSummary.prev.total}</div></div>
                <div className="bg-emerald-50 border border-emerald-100 rounded-lg p-2.5 text-center shadow-sm"><div className="text-xs font-bold text-emerald-600 mb-0.5">출석/지각</div><div className="text-base font-bold text-emerald-700">{attSummary.prev.present}</div></div>
                <div className="bg-indigo-50 border border-indigo-100 rounded-lg p-2.5 text-center shadow-sm"><div className="text-xs font-bold text-indigo-600 mb-0.5">조퇴</div><div className="text-base font-bold text-indigo-700">{attSummary.prev.leave}</div></div>
                <div className="bg-rose-50 border border-rose-100 rounded-lg p-2.5 text-center shadow-sm"><div className="text-xs font-bold text-rose-600 mb-0.5">결석</div><div className="text-base font-bold text-rose-700">{attSummary.prev.absent}</div></div>
              </div>
            </div>
            <div className="hidden xl:block w-px bg-slate-200 my-2"></div>
            <div className="flex-1">
              <h3 className="text-[12px] font-bold text-brand mb-3">{calMonth + 1}월 출결 통계 <span className="font-bold font-normal text-xs text-slate-400">(조회월)</span></h3>
              <div className="grid grid-cols-4 gap-2">
                <div className="bg-white border border-slate-200 rounded-lg p-2.5 text-center shadow-sm"><div className="text-xs font-bold text-slate-500 mb-0.5">전체</div><div className="text-base font-bold text-slate-800">{attSummary.curr.total}</div></div>
                <div className="bg-emerald-50 border border-emerald-100 rounded-lg p-2.5 text-center shadow-sm"><div className="text-xs font-bold text-emerald-600 mb-0.5">출석/지각</div><div className="text-base font-bold text-emerald-700">{attSummary.curr.present}</div></div>
                <div className="bg-indigo-50 border border-indigo-100 rounded-lg p-2.5 text-center shadow-sm"><div className="text-xs font-bold text-indigo-600 mb-0.5">조퇴</div><div className="text-base font-bold text-indigo-700">{attSummary.curr.leave}</div></div>
                <div className="bg-rose-50 border border-rose-100 rounded-lg p-2.5 text-center shadow-sm"><div className="text-xs font-bold text-rose-600 mb-0.5">결석</div><div className="text-base font-bold text-rose-700">{attSummary.curr.absent}</div></div>
              </div>
            </div>
          </div>
        </div>
        <div className="bg-slate-50 rounded-xl p-5 border border-slate-100 h-full flex flex-col shadow-sm min-h-[300px]">
          {selectedDate ? (
            <div className="flex flex-col h-full">
              <div className="flex justify-between items-center mb-4 border-b border-slate-200 pb-3">
                 <h3 className="font-bold text-slate-700 text-sm">{selectedDate.split('-')[0]}년 {parseInt(selectedDate.split('-')[1])}월 {parseInt(selectedDate.split('-')[2])}일 출결</h3>
                 {attendForm.id && allowedActions.includes('action_edit_attend') && <button onClick={deleteAttendance} className="text-xs text-rose-500 font-bold hover:underline">기록 삭제</button>}
              </div>
              <div className="space-y-4 flex-1">
                {allowedActions.includes('action_edit_attend') ? (
                  <>
                    <div><label className="block text-xs font-bold text-slate-600 mb-1.5">출결 상태</label><select value={attendForm.status} onChange={(e: any) => setAttendForm({...attendForm, status: e.target.value})} className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-[12px] font-bold text-slate-800 focus:border-brand focus:outline-none"><option value="출석">🟢 출석</option><option value="지각">🟡 지각</option><option value="조퇴">🟠 조퇴</option><option value="결석">🔴 결석</option></select></div>
                    <div className="grid grid-cols-2 gap-3">
                      <div><label className="block text-xs font-bold text-slate-600 mb-1.5">등원 시간</label><input type="time" value={attendForm.checkIn} onChange={(e: any) => setAttendForm({...attendForm, checkIn: e.target.value})} disabled={attendForm.status === '결석'} className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-[12px] font-bold text-slate-800 focus:border-brand focus:outline-none disabled:opacity-50" /></div>
                      <div><label className="block text-xs font-bold text-slate-600 mb-1.5">하원 시간</label><input type="time" value={attendForm.checkOut} onChange={(e: any) => setAttendForm({...attendForm, checkOut: e.target.value})} disabled={attendForm.status === '결석'} className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-[12px] font-bold text-slate-800 focus:border-brand focus:outline-none disabled:opacity-50" /></div>
                    </div>
                    <div><label className="block text-xs font-bold text-slate-600 mb-1.5">비고 (선생님 메모)</label><textarea rows={2} value={attendForm.remark} onChange={(e: any) => setAttendForm({...attendForm, remark: e.target.value})} placeholder="예: 병원 진료 후 늦게 등원함" className="w-full bg-white border border-slate-300 rounded-lg px-3 py-2 text-[12px] focus:border-brand focus:outline-none resize-none"></textarea></div>
                  </>
                ) : <div className="flex-1 flex flex-col items-center justify-center text-slate-400 font-bold text-xs pt-10">수정 권한이 없습니다.</div>}
              </div>
              {allowedActions.includes('action_edit_attend') && <div className="mt-4 shrink-0"><button onClick={saveAttendance} className="w-full py-2.5 bg-brand text-white font-bold rounded-lg shadow-sm hover:bg-blue-900 transition-colors text-[12px]">기록 저장</button></div>}
            </div>
          ) : <div className="flex-1 flex flex-col items-center justify-center text-slate-400 font-bold text-xs py-20">우측 달력에서 날짜를 클릭하세요.</div>}
        </div>
      </div>
      <div className="w-full lg:w-[280px] shrink-0 flex flex-col gap-4">{calendarBlock}</div>
    </div>
  );
}

function ProgressTab({ progressBooks }: any) {
  const active = progressBooks.filter((b: any) => b.status !== '완료');
  const completed = progressBooks.filter((b: any) => b.status === '완료');
  return (
    <div className="flex flex-col lg:flex-row gap-6 animate-[fadeIn_0.2s_ease-out] h-full">
      <div className="flex-1 min-w-0 flex flex-col h-full overflow-y-auto custom-scroll pr-2">
        <h3 className="text-[13px] font-bold text-slate-700 mb-3 border-b border-slate-100 pb-2">진행 중인 교재</h3>
        {active.length === 0 ? <div className="text-center py-10 text-slate-400 font-bold text-xs bg-slate-50 rounded-xl border border-dashed border-slate-200">진행 중인 교재가 없습니다.</div> :
          <div className="space-y-4">
            {active.map((b: any, i: number) => (
              <div key={i} className="bg-white border border-slate-200 p-4 rounded-xl shadow-sm">
                 <div className="flex justify-between items-center mb-3">
                   <div>
                     <div className="flex items-center gap-1.5 mb-1"><span className="text-xs font-bold bg-slate-100 text-slate-600 px-1.5 py-0.5 rounded border">{b.className}</span><span className="text-xs font-bold bg-blue-50 text-blue-600 px-1.5 py-0.5 rounded border border-blue-100">{b.tbType}</span></div>
                     <h4 className="font-bold text-slate-800 text-[13px]">{b.tbTitle}</h4>
                   </div>
                   <div className="flex flex-col items-end"><span className="text-lg font-bold text-brand leading-none">{b.percent}%</span><span className="text-xs font-bold text-slate-400 mt-1">{b.doneCount} / {b.countedCount ?? b.pages.length}p</span>{b.startPage !== undefined && <span className="text-xs font-bold text-amber-600 mt-0.5">{b.startPage}p부터 시작</span>}</div>
                 </div>
                 <div className="bg-slate-50/80 p-3 rounded-lg border border-slate-100 flex flex-wrap gap-[3px]">
                    {b.pages.length === 0 ? <span className="text-xs text-slate-400">페이지 데이터 없음</span> :
                       b.pages.map((p: number) => {
                         const st = b.pageStatuses[p]; let bg = 'bg-slate-200'; let tt = `${p}p 대기`;
                         if(st === 'done') { bg = 'bg-brand'; tt = `${p}p 완료`; } else if(st === 'homework') { bg = 'bg-amber-400'; tt = `${p}p 과제 진행중`; } else if(st === 'excluded') { bg = 'bg-slate-100 opacity-60'; tt = `${p}p 합류 이전 (진도율 제외)`; }
                         return <div key={p} title={tt} className={`w-1.5 h-3.5 rounded-[1.5px] ${bg} shadow-sm transition-colors cursor-help`}/>
                       })
                    }
                 </div>
              </div>
            ))}
          </div>
        }
      </div>
      <div className="w-full lg:w-[280px] shrink-0 flex flex-col gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-sm w-full flex flex-col h-full min-h-[400px]">
          <h3 className="text-[12px] font-bold text-emerald-600 mb-3 border-b border-slate-100 pb-2 flex items-center gap-1.5"><span className="text-base">🏆</span> 완료된 교재 목록</h3>
          <div className="flex-1 overflow-y-auto custom-scroll space-y-2.5 pr-1">
             {completed.length === 0 ? <div className="text-center py-10 text-slate-400 font-bold text-xs bg-slate-50 rounded-lg">아직 완료된 교재가 없습니다.</div> :
               completed.map((b: any, i: number) => (
                 <div key={i} className="bg-emerald-50 border border-emerald-100 p-3 rounded-lg shadow-sm">
                    <div className="flex gap-1.5 mb-1.5"><span className="text-[8px] font-bold text-slate-500 bg-white px-1 py-0.5 rounded border border-slate-200">{b.className}</span><span className="text-[8px] font-bold text-emerald-600 bg-white px-1 py-0.5 rounded border border-emerald-200">{b.tbType}</span></div>
                    <div className="text-xs font-bold text-slate-800 truncate mb-1" title={b.tbTitle}>{b.tbTitle}</div>
                    <div className="text-xs text-slate-500 font-bold text-right">종료일: {b.actual_end_date || '-'}</div>
                 </div>
               ))
             }
          </div>
        </div>
      </div>
    </div>
  );
}

// 방사 차트용 스마트 텍스트 줄바꿈 함수 (10글자 기준)
const splitLabel = (label: string) => {
  if (!label) return [];
  if (label.length <= 10) return [label];
  const words = label.split(' ');
  if (words.length === 1) {
    const mid = Math.ceil(label.length / 2);
    return [label.substring(0, mid), label.substring(mid)];
  }
  let midIdx = 0, minDiff = Infinity, currentLen = 0;
  for (let i = 0; i < words.length - 1; i++) {
    currentLen += words[i].length + (i > 0 ? 1 : 0);
    const diff = Math.abs(currentLen - (label.length / 2));
    if (diff < minDiff) { minDiff = diff; midIdx = i; }
  }
  return [words.slice(0, midIdx + 1).join(' '), words.slice(midIdx + 1).join(' ')];
};

const RadarChart = ({ data }: { data: any[] }) => {
  if (!data || data.length < 3) {
    return <div className="text-center text-slate-400 text-xs font-bold py-10">데이터가 부족합니다.<br/>(방사 차트는 최소 3개 이상의 단원 데이터가 필요합니다.)</div>;
  }

  const size = 320;
  const padX = 28;
  const padY = 8;
  const center = size / 2;
  const radius = size * 0.35;
  const levels = 5;

  const pointsFin = data.map((d, i) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
    const value = Math.max(0.01, d.final_rate / 100);
    return { x: center + radius * value * Math.cos(angle), y: center + radius * value * Math.sin(angle) };
  });

  const pointsInit = data.map((d, i) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
    const value = Math.max(0.01, d.initial_rate / 100);
    return { x: center + radius * value * Math.cos(angle), y: center + radius * value * Math.sin(angle) };
  });

  const labelPoints = data.map((d, i) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
    return {
      labelX: center + (radius + 32) * Math.cos(angle),
      labelY: center + (radius + 32) * Math.sin(angle),
      label: d.name
    };
  });

  const bgPolygons = Array.from({ length: levels }).map((_, levelIndex) => {
    const r = radius * ((levelIndex + 1) / levels);
    const pts = data.map((_, i) => {
      const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
      return `${center + r * Math.cos(angle)},${center + r * Math.sin(angle)}`;
    }).join(' ');
    return <polygon key={levelIndex} points={pts} fill="none" stroke="#e2e8f0" strokeWidth="1" />;
  });

  const axes = data.map((_, i) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
    return <line key={i} x1={center} y1={center} x2={center + radius * Math.cos(angle)} y2={center + radius * Math.sin(angle)} stroke="#e2e8f0" strokeWidth="1" />;
  });

  const polyFinStr = pointsFin.map(p => `${p.x},${p.y}`).join(' ');
  const polyInitStr = pointsInit.map(p => `${p.x},${p.y}`).join(' ');

  return (
    <svg width="100%" height={size} viewBox={`${-padX} ${-padY} ${size + padX * 2} ${size + padY * 2}`}>
      {bgPolygons}
      {axes}
      {/* 1) 최종 성취도 영역 채우기 (산뜻한 블루 틴트) */}
      <polygon
        points={polyFinStr}
        fill="rgba(37, 99, 235, 0.14)"
        stroke="none"
      />
      {/* 2) 최초 성취도: 선명한 주황색 점선 + 웜 오렌지 영역으로 블루와 확실히 대비 */}
      <polygon
        points={polyInitStr}
        fill="rgba(249, 115, 22, 0.22)"
        stroke="#f97316"
        strokeWidth="2.2"
        strokeDasharray="5 3"
        strokeLinejoin="round"
      />
      {/* 3) 최종 성취도 외곽선: 최상단 블루 실선 강조 */}
      <polygon
        points={polyFinStr}
        fill="none"
        stroke="#2563eb"
        strokeWidth="2.8"
        strokeLinejoin="round"
        style={{ filter: "drop-shadow(0 1px 3px rgba(37, 99, 235, 0.25))" }}
      />
      {pointsInit.map((p, i) => (
        <circle
          key={`init-dot-${i}`}
          cx={p.x}
          cy={p.y}
          r="3.3"
          fill="#f97316"
          stroke="#ffffff"
          strokeWidth="1.3"
        />
      ))}
      {pointsFin.map((p, i) => {
        const isSameAsInit = Math.abs((data[i]?.final_rate || 0) - (data[i]?.initial_rate || 0)) < 1;
        return (
          <g key={`fin-dot-${i}`}>
            <circle
              cx={p.x}
              cy={p.y}
              r="4.4"
              fill="#2563eb"
              stroke="#ffffff"
              strokeWidth="1.6"
            />
            {isSameAsInit && (
              <circle cx={p.x} cy={p.y} r="1.9" fill="#f97316" />
            )}
          </g>
        );
      })}
      {labelPoints.map((p, i) => {
        const lines = splitLabel(p.label);
        return (
          <text key={`text-${i}`} fontSize="10" fill="#334155" textAnchor="middle" fontWeight="bold">
            {lines.length === 1 ? (
              <tspan x={p.labelX} y={p.labelY} dominantBaseline="central">{lines[0]}</tspan>
            ) : (
              <>
                <tspan x={p.labelX} y={p.labelY - 6} dominantBaseline="central">{lines[0]}</tspan>
                <tspan x={p.labelX} y={p.labelY + 6} dominantBaseline="central">{lines[1]}</tspan>
              </>
            )}
          </text>
        );
      })}
    </svg>
  );
};

function extractGradeSemesterToken(raw: string): string | null {
  const s = String(raw || "").trim();
  if (!s) return null;
  const mMid = s.match(/(?:중등|중학수학|중학|중)\s*([1-3])\s*-\s*([1-2])/);
  if (mMid) return `M${mMid[1]}-${mMid[2]}`;
  const mMidCompact = s.match(/(?:중등|중학수학|중학|중)\s*([1-3])([1-2])(?:[^0-9]|$)/);
  if (mMidCompact) return `M${mMidCompact[1]}-${mMidCompact[2]}`;
  const mSeven = s.match(/([7-9])\s*-\s*([1-2])/);
  if (mSeven) return `M${Number(mSeven[1]) - 6}-${mSeven[2]}`;
  const mElem = s.match(/([1-6])\s*-\s*([1-2])/);
  if (mElem) return `E${mElem[1]}-${mElem[2]}`;
  return null;
}

function estimateSvgPillWidth(label: string): number {
  let w = 16;
  for (const ch of label) {
    if (/[가-힣ㄱ-ㅎㅏ-ㅣ]/.test(ch)) w += 8.6;
    else if (ch === " ") w += 3.5;
    else w += 5.4;
  }
  return Math.max(58, Math.ceil(w));
}

const ADMIN_COMPETENCY_META: Record<
  string,
  { textCls: string; bgCls: string; borderCls: string; barColor: string }
> = {
  문제해결: {
    textCls: "text-blue-700",
    bgCls: "bg-blue-50",
    borderCls: "border-blue-200",
    barColor: "#1d4ed8",
  },
  추론: {
    textCls: "text-indigo-700",
    bgCls: "bg-indigo-50",
    borderCls: "border-indigo-200",
    barColor: "#4338ca",
  },
  의사소통: {
    textCls: "text-emerald-700",
    bgCls: "bg-emerald-50",
    borderCls: "border-emerald-200",
    barColor: "#047857",
  },
  연결: {
    textCls: "text-amber-700",
    bgCls: "bg-amber-50",
    borderCls: "border-amber-200",
    barColor: "#b45309",
  },
  정보처리: {
    textCls: "text-cyan-700",
    bgCls: "bg-cyan-50",
    borderCls: "border-cyan-200",
    barColor: "#0e7490",
  },
};

function fmtAdminScore(val: any): string {
  const r = roundScore(Number(val) || 0);
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

function ExamTab({
  activeExamSubTab,
  setActiveExamSubTab,
  examResultsBySubTab,
  categoryAnalysisBySubTab,
  periodicReportsBySubTab,
  mainTextbooks,
  isExamLoading,
  schoolExams,
  setIsSchoolExamModalOpen,
  deleteSchoolExam,
}: {
  activeExamSubTab: TestSubTabId;
  setActiveExamSubTab: (sub: TestSubTabId) => void;
  examResultsBySubTab: Record<TestSubTabId, any[]>;
  categoryAnalysisBySubTab: Record<"weekly" | "weekly_incorrect", any[]>;
  periodicReportsBySubTab: Record<"midterm" | "quarterly", any[]>;
  mainTextbooks: any[];
  isExamLoading: boolean;
  schoolExams: any[];
  setIsSchoolExamModalOpen: (v: boolean) => void;
  deleteSchoolExam: (id: string) => void;
}) {
  const router = useRouter();
  const params = useParams();
  const studentId = params.id as string;
  const growthScrollRef = useRef<HTMLDivElement | null>(null);
  const [selectedPeriodicIdxByTab, setSelectedPeriodicIdxByTab] = useState<
    Record<"midterm" | "quarterly", number>
  >({
    midterm: 0,
    quarterly: 0,
  });

  // 가로 스크롤 막대그래프가 열릴 때 가장 최근 성적(오른쪽 끝)이 보이도록 자동 스크롤
  useEffect(() => {
    const scrollToLatest = () => {
      const el = growthScrollRef.current;
      if (el) {
        el.scrollLeft = el.scrollWidth;
      }
    };
    scrollToLatest();
    const rafId = requestAnimationFrame(() => {
      scrollToLatest();
      requestAnimationFrame(scrollToLatest);
    });
    return () => cancelAnimationFrame(rafId);
  }, [activeExamSubTab, isExamLoading, examResultsBySubTab]);

  const SUB_TABS: { id: TestSubTabId; label: string; count: number }[] = [
    { id: "weekly", label: "주간테스트", count: examResultsBySubTab.weekly.length },
    { id: "weekly_incorrect", label: "주차별 오답", count: examResultsBySubTab.weekly_incorrect.length },
    { id: "midterm", label: "중간평가", count: examResultsBySubTab.midterm.length },
    { id: "quarterly", label: "분기평가", count: examResultsBySubTab.quarterly.length },
  ];

  const openExamReview = (ex: any) => {
    try {
      sessionStorage.removeItem("logica_exam_list_from_grading_modal");
      sessionStorage.removeItem("logica_exam_list_grading_modal");
      const paramsObj = new URLSearchParams(window.location.search);
      paramsObj.set("tab", "exam");
      paramsObj.set("sub", ex.subTab);
      window.history.replaceState(
        null,
        "",
        `${window.location.pathname}?${paramsObj.toString()}`
      );
    } catch {}
    const returnQuery = `&from=student_exam&return_sub=${encodeURIComponent(ex.subTab)}`;
    const eTypeStr = String(ex.exam_type || "");
    if (
      ex.subTab === "quarterly" ||
      eTypeStr.includes("분기평가") ||
      eTypeStr.includes("분기테스트") ||
      eTypeStr.includes("진단평가") ||
      eTypeStr.includes("입학테스트")
    ) {
      router.push(
        `/admission/review?assignment_id=${ex.assignment_id}&student_id=${studentId}${returnQuery}`
      );
    } else {
      router.push(
        `/homework/review?assignment_id=${ex.assignment_id}&student_id=${studentId}&is_exam_hw=true${returnQuery}`
      );
    }
  };

  const formatShortBarLabel = (r: any, mode: TestSubTabId): string => {
    const t = String(r.title || "시험").trim();
    if (r.week_num != null) {
      if (mode === "weekly_incorrect") return `${r.week_num}주차 오답`;
      if (mode === "weekly") return `${r.week_num}주차 평가`;
    }
    if (mode === "quarterly" || mode === "midterm") {
      const courseStr = String(r.sub_title || r.major_grade || "").trim();
      if (courseStr) {
        const compact = courseStr.replace(/^초등\s*/, "초").replace(/^중등\s*/, "중");
        return compact.length > 10 ? `${compact.substring(0, 10)}..` : compact;
      }
    }
    return t.length > 8 ? `${t.substring(0, 8)}..` : t;
  };

  const formatCompactDate = (r: any) => {
    const raw = r.effective_date || r.exam_date || r.created_at;
    if (!raw) return "";
    const d = new Date(raw);
    if (isNaN(d.getTime())) return "";
    const yy = String(d.getFullYear()).slice(2);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yy}.${mm}.${dd}`;
  };

  const formatDateDisplay = (r: any) => {
    const raw = r.exam_date || r.created_at;
    if (!raw) return "-";
    const d = new Date(raw);
    if (isNaN(d.getTime())) return String(raw);
    return d.toLocaleDateString();
  };

  // 이전 주차 평가 이후 다시 1주차 평가/오답으로 돌아올 때 새 과정 시작 여부 판별
  const isNewCourseStartAt = (chartData: any[], idx: number, showCourseDivider: boolean): boolean => {
    if (!showCourseDivider || idx <= 0) return false;
    const prev = chartData[idx - 1];
    const curr = chartData[idx];
    if (!prev || !curr) return false;

    const prevW = prev.week_num;
    const currW = curr.week_num;

    if (currW === 1) {
      if (prevW !== 1) return true;
      // 둘 다 1주차인데 과정(학년/학기)이나 시험지가 다른 새 과정 1주차인 경우
      if (prev.exam_id !== curr.exam_id && prev.major_grade && curr.major_grade && prev.major_grade !== curr.major_grade) {
        return true;
      }
    }
    return false;
  };

  const renderGrowthChart = (
    results: any[],
    mode: TestSubTabId,
    chartHeading: string,
    chartDescription: string,
    showCourseDivider: boolean,
    selectedAssignmentId?: any,
    onSelectAssignment?: (assignmentId: any) => void
  ) => {
    if (results.length === 0) {
      return (
        <div className="text-center py-20 text-slate-400 font-bold text-sm bg-slate-50 rounded-xl border border-slate-100">
          최근 시험 데이터가 없습니다.
        </div>
      );
    }

    const isPeriodicMode = mode === "midterm" || mode === "quarterly";
    const maxChartItems = showCourseDivider ? 14 : 10;
    const chartData = [...results.slice(0, maxChartItems)].reverse();
    const height = 276;
    const paddingX = 42;
    const paddingTop = 48;
    const paddingBottom = 40;
    const maxScore = 100;
    const xStep = 86;
    const dynamicWidth = Math.max(500, paddingX * 2 + (chartData.length - 1) * xStep + 40);
    const plotHeight = height - paddingTop - paddingBottom;
    const getY = (score: number) => height - paddingBottom - (Math.max(0, Math.min(100, score)) / maxScore) * plotHeight;

    // 새 과정 시작 구분선 위치 계산 및 새로 시작하는 주교재 이름 매칭
    const dividerIndices = new Set<number>();
    chartData.forEach((_, i) => {
      if (isNewCourseStartAt(chartData, i, showCourseDivider)) {
        dividerIndices.add(i);
      }
    });

    const sortedDividers = Array.from(dividerIndices).sort((a, b) => a - b);
    const maxDividerIdx = sortedDividers.length > 0 ? sortedDividers[sortedDividers.length - 1] : -1;
    const usedBookKeys = new Set<string>();
    const dividerLabelMap = new Map<number, { fullLabel: string; shortLabel: string }>();
    const DAY_MS = 24 * 60 * 60 * 1000;

    sortedDividers.forEach((idx) => {
      const curr = chartData[idx];
      const prev = chartData[idx - 1];
      const currMs = new Date(curr?.effective_date || curr?.created_at || 0).getTime();
      const prevMs = prev ? new Date(prev?.effective_date || prev?.created_at || 0).getTime() : 0;
      const examToken = extractGradeSemesterToken(
        `${curr?.major_grade || ""} ${curr?.sub_title || ""} ${curr?.title || ""}`
      );

      let bestTb: any = null;
      let bestScore = -Infinity;

      (mainTextbooks || []).forEach((tb) => {
        const key = String(tb.class_textbook_id || `${tb.class_id}_${tb.book_id}`);
        const rawDate = tb.start_date || tb.created_at;
        const tbStartMs = rawDate ? new Date(rawDate).getTime() : NaN;
        const tbToken = extractGradeSemesterToken(tb.title);

        let score = 0;
        if (!usedBookKeys.has(key)) score += 18;
        if (curr?.class_id && String(tb.class_id) === String(curr.class_id)) score += 24;

        if (examToken && tbToken) {
          if (examToken === tbToken) score += 38;
          else score -= 45;
        }

        if (!isNaN(tbStartMs) && !isNaN(currMs) && currMs > 0) {
          const expectedStartMs = currMs - 7 * DAY_MS;
          const distDays = Math.abs(tbStartMs - expectedStartMs) / DAY_MS;
          score += Math.max(-45, 36 - distDays * 0.85);
          if (prevMs > 0 && tbStartMs >= prevMs - 21 * DAY_MS && tbStartMs <= currMs + 21 * DAY_MS) {
            score += 36;
          }
        }

        if (idx === maxDividerIdx && tb.status === "진행중") {
          score += 20;
        }

        if (score > bestScore) {
          bestScore = score;
          bestTb = tb;
        }
      });

      let chosenTitle = "";
      if (bestTb && bestScore >= 15) {
        chosenTitle = bestTb.title;
        usedBookKeys.add(
          String(bestTb.class_textbook_id || `${bestTb.class_id}_${bestTb.book_id}`)
        );
      } else if (idx === maxDividerIdx) {
        const activeMain =
          (mainTextbooks || []).find(
            (tb) =>
              tb.status === "진행중" &&
              (!curr?.class_id || String(tb.class_id) === String(curr.class_id))
          ) || (mainTextbooks || []).find((tb) => tb.status === "진행중");
        if (activeMain?.title) {
          chosenTitle = activeMain.title;
        }
      }

      if (!chosenTitle && examToken) {
        const tokenMatched = (mainTextbooks || []).find(
          (tb) => extractGradeSemesterToken(tb.title) === examToken
        );
        if (tokenMatched?.title) chosenTitle = tokenMatched.title;
      }

      if (!chosenTitle) {
        chosenTitle =
          curr?.sub_title ||
          (curr?.major_grade ? `${curr.major_grade} 과정` : "새 과정 시작");
      }

      const shortLabel =
        chosenTitle.length > 16 ? `${chosenTitle.slice(0, 15)}…` : chosenTitle;
      dividerLabelMap.set(idx, { fullLabel: chosenTitle, shortLabel });
    });

    const segments: number[][] = [];
    let currentSeg: number[] = [];
    chartData.forEach((_, i) => {
      if (dividerIndices.has(i) && currentSeg.length > 0) {
        segments.push(currentSeg);
        currentSeg = [i];
      } else {
        currentSeg.push(i);
      }
    });
    if (currentSeg.length > 0) segments.push(currentSeg);

    return (
      <div className="bg-white border border-slate-200 rounded-xl p-6 shadow-sm w-full shrink-0 flex flex-col">
        <div className="flex flex-col md:flex-row justify-between items-start mb-5 w-full gap-4">
          <div>
            <h3 className="text-[13px] font-bold text-brand mb-1.5">{chartHeading}</h3>
            <p className="text-xs font-bold text-slate-400 leading-relaxed whitespace-pre-wrap">
              {chartDescription}
            </p>
          </div>
          {isPeriodicMode ? (
            <div className="flex items-center gap-5 bg-slate-50 px-3.5 py-2.5 rounded-xl border border-slate-100 shrink-0">
              <div className="flex items-center gap-2">
                <div className="w-5 flex justify-center"><div className="w-3 h-3 bg-brand rounded-sm"></div></div>
                <span className="text-xs font-bold text-slate-600">내 점수</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="w-5 flex justify-center">
                  <svg width="20" height="10">
                    <line x1="0" y1="5" x2="20" y2="5" stroke="#94a3b8" strokeWidth="2" strokeDasharray="3 3" />
                    <circle cx="10" cy="5" r="3.5" fill="#ffffff" stroke="#94a3b8" strokeWidth="2" />
                  </svg>
                </div>
                <span className="text-xs font-bold text-slate-600">응시자 평균</span>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-2 gap-x-6 gap-y-2 bg-slate-50 p-3 rounded-xl border border-slate-100 shrink-0">
              <div className="flex items-center gap-2">
                <div className="w-5 flex justify-center"><div className="w-3 h-3 bg-brand rounded-sm"></div></div>
                <span className="text-xs font-bold text-slate-600">최초 점수(나)</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="w-5 flex justify-center"><div className="w-3 h-3 bg-[#93c5fd] rounded-sm"></div></div>
                <span className="text-xs font-bold text-slate-600">최종 점수(나)</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="w-5 flex justify-center">
                  <svg width="20" height="10">
                    <line x1="0" y1="5" x2="20" y2="5" stroke="#94a3b8" strokeWidth="2" strokeDasharray="3 3" />
                    <circle cx="10" cy="5" r="3.5" fill="#ffffff" stroke="#94a3b8" strokeWidth="2" />
                  </svg>
                </div>
                <span className="text-xs font-bold text-slate-600">최초 (평균)</span>
              </div>
              <div className="flex items-center gap-2">
                <div className="w-5 flex justify-center">
                  <svg width="20" height="10">
                    <line x1="0" y1="5" x2="20" y2="5" stroke="#10b981" strokeWidth="2" strokeDasharray="3 3" />
                    <circle cx="10" cy="5" r="3.5" fill="#ffffff" stroke="#10b981" strokeWidth="2" />
                  </svg>
                </div>
                <span className="text-xs font-bold text-slate-600">최종 (평균)</span>
              </div>
            </div>
          )}
        </div>

        <div
          ref={growthScrollRef}
          className="w-full overflow-x-auto overflow-y-hidden custom-scroll pb-2 mt-1"
        >
          <svg viewBox={`0 0 ${dynamicWidth} ${height}`} className="w-full" style={{ minWidth: dynamicWidth, height }}>
            {[0, 25, 50, 75, 100].map((score) => (
              <g key={score}>
                <line x1={paddingX - 10} y1={getY(score)} x2={dynamicWidth - 10} y2={getY(score)} stroke="#f1f5f9" strokeWidth="1.5" />
                <text x={paddingX - 15} y={getY(score) + 4} fontSize="10" fill="#94a3b8" textAnchor="end" fontWeight="bold">
                  {score}
                </text>
              </g>
            ))}

            {/* 막대 배경 */}
            {chartData.map((_, i) => {
              const cx = paddingX + i * xStep + 20;
              const barWidth = 32;
              return (
                <rect
                  key={`bg-${i}`}
                  x={cx - barWidth / 2}
                  y={getY(100)}
                  width={barWidth}
                  height={plotHeight}
                  fill="#f8fafc"
                  rx="6"
                />
              );
            })}

            {/* 🌟 새 과정 시작 구분선 (새로 시작하는 주교재 이름 기준 표시) */}
            {sortedDividers.map((idx) => {
              const midX = paddingX + (idx - 0.5) * xStep + 20;
              const lbl = dividerLabelMap.get(idx) || {
                fullLabel: "새 과정 시작",
                shortLabel: "새 과정 시작",
              };
              const pillWidth = estimateSvgPillWidth(lbl.shortLabel);
              const clampedPillX = Math.max(
                6,
                Math.min(dynamicWidth - pillWidth - 6, midX - pillWidth / 2)
              );
              return (
                <g key={`divider-${idx}`}>
                  <title>{`새 과정 시작 주교재: ${lbl.fullLabel}`}</title>
                  <line
                    x1={midX}
                    y1={24}
                    x2={midX}
                    y2={height - 8}
                    stroke="#f59e0b"
                    strokeWidth="2"
                    strokeDasharray="4 3"
                  />
                  <rect
                    x={clampedPillX}
                    y={4}
                    width={pillWidth}
                    height={18}
                    rx={9}
                    fill="#fffbeb"
                    stroke="#f59e0b"
                    strokeWidth="1.2"
                  />
                  <text
                    x={clampedPillX + pillWidth / 2}
                    y={16.5}
                    fontSize="9.5"
                    fill="#b45309"
                    textAnchor="middle"
                    fontWeight="800"
                  >
                    {lbl.shortLabel}
                  </text>
                </g>
              );
            })}

            {/* 학생 점수 막대 */}
            {chartData.map((r: any, i: number) => {
              const cx = paddingX + i * xStep + 20;
              const initialScore = Number(r.original_score) || 0;
              const finalScore = isPeriodicMode ? initialScore : (Number(r.final_score) || initialScore);
              const yInitial = getY(initialScore);
              const yFinal = getY(finalScore);
              const barWidth = isPeriodicMode ? 36 : 32;
              const shortTitle = formatShortBarLabel(r, mode);
              const subDateLabel = isPeriodicMode ? formatCompactDate(r) : "";
              const isSelectedBar =
                isPeriodicMode &&
                selectedAssignmentId != null &&
                String(r.assignment_id) === String(selectedAssignmentId);

              return (
                <g
                  key={`bar-${i}`}
                  onClick={
                    isPeriodicMode && onSelectAssignment
                      ? () => onSelectAssignment(r.assignment_id)
                      : undefined
                  }
                  className={isPeriodicMode && onSelectAssignment ? "cursor-pointer" : undefined}
                >
                  <title>
                    {isPeriodicMode
                      ? `${r.sub_title ? `[${r.sub_title}] ` : ""}${r.title} (${formatDateDisplay(r)}) - 내 점수 ${fmtAdminScore(initialScore)}점 / 응시자 평균 ${fmtAdminScore(r.class_init_avg)}점`
                      : `${r.title} (${formatDateDisplay(r)}) - 최초 ${fmtAdminScore(initialScore)}점 / 최종 ${fmtAdminScore(finalScore)}점`}
                  </title>
                  {isSelectedBar && (
                    <rect
                      x={cx - barWidth / 2 - 5}
                      y={getY(100) - 4}
                      width={barWidth + 10}
                      height={plotHeight + 8}
                      fill="#ecfdf5"
                      stroke="#10b981"
                      strokeWidth="1.5"
                      strokeDasharray="3 2"
                      rx="8"
                    />
                  )}
                  {!isPeriodicMode && finalScore > 0 && (
                    <rect
                      x={cx - barWidth / 2}
                      y={yFinal}
                      width={barWidth}
                      height={height - paddingBottom - yFinal}
                      fill="#93c5fd"
                      rx="6"
                      className="transition-all duration-500 hover:opacity-90"
                    />
                  )}
                  {initialScore > 0 && (
                    <rect
                      x={cx - barWidth / 2}
                      y={yInitial}
                      width={barWidth}
                      height={height - paddingBottom - yInitial}
                      fill={isPeriodicMode ? (isSelectedBar ? "#1e493b" : "#0f3d2e") : "#002864"}
                      rx="6"
                      className="transition-all duration-500 hover:opacity-90"
                    />
                  )}
                  <text
                    x={cx}
                    y={isPeriodicMode ? height - 20 : height - 15}
                    fontSize="10"
                    fill={isSelectedBar ? "#0f766e" : "#475569"}
                    textAnchor="middle"
                    fontWeight="800"
                  >
                    {shortTitle}
                  </text>
                  {isPeriodicMode && subDateLabel && (
                    <text
                      x={cx}
                      y={height - 7}
                      fontSize="9"
                      fill="#94a3b8"
                      textAnchor="middle"
                      fontWeight="700"
                    >
                      {subDateLabel}
                    </text>
                  )}
                </g>
              );
            })}

            {/* 과정 세그먼트별 평균 추이선 */}
            {segments.map((seg, sIdx) => {
              if (seg.length < 2) return null;
              const ptsInit = seg
                .map((idx) => `${paddingX + idx * xStep + 20},${getY(chartData[idx].class_init_avg)}`)
                .join(" ");
              const ptsFin = seg
                .map((idx) => `${paddingX + idx * xStep + 20},${getY(chartData[idx].class_fin_avg)}`)
                .join(" ");
              return (
                <g key={`seg-${sIdx}`}>
                  <polyline points={ptsInit} fill="none" stroke="#94a3b8" strokeWidth="2.5" strokeDasharray="4 4" />
                  {!isPeriodicMode && (
                    <polyline points={ptsFin} fill="none" stroke="#10b981" strokeWidth="2.5" strokeDasharray="4 4" />
                  )}
                </g>
              );
            })}

            {chartData.map((r: any, i: number) => {
              const cx = paddingX + i * xStep + 20;
              return (
                <g key={`avg-dots-${i}`}>
                  <circle cx={cx} cy={getY(r.class_init_avg)} r="4.5" fill="#ffffff" stroke="#94a3b8" strokeWidth="2.5" />
                  {!isPeriodicMode && (
                    <circle cx={cx} cy={getY(r.class_fin_avg)} r="4.5" fill="#ffffff" stroke="#10b981" strokeWidth="2.5" />
                  )}
                </g>
              );
            })}

            {chartData.map((r: any, i: number) => {
              const cx = paddingX + i * xStep + 20;
              const topScore = isPeriodicMode
                ? (Number(r.original_score) || 0)
                : (Number(r.final_score) || Number(r.original_score) || 0);
              const labelY = isPeriodicMode
                ? Math.max(22, getY(topScore) - 8)
                : getY(100) - 10;
              return topScore > 0 ? (
                <text
                  key={`text-${i}`}
                  x={cx}
                  y={labelY}
                  fontSize="12.5"
                  fill={isPeriodicMode ? "#1e493b" : "#1e3a8a"}
                  textAnchor="middle"
                  fontWeight="900"
                >
                  {fmtAdminScore(topScore)}
                </text>
              ) : null;
            })}
          </svg>
        </div>
      </div>
    );
  };

  const renderExamRecordCard = (ex: any, i: number, showMainQBadge: boolean = false) => {
    const initial = ex.original_score || 0;
    const final = ex.final_score || 0;
    const badgeLabel = ex.sub_title || ex.major_grade || "";
    const isPeriodicEval = ex.subTab === "midterm" || ex.subTab === "quarterly";
    return (
      <div
        key={ex.assignment_id || i}
        onClick={() => openExamReview(ex)}
        className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm flex flex-col justify-between hover:border-blue-400 hover:shadow-md transition-all cursor-pointer group gap-3"
      >
        <div className="flex justify-between items-start gap-2">
          <div className="flex flex-col gap-1.5 overflow-hidden pr-1 pt-0.5 min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap">
              {badgeLabel && (
                <span className="text-[11px] font-bold bg-indigo-50 text-indigo-700 border border-indigo-200 px-1.5 py-0.5 rounded shrink-0">
                  {badgeLabel}
                </span>
              )}
              {showMainQBadge && ex.main_question_count > 0 && (
                <span className="text-[11px] font-bold bg-slate-100 text-slate-600 border border-slate-200 px-1.5 py-0.5 rounded shrink-0">
                  메인 {ex.main_question_count}문항
                  {ex.total_item_count > ex.main_question_count ? ` (세부 ${ex.total_item_count})` : ""}
                </span>
              )}
            </div>
            <div
              className="text-[13px] font-bold text-slate-700 truncate group-hover:text-blue-600 transition-colors"
              title={ex.title}
            >
              {ex.title}
            </div>
            <div className="text-xs text-slate-400 font-bold">{formatDateDisplay(ex)}</div>
          </div>

          {isPeriodicEval ? (
            <div className="flex flex-col gap-0.5 shrink-0">
              <div className="flex items-center justify-between bg-slate-50 px-2.5 py-1 rounded-md border border-slate-100 group-hover:bg-blue-50 group-hover:border-blue-100 transition-colors gap-3">
                <span className="text-xs font-bold text-slate-500">내 점수</span>
                <span className="text-[13px] font-extrabold text-brand min-w-[42px] text-right whitespace-nowrap">
                  {initial}점
                </span>
              </div>
              <div className="flex items-center justify-between px-2.5 py-0.5 gap-3">
                <span className="text-xs font-bold text-slate-500">평균</span>
                <span className="text-xs font-bold text-slate-600 min-w-[42px] text-right whitespace-nowrap">
                  {ex.class_init_avg}점
                </span>
              </div>
            </div>
          ) : (
            <div className="flex flex-col gap-0.5 shrink-0">
              <div className="flex items-center bg-slate-50 px-2 py-1 rounded-md border border-slate-100 group-hover:bg-blue-50 group-hover:border-blue-100 transition-colors">
                <span className="text-xs font-bold text-slate-500 w-10 text-left">내 점수</span>
                <span className="text-[13px] font-bold text-brand min-w-[38px] text-right whitespace-nowrap">{initial}점</span>
                <span className="text-slate-300 text-xs w-6 text-center">➔</span>
                <span className="text-[13px] font-bold text-blue-600 min-w-[38px] text-right whitespace-nowrap">{final}점</span>
              </div>
              <div className="flex items-center px-2 py-0.5">
                <span className="text-xs font-bold text-slate-500 w-10 text-left">평균</span>
                <span className="text-xs font-bold text-slate-600 min-w-[38px] text-right whitespace-nowrap">{ex.class_init_avg}점</span>
                <span className="text-slate-300 text-xs w-6 text-center">➔</span>
                <span className="text-xs font-bold text-emerald-600 min-w-[38px] text-right whitespace-nowrap">{ex.class_fin_avg}점</span>
              </div>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-1.5 mt-auto pt-1">
          <div className="flex flex-wrap gap-1">
            {ex.oCount > 0 && <span className="bg-emerald-50 text-emerald-600 border border-emerald-200 px-1.5 py-0.5 rounded text-xs font-bold">○ 정답 ({ex.oCount})</span>}
            {(ex.triCount || 0) > 0 && <span className="bg-amber-50 text-amber-600 border border-amber-200 px-1.5 py-0.5 rounded text-xs font-bold">△ 부분 ({ex.triCount})</span>}
            {!isPeriodicEval && ex.roCount > 0 && <span className="bg-blue-50 text-blue-600 border border-blue-200 px-1.5 py-0.5 rounded text-xs font-bold">RO 정정 ({ex.roCount})</span>}
            {!isPeriodicEval && ex.toCount > 0 && <span className="bg-teal-50 text-teal-600 border border-teal-200 px-1.5 py-0.5 rounded text-xs font-bold">TO 힌트 ({ex.toCount})</span>}
            {!isPeriodicEval && (ex.tcCount || 0) > 0 && <span className="bg-violet-50 text-violet-600 border border-violet-200 px-1.5 py-0.5 rounded text-xs font-bold">TC 선생님고침 ({ex.tcCount})</span>}
            {ex.xCount > 0 && <span className="bg-rose-50 text-rose-500 border border-rose-200 px-1.5 py-0.5 rounded text-xs font-bold">× 오답 ({ex.xCount})</span>}
            {!isPeriodicEval && ex.xCount === 0 && ex.isAllResolved && (ex.roCount > 0 || ex.toCount > 0 || (ex.tcCount || 0) > 0 || final < 100) && (
              <span className="bg-emerald-50 text-emerald-700 border border-emerald-200 px-1.5 py-0.5 rounded text-xs font-bold">✓ 마무리 완료</span>
            )}
          </div>
          <div className="flex items-center gap-2 ml-auto">
            {isPeriodicEval && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  window.open(`/print/eval-report?assignment_id=${ex.assignment_id}`, "_blank");
                }}
                className="px-2.5 py-1 rounded-lg bg-[#1e493b] hover:bg-[#122e25] text-white text-[11px] font-extrabold shadow-sm transition-colors flex items-center gap-1 shrink-0"
                title="A4 1페이지 성적 분석 리포트 열기 (인쇄·PDF 저장)"
              >
                📊 분석 리포트
              </button>
            )}
            <span className="text-[11px] font-bold text-slate-400 group-hover:text-blue-600 transition-colors">
              답안 상세 ➔
            </span>
          </div>
        </div>
      </div>
    );
  };

  const renderWeeklyFormatSection = (
    mode: "weekly" | "weekly_incorrect",
    results: any[],
    categories: any[]
  ) => {
    const isWeekly = mode === "weekly";
    const chartHeading = isWeekly
      ? "최근 주간테스트 성장 그래프 (나 vs 반 평균)"
      : "최근 주차별 오답 성취 그래프 (나 vs 반 평균)";
    const chartDesc = isWeekly
      ? "최초 정답(O)과 오답 정정(RO, TO) 후의 최종 점수 및 같은 시험지의 반 평균 변화입니다.\n새 과정의 1주차 평가가 시작될 때 새로 시작하는 주교재 이름으로 구분선이 표시됩니다."
      : "주차별 오답 프린트의 최초 정답(O)과 정정(RO, TO) 후 최종 점수 변화입니다.\n새 과정의 1주차 오답이 시작될 때 새로 시작하는 주교재 이름으로 구분선이 표시됩니다.";
    const listTitle = isWeekly ? "주간테스트 상세 기록" : "주차별 오답 상세 기록";

    return (
      <div className="flex flex-col lg:flex-row gap-6">
        <div className="flex-[3] flex flex-col gap-6 min-w-0">
          {renderGrowthChart(results, mode, chartHeading, chartDesc, true)}
          <div className="bg-white p-6 rounded-xl border border-slate-200 shadow-sm flex-1">
            <div className="flex items-center justify-between mb-4 border-b border-slate-100 pb-2">
              <h3 className="font-bold text-slate-700 text-[13px] flex items-center gap-1.5">
                <span className="w-1 h-3 bg-emerald-500 rounded-full"></span>
                {listTitle}
              </h3>
              <span className="text-xs font-bold text-slate-400">총 {results.length}건</span>
            </div>
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
              {results.length === 0 ? (
                <div className="col-span-full text-xs text-slate-400 text-center py-8 bg-slate-50 rounded-xl font-bold">
                  {isWeekly ? "주간테스트 기록이 없습니다." : "주차별 오답 기록이 없습니다."}
                </div>
              ) : (
                results.map((ex, i) => renderExamRecordCard(ex, i, false))
              )}
            </div>
          </div>
        </div>

        <div className="flex-[2] flex flex-col gap-6 min-w-0">
          <div className="bg-white p-6 rounded-xl border border-slate-200 shadow-sm flex flex-col h-full">
            <div className="flex justify-between items-start mb-4 border-b border-slate-100 pb-2.5 shrink-0 gap-2">
              <div>
                <h3 className="font-bold text-slate-700 text-[13px] flex items-center gap-1.5">
                  <span className="w-1 h-3 bg-indigo-500 rounded-full"></span>단원별 성취도 분석
                </h3>
                <p className="text-[11px] font-bold text-slate-400 mt-0.5">
                  최근 2개월 문항 수 상위 최대 8개 단원
                </p>
              </div>
              <div className="flex gap-2.5 shrink-0 pt-0.5 items-center">
                <span className="text-xs font-extrabold text-[#ea580c] flex items-center gap-1">
                  <span className="w-2.5 h-2.5 bg-[#f97316] rounded-sm ring-2 ring-orange-100 inline-block"></span>
                  최초
                </span>
                <span className="text-xs font-extrabold text-[#2563eb] flex items-center gap-1">
                  <span className="w-2.5 h-2.5 bg-[#2563eb] rounded-sm ring-2 ring-blue-100 inline-block"></span>
                  최종
                </span>
              </div>
            </div>
            <div className="flex-1 flex flex-col">
              <div className="flex items-center justify-center py-2 shrink-0">
                <RadarChart data={categories} />
              </div>
              <div className="mt-6 space-y-3 flex-1 overflow-y-auto custom-scroll pr-1">
                {categories.length === 0 && (
                  <div className="text-center py-10 text-slate-400 text-xs font-bold bg-slate-50 rounded-xl">
                    최근 2개월 내 성취도 데이터가 없습니다.
                  </div>
                )}
                {categories.map((cat: any, i: number) => {
                  const hasRetryGain =
                    cat.initial_rate > 0 && cat.initial_rate < cat.final_rate;
                  return (
                    <div key={cat.code || i} className="flex flex-col gap-1">
                      <div className="flex justify-between items-center text-xs font-bold text-slate-700 mb-1">
                        <span className="truncate pr-2">
                          {cat.name}
                          <span className="text-[11px] text-slate-400 font-semibold ml-1">({cat.total}문항)</span>
                        </span>
                        <span className="shrink-0 flex items-center gap-1 tabular-nums">
                          <span className="text-[11px] text-[#ea580c] font-bold">최초 {cat.initial_rate}%</span>
                          <span className="text-slate-300 text-[10px]">➔</span>
                          <span className="text-[#2563eb] font-extrabold">최종 {cat.final_rate}%</span>
                        </span>
                      </div>
                      <div className="w-full bg-slate-100 h-2.5 rounded-full relative overflow-hidden">
                        <div
                          className="absolute top-0 left-0 h-full bg-[#2563eb] rounded-full transition-all duration-700"
                          style={{ width: `${cat.final_rate}%` }}
                        ></div>
                        {cat.initial_rate > 0 && (
                          <div
                            className={`absolute top-0 left-0 h-full bg-[#f97316] transition-all duration-700 ${
                              hasRetryGain
                                ? "rounded-l-full border-r-2 border-white"
                                : "rounded-full"
                            }`}
                            style={{ width: `${cat.initial_rate}%` }}
                          ></div>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  };

  const renderPeriodicQuestionSliceTable = (
    questions: any[],
    startIdx: number,
    endIdx: number,
    hideQuestionPoints: boolean
  ) => {
    const slice = questions.slice(startIdx, endIdx);
    if (slice.length === 0) return null;
    const totalCols = Math.max(slice.length, Math.min(15, endIdx - startIdx));
    const emptyCount = Math.max(0, totalCols - slice.length);

    return (
      <div className="overflow-x-auto rounded-lg border border-slate-300 bg-white">
        <table className="w-full min-w-[640px] table-fixed border-collapse text-center">
          <tbody>
            {/* 1행: 문항 번호 */}
            <tr className="bg-slate-100/90 border-b border-slate-300">
              <th className="w-[74px] py-1.5 px-1 text-[11px] font-extrabold text-slate-700 border-r border-slate-300">
                문항
              </th>
              {slice.map((q: any) => (
                <td
                  key={q.qNum}
                  className="py-1.5 px-0.5 text-xs font-black text-slate-800 border-r border-slate-200 last:border-r-0 tabular-nums"
                >
                  <span>{q.qNum}</span>
                  {q.subCount > 1 && (
                    <span
                      className="text-[10px] font-bold text-indigo-600 ml-0.5"
                      title={`서브문항 ${q.subCount}개로 구성된 대문항`}
                    >
                      ({q.subCount})
                    </span>
                  )}
                </td>
              ))}
              {Array.from({ length: emptyCount }).map((_, idx) => (
                <td
                  key={`empty-h-${idx}`}
                  className="py-1.5 bg-slate-50 border-r border-slate-200 last:border-r-0"
                />
              ))}
            </tr>

            {/* 2행: 교과역량 */}
            <tr className="bg-white border-b border-slate-200">
              <th className="py-1.5 px-1 text-[10.5px] font-bold text-slate-600 bg-slate-50 border-r border-slate-300">
                교과역량
              </th>
              {slice.map((q: any) => {
                const topicLabel = [q.unitName, q.detailTopic]
                  .filter(Boolean)
                  .filter((v, i, arr) => arr.indexOf(v) === i)
                  .join(" > ");
                return (
                  <td
                    key={q.qNum}
                    title={topicLabel ? `${q.qNum}번 단원/유형: ${topicLabel}` : `${q.qNum}번`}
                    className="py-1 px-0.5 border-r border-slate-200 last:border-r-0 align-middle"
                  >
                    <div className="flex flex-col items-center justify-center leading-tight gap-0.5">
                      {(q.competencies || []).map((comp: string, cIdx: number) => {
                        const meta = ADMIN_COMPETENCY_META[comp] || { textCls: "text-slate-700" };
                        return (
                          <span
                            key={comp}
                            className={`${meta.textCls} whitespace-nowrap ${
                              cIdx === 0
                                ? "text-[10.5px] font-extrabold"
                                : "text-[9px] font-semibold opacity-80"
                            }`}
                          >
                            {comp}
                          </span>
                        );
                      })}
                    </div>
                  </td>
                );
              })}
              {Array.from({ length: emptyCount }).map((_, idx) => (
                <td
                  key={`empty-c-${idx}`}
                  className="py-1 bg-slate-50 border-r border-slate-200 last:border-r-0"
                />
              ))}
            </tr>

            {/* 3행: 배점 · 정답률 */}
            <tr className="bg-white border-b border-slate-200">
              <th className="py-1.5 px-1 text-[10.5px] font-bold text-slate-600 bg-slate-50 border-r border-slate-300">
                {hideQuestionPoints ? "정답률" : "배점·정답률"}
              </th>
              {slice.map((q: any) => {
                const tierCls =
                  q.diffTier === "KILLER"
                    ? "text-purple-700 font-extrabold"
                    : q.diffTier === "BASIC"
                    ? "text-emerald-700 font-bold"
                    : "text-slate-600 font-semibold";
                return (
                  <td
                    key={q.qNum}
                    className={`py-1 px-0.5 text-[10px] border-r border-slate-200 last:border-r-0 tabular-nums whitespace-nowrap ${tierCls}`}
                  >
                    {hideQuestionPoints
                      ? `${q.questionAccPct}%`
                      : `${fmtAdminScore(q.maxScore)}점·${q.questionAccPct}%`}
                  </td>
                );
              })}
              {Array.from({ length: emptyCount }).map((_, idx) => (
                <td
                  key={`empty-p-${idx}`}
                  className="py-1 bg-slate-50 border-r border-slate-200 last:border-r-0"
                />
              ))}
            </tr>

            {/* 4행: 결과 (○ / △ / ×) 및 부분점수·채점기호 툴팁 */}
            <tr>
              <th className="py-1.5 px-1 text-[11px] font-extrabold text-slate-700 bg-slate-50 border-r border-slate-300">
                결과
              </th>
              {slice.map((q: any) => {
                const isO = q.status === "O";
                const isTri = q.status === "TRI";
                const subGrades: any[] = Array.isArray(q.subGrades) ? q.subGrades : [];
                const subCodeSummary =
                  subGrades.length > 1
                    ? subGrades
                        .map(
                          (sg, sIdx) =>
                            `(${sIdx + 1}) ${sg.code || "-"} [${fmtAdminScore(sg.earned)}/${fmtAdminScore(sg.subScore)}점]`
                        )
                        .join(", ")
                    : subGrades.length === 1 && subGrades[0].code
                    ? `채점기호: ${subGrades[0].code} [${fmtAdminScore(q.initEarned)}/${fmtAdminScore(q.maxScore)}점]`
                    : `${fmtAdminScore(q.initEarned)}/${fmtAdminScore(q.maxScore)}점`;
                const topicLabel = [q.unitName, q.detailTopic]
                  .filter(Boolean)
                  .filter((v, i, arr) => arr.indexOf(v) === i)
                  .join(" > ");
                const tooltipText = [
                  `${q.qNum}번 (${isO ? "○ 완답" : isTri ? "△ 부분점수" : "× 오답"})`,
                  topicLabel ? `단원: ${topicLabel}` : "",
                  subCodeSummary,
                ]
                  .filter(Boolean)
                  .join(" | ");

                return (
                  <td
                    key={q.qNum}
                    title={tooltipText}
                    className={`py-1.5 px-0.5 border-r border-slate-200 last:border-r-0 align-middle ${
                      isO
                        ? "bg-emerald-50/70 text-emerald-600"
                        : isTri
                        ? "bg-amber-50/80 text-amber-600"
                        : "bg-rose-50/60 text-rose-500"
                    }`}
                  >
                    <div className="flex flex-col items-center justify-center leading-none">
                      <span className="text-[15px] font-black">
                        {isO ? "○" : isTri ? "△" : "×"}
                      </span>
                      {isTri && !hideQuestionPoints && (
                        <span className="text-[9px] font-extrabold text-amber-700 mt-0.5 tabular-nums">
                          {fmtAdminScore(q.initEarned)}/{fmtAdminScore(q.maxScore)}
                        </span>
                      )}
                    </div>
                  </td>
                );
              })}
              {Array.from({ length: emptyCount }).map((_, idx) => (
                <td
                  key={`empty-r-${idx}`}
                  className="py-1.5 bg-slate-50 border-r border-slate-200 last:border-r-0"
                />
              ))}
            </tr>
          </tbody>
        </table>
      </div>
    );
  };

  const renderPeriodicEvalSection = (mode: "midterm" | "quarterly", results: any[]) => {
    const isMidterm = mode === "midterm";
    const evalLabel = isMidterm ? "중간평가" : "분기평가";
    const expectedMainCount = isMidterm ? 20 : 30;
    const reports = periodicReportsBySubTab[mode] || [];
    const safeIdx = Math.min(
      selectedPeriodicIdxByTab[mode] || 0,
      Math.max(0, (reports.length || results.length) - 1)
    );
    const activeReport = reports[safeIdx] || null;
    const activeSummary =
      (activeReport
        ? results.find((r) => String(r.assignment_id) === String(activeReport.assignment_id))
        : null) ||
      results[safeIdx] ||
      null;

    const handleSelectByAssignmentId = (assignmentId: any) => {
      const targetIdx = reports.findIndex(
        (rep) => String(rep.assignment_id) === String(assignmentId)
      );
      if (targetIdx >= 0) {
        setSelectedPeriodicIdxByTab((prev) => ({ ...prev, [mode]: targetIdx }));
      } else {
        const resIdx = results.findIndex(
          (r) => String(r.assignment_id) === String(assignmentId)
        );
        if (resIdx >= 0) {
          setSelectedPeriodicIdxByTab((prev) => ({ ...prev, [mode]: resIdx }));
        }
      }
    };

    if (results.length === 0) {
      return (
        <div className="bg-white p-10 rounded-xl border border-slate-200 shadow-sm text-center">
          <div className="text-sm font-bold text-slate-400">
            응시한 {evalLabel} 기록이 없습니다.
          </div>
          <p className="text-xs text-slate-400 mt-1">
            {evalLabel} 채점(O/X 또는 abc·xyz·pq)이 완료되면 성적 추이 그래프와 문항별 상세 점수표가 자동으로 표시됩니다.
          </p>
        </div>
      );
    }

    const reportByAssignMap = new Map<string, any>();
    reports.forEach((rep) => reportByAssignMap.set(String(rep.assignment_id), rep));

    return (
      <div className="space-y-6">
        {/* 1. 상단 분기별/회차별 막대그래프 (막대 클릭 시 아래 상세 점수표 연동) */}
        {renderGrowthChart(
          results,
          mode,
          `${evalLabel} 성적 추이 막대그래프 (나 vs 응시자 평균)`,
          `응시한 ${evalLabel}(기본 메인 ${expectedMainCount}문항 · abc/xyz/pq 부분점수 및 서브문항 배점 반영)의 원점수 및 동일 시험지 응시자 평균 비교입니다. 막대를 클릭하면 아래 상세 점수표가 전환됩니다.`,
          false,
          activeReport?.assignment_id ?? activeSummary?.assignment_id,
          handleSelectByAssignmentId
        )}

        {/* 2. 회차별 종합 성적 요약 비교표 (한눈에 보는 분기별 점수표) */}
        <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 bg-slate-50/60">
            <div className="flex items-center gap-2">
              <span
                className={`w-1.5 h-4 rounded-full ${
                  isMidterm ? "bg-indigo-600" : "bg-[#1e493b]"
                }`}
              />
              <h3 className="font-extrabold text-slate-800 text-[13.5px]">
                {evalLabel} 회차별 성적 비교 요약표
              </h3>
              <span className="text-[11px] font-bold text-slate-400">
                (행 클릭 시 하단 문항별 정오표 및 상세 분석 전환)
              </span>
            </div>
            <span className="text-xs font-bold text-slate-500">
              총 {results.length}회 응시
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full min-w-[920px] text-xs border-collapse">
              <thead>
                <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 whitespace-nowrap">
                  <th className="py-2.5 px-4 text-left font-extrabold whitespace-nowrap">시행일</th>
                  <th className="py-2.5 px-3 text-left font-extrabold whitespace-nowrap">과정 · 평가명</th>
                  <th className="py-2.5 px-3 text-center font-extrabold whitespace-nowrap">원점수</th>
                  <th className="py-2.5 px-3 text-center font-extrabold whitespace-nowrap">응시자 평균</th>
                  <th className="py-2.5 px-3 text-center font-extrabold whitespace-nowrap">평균 대비</th>
                  <th className="py-2.5 px-3 text-center font-extrabold whitespace-nowrap">
                    문항 결과 (○ / △ / ×)
                  </th>
                  <th className="py-2.5 px-3 text-center font-extrabold whitespace-nowrap">
                    체감 난이도별 성취율
                  </th>
                  <th className="py-2.5 px-4 text-right font-extrabold whitespace-nowrap">상세 · 리포트</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {results.map((ex, idx) => {
                  const rep = reportByAssignMap.get(String(ex.assignment_id));
                  const isSelectedRow =
                    String(ex.assignment_id) ===
                    String(activeReport?.assignment_id ?? activeSummary?.assignment_id);
                  const myScore = roundScore(rep?.initTotalScore ?? ex.original_score ?? 0);
                  const avgScore = roundScore(rep?.cohortAvgInit ?? ex.class_init_avg ?? 0);
                  const diffScore = roundScore(myScore - avgScore);
                  const oCnt = rep?.fullCorrectCount ?? ex.oCount ?? 0;
                  const triCnt = rep?.partialCount ?? ex.triCount ?? 0;
                  const xCnt = rep?.wrongCount ?? ex.xCount ?? 0;
                  const courseTag = rep?.courseBadge || ex.sub_title || ex.major_grade || "";
                  const diffRows: any[] = rep?.diffRows || [];
                  const basicRow = diffRows.find((d) => d.key === "BASIC");
                  const midRow = diffRows.find((d) => d.key === "MID");
                  const killerRow = diffRows.find((d) => d.key === "KILLER");

                  return (
                    <tr
                      key={ex.assignment_id || idx}
                      onClick={() => handleSelectByAssignmentId(ex.assignment_id)}
                      className={`cursor-pointer transition-colors ${
                        isSelectedRow
                          ? "bg-emerald-50/50 hover:bg-emerald-50/80"
                          : "hover:bg-slate-50"
                      }`}
                    >
                      <td className="py-3 px-4 font-bold text-slate-600 tabular-nums whitespace-nowrap">
                        <div className="flex items-center gap-1.5 whitespace-nowrap">
                          {isSelectedRow && (
                            <span className="w-1.5 h-1.5 rounded-full bg-[#1e493b] shrink-0" />
                          )}
                          <span>{formatDateDisplay(ex)}</span>
                        </div>
                      </td>
                      <td className="py-3 px-3 whitespace-nowrap">
                        <div className="flex items-center gap-1.5 whitespace-nowrap">
                          {courseTag && (
                            <span className="text-[11px] font-extrabold bg-[#1e493b]/10 text-[#1e493b] px-2 py-0.5 rounded whitespace-nowrap shrink-0">
                              {courseTag}
                            </span>
                          )}
                          <span className="font-extrabold text-slate-800 whitespace-nowrap">{ex.title}</span>
                          {ex.main_question_count > 0 && (
                            <span className="text-[10.5px] font-semibold text-slate-400 whitespace-nowrap shrink-0">
                              ({ex.main_question_count}문항
                              {ex.total_item_count > ex.main_question_count
                                ? ` · 세부 ${ex.total_item_count}`
                                : ""}
                              )
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-center whitespace-nowrap">
                        <span className="text-[14px] font-black text-[#1e493b] tabular-nums whitespace-nowrap">
                          {fmtAdminScore(myScore)}점
                        </span>
                      </td>
                      <td className="py-3 px-3 text-center font-bold text-slate-600 tabular-nums whitespace-nowrap">
                        {fmtAdminScore(avgScore)}점
                        {(rep?.cohortSampleCount || ex.takers || 0) > 1 && (
                          <span className="text-[10.5px] text-slate-400 font-semibold ml-1 whitespace-nowrap">
                            ({rep?.cohortSampleCount || ex.takers}명)
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 text-center tabular-nums whitespace-nowrap">
                        <span
                          className={`inline-block px-2 py-0.5 rounded-full text-[11px] font-extrabold whitespace-nowrap ${
                            diffScore > 0
                              ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                              : diffScore < 0
                              ? "bg-rose-50 text-rose-600 border border-rose-200"
                              : "bg-slate-100 text-slate-600"
                          }`}
                        >
                          {diffScore > 0
                            ? `+${fmtAdminScore(diffScore)}점`
                            : diffScore < 0
                            ? `${fmtAdminScore(diffScore)}점`
                            : "평균 동일"}
                        </span>
                      </td>
                      <td className="py-3 px-3 text-center whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5 font-extrabold text-[11px] tabular-nums whitespace-nowrap">
                          <span className="px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 whitespace-nowrap shrink-0">
                            ○ {oCnt}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 whitespace-nowrap shrink-0">
                            △ {triCnt}
                          </span>
                          <span className="px-1.5 py-0.5 rounded bg-rose-50 text-rose-600 border border-rose-200 whitespace-nowrap shrink-0">
                            × {xCnt}
                          </span>
                        </div>
                      </td>
                      <td className="py-3 px-3 text-center whitespace-nowrap">
                        {diffRows.length > 0 ? (
                          <div className="inline-flex items-center gap-1 text-[10.5px] font-bold tabular-nums whitespace-nowrap">
                            {basicRow && basicRow.qCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-teal-50 text-teal-700 whitespace-nowrap shrink-0">
                                기본 {basicRow.initPct}%
                              </span>
                            )}
                            {midRow && midRow.qCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-blue-50 text-blue-700 whitespace-nowrap shrink-0">
                                응용 {midRow.initPct}%
                              </span>
                            )}
                            {killerRow && killerRow.qCount > 0 && (
                              <span className="px-1.5 py-0.5 rounded bg-purple-50 text-purple-700 whitespace-nowrap shrink-0">
                                심화 {killerRow.initPct}%
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="text-slate-400">-</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right whitespace-nowrap">
                        <div className="inline-flex items-center justify-end gap-1.5 whitespace-nowrap">
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              openExamReview(ex);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-white hover:bg-slate-100 text-slate-700 border border-slate-300 text-[11px] font-extrabold transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1"
                            title="세부 채점표(abc/xyz/pq 또는 O/X) 열기"
                          >
                            📝 채점표
                          </button>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              window.open(
                                `/print/eval-report?assignment_id=${ex.assignment_id}`,
                                "_blank"
                              );
                            }}
                            className="px-2.5 py-1 rounded-lg bg-[#1e493b] hover:bg-[#122e25] text-white text-[11px] font-extrabold shadow-sm transition-colors whitespace-nowrap shrink-0 inline-flex items-center gap-1"
                            title="A4 1페이지 성적 분석 리포트 새 창 열기"
                          >
                            📊 리포트
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>

        {/* 3. 선택 회차 디테일 점수표 (진단평가 리포트 상단형 1~30번 ○/△/× 정오표 + 난이도·교과역량 심층 점수표) */}
        {activeReport && (
          <div className="bg-white rounded-xl border border-slate-200 shadow-sm overflow-hidden space-y-6 p-6">
            {/* 3-A. 선택 회차 상단 종합 스코어 헤더 */}
            <div className="rounded-xl bg-gradient-to-r from-[#1e493b] via-[#173a2f] to-[#0f251d] text-white p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4 shadow-sm">
              <div className="space-y-1.5">
                <div className="flex items-center gap-2 flex-wrap">
                  <span className="px-2.5 py-0.5 rounded-md bg-white/15 text-emerald-100 text-xs font-extrabold">
                    과정: {activeReport.courseBadge || evalLabel}
                  </span>
                  <span className="text-xs font-bold text-emerald-100/80 tabular-nums">
                    시행일:{" "}
                    {activeSummary
                      ? formatDateDisplay(activeSummary)
                      : formatDateDisplay(activeReport)}
                  </span>
                  <span className="text-xs font-semibold text-emerald-200/80">
                    · 메인 {activeReport.totalMainQuestions}문항
                    {activeReport.totalSubItems > activeReport.totalMainQuestions
                      ? ` (세부 ${activeReport.totalSubItems}문항)`
                      : ""}
                  </span>
                </div>
                <h3 className="text-lg font-black tracking-tight text-white">
                  {activeReport.title} — 상세 채점 및 영역별 점수표
                </h3>
                <p className="text-[11.5px] text-emerald-100/80 font-medium">
                  채점 기호(abc / xyz / pq 및 O / X) 기준 완답은{" "}
                  <strong className="text-emerald-300">○</strong>, 부분점수(q 등) 또는 서브문항
                  일부 정답은 <strong className="text-amber-300">△</strong>, 오답은{" "}
                  <strong className="text-rose-300">×</strong>로 표시됩니다. (각 문항에 마우스를
                  올리면 세부 채점기호와 단원을 확인할 수 있습니다)
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3 shrink-0">
                <div className="bg-white/10 border border-white/15 rounded-xl px-4 py-2.5 text-right">
                  <div className="text-[11px] font-bold text-emerald-200">원점수 종합 성적</div>
                  <div className="flex items-baseline justify-end gap-1 mt-0.5">
                    <span className="text-3xl font-black leading-none tabular-nums">
                      {fmtAdminScore(activeReport.initTotalScore)}
                    </span>
                    <span className="text-xs font-bold text-emerald-100">점 / 100</span>
                  </div>
                </div>

                <div className="bg-white/10 border border-white/15 rounded-xl px-4 py-2.5 space-y-1">
                  <div className="flex items-center justify-between gap-3 text-xs">
                    <span className="text-emerald-100/85 font-bold">응시자 평균</span>
                    <span className="font-black tabular-nums">
                      {fmtAdminScore(activeReport.cohortAvgInit)}점
                      {(() => {
                        const diff = roundScore(
                          (activeReport.initTotalScore || 0) - (activeReport.cohortAvgInit || 0)
                        );
                        if (diff === 0) return null;
                        return (
                          <span
                            className={`ml-1.5 text-[11px] ${
                              diff > 0 ? "text-emerald-300" : "text-rose-200"
                            }`}
                          >
                            ({diff > 0 ? `+${fmtAdminScore(diff)}` : fmtAdminScore(diff)})
                          </span>
                        );
                      })()}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 text-[11px] font-extrabold tabular-nums">
                    <span className="px-2 py-0.5 rounded-full bg-emerald-400/20 text-emerald-200">
                      ○ 정답 {activeReport.fullCorrectCount}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-amber-400/25 text-amber-200">
                      △ 부분 {activeReport.partialCount}
                    </span>
                    <span className="px-2 py-0.5 rounded-full bg-rose-400/20 text-rose-200">
                      × 오답 {activeReport.wrongCount}
                    </span>
                  </div>
                </div>

                <div className="flex flex-col gap-1.5">
                  {activeSummary && (
                    <button
                      type="button"
                      onClick={() => openExamReview(activeSummary)}
                      className="px-3 py-1.5 rounded-lg bg-white text-[#1e493b] hover:bg-emerald-50 text-xs font-extrabold shadow-sm transition-colors whitespace-nowrap"
                    >
                      📝 채점 상세 / 수정
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() =>
                      window.open(
                        `/print/eval-report?assignment_id=${activeReport.assignment_id}`,
                        "_blank"
                      )
                    }
                    className="px-3 py-1.5 rounded-lg bg-emerald-500/25 hover:bg-emerald-500/35 border border-emerald-300/40 text-white text-xs font-extrabold transition-colors whitespace-nowrap"
                  >
                    🖨️ 인쇄용 A4 리포트
                  </button>
                </div>
              </div>
            </div>

            {/* 3-B. 진단평가 리포트 상단 스타일 1~30번 문항별 상세 채점 결과표 */}
            <div className="space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="text-[13.5px] font-extrabold text-slate-800 flex items-center gap-1.5">
                  <span className="w-1.5 h-3.5 rounded-full bg-[#1e493b]" />
                  문항별 상세 채점 결과표 (1~{activeReport.totalMainQuestions}번)
                </h4>
                <div className="flex flex-wrap items-center gap-3 text-[11px] font-bold text-slate-500">
                  <span className="inline-flex items-center gap-1">
                    <span className="text-emerald-600 font-black">○</span> 완답(100%)
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="text-amber-600 font-black">△</span> 부분점수(q 등) · 서브문항 일부 정답
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="text-rose-500 font-black">×</span> 오답(0점)
                  </span>
                </div>
              </div>

              {(() => {
                const qs: any[] = activeReport.questions || [];
                const rowSize = qs.length <= 20 ? 10 : 15;
                const slices: { start: number; end: number }[] = [];
                for (let s = 0; s < qs.length; s += rowSize) {
                  slices.push({ start: s, end: Math.min(qs.length, s + rowSize) });
                }
                return (
                  <div className="space-y-2.5">
                    {slices.map((sl) => (
                      <div key={sl.start}>
                        {renderPeriodicQuestionSliceTable(
                          qs,
                          sl.start,
                          sl.end,
                          Boolean(activeReport.hideQuestionPoints)
                        )}
                      </div>
                    ))}
                  </div>
                );
              })()}
            </div>

            {/* 3-C. 하단 2열 심층 점수표: 체감 난이도별 득점표 & 5대 수학 교과역량 성취표 */}
            <div className="grid grid-cols-1 xl:grid-cols-2 gap-5">
              {/* 좌측: 체감 난이도 구간별 상세 점수표 */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/40 p-4 flex flex-col gap-3.5">
                <div className="flex items-center justify-between">
                  <h4 className="text-[13px] font-extrabold text-slate-800 flex items-center gap-1.5">
                    <span className="w-1.5 h-3.5 rounded-full bg-teal-600" />
                    체감 난이도 구간별 상세 점수표
                  </h4>
                  <span className="text-[11px] font-bold text-indigo-700 bg-indigo-50 border border-indigo-100 px-2 py-0.5 rounded">
                    문항 정답률 기준 3단계
                  </span>
                </div>

                <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 whitespace-nowrap">
                        <th className="py-2 px-3 text-left font-extrabold whitespace-nowrap">체감 난이도 구간</th>
                        <th className="py-2 px-2 text-center font-extrabold whitespace-nowrap">문항수</th>
                        <th className="py-2 px-2 text-center font-extrabold whitespace-nowrap">배점합</th>
                        <th className="py-2 px-2 text-center font-extrabold whitespace-nowrap">평균</th>
                        <th className="py-2 px-2 text-center font-extrabold whitespace-nowrap bg-emerald-50/50 text-[#1e493b]">
                          내 득점
                        </th>
                        <th className="py-2 px-3 text-left font-extrabold whitespace-nowrap w-36">
                          성취율 (나 vs 평균)
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(activeReport.diffRows || []).map((row: any) => {
                        const isEmpty = row.qCount === 0;
                        const barColor =
                          row.key === "KILLER"
                            ? "#7c3aed"
                            : row.key === "MID"
                            ? "#1d4ed8"
                            : "#0f766e";
                        return (
                          <tr key={row.key} className={isEmpty ? "opacity-45" : ""}>
                            <td className="py-2.5 px-3 font-extrabold text-slate-800 whitespace-nowrap">
                              <span>{row.label}</span>
                              <span className="text-[10.5px] font-semibold text-slate-400 ml-1">
                                {row.axisRange}
                              </span>
                            </td>
                            <td className="py-2.5 px-2 text-center font-bold text-slate-600 tabular-nums whitespace-nowrap">
                              {row.qCount}문항
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-slate-500 tabular-nums whitespace-nowrap">
                              {isEmpty ? "-" : `${fmtAdminScore(row.maxScore)}점`}
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-slate-500 tabular-nums whitespace-nowrap">
                              {isEmpty ? "-" : `${fmtAdminScore(row.cohortAvg)}점`}
                            </td>
                            <td className="py-2.5 px-2 text-center font-black text-[#1e493b] bg-emerald-50/30 tabular-nums whitespace-nowrap">
                              {isEmpty ? "-" : `${fmtAdminScore(row.initEarned)}점`}
                            </td>
                            <td className="py-2.5 px-3">
                              {isEmpty ? (
                                <span className="text-slate-400">-</span>
                              ) : (
                                <div className="space-y-1">
                                  <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums whitespace-nowrap">
                                    <span className="font-black text-slate-800">
                                      {row.initPct}%
                                    </span>
                                    <span className="text-[10px] font-semibold text-slate-400 whitespace-nowrap">
                                      평균 {row.cohortPct}%
                                    </span>
                                  </div>
                                  <div className="w-full h-2 bg-slate-100 rounded-full relative overflow-hidden">
                                    <div
                                      className="h-full rounded-full transition-all"
                                      style={{
                                        width: `${Math.min(100, row.initPct || 0)}%`,
                                        backgroundColor: barColor,
                                      }}
                                    />
                                    {row.cohortPct > 0 && (
                                      <div
                                        className="absolute top-0 bottom-0 w-0.5 bg-amber-500"
                                        style={{ left: `${Math.min(99, row.cohortPct)}%` }}
                                        title={`응시자 평균 성취율 ${row.cohortPct}%`}
                                      />
                                    )}
                                  </div>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {/* 실수 / 고난도 정복 / 집중 보완 유형 요약 */}
                <div className="space-y-2 text-xs">
                  <div className="rounded-lg bg-amber-50/80 border border-amber-200 px-3 py-2 flex items-center justify-between gap-2">
                    <span className="font-extrabold text-amber-800 shrink-0">
                      ⚠️ 아쉬운 기본문항 감점
                    </span>
                    {(activeReport.mistakeQuestions || []).length > 0 ? (
                      <div className="flex flex-wrap justify-end gap-1">
                        {activeReport.mistakeQuestions.map((q: any) => (
                          <span
                            key={q.qNum}
                            className="text-[11px] font-bold bg-white text-amber-900 border border-amber-300 px-2 py-0.5 rounded tabular-nums"
                          >
                            {q.qNum}번 {q.status === "TRI" ? "△" : "×"} ({q.questionAccPct}%)
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="font-bold text-emerald-700">기본 문항 실수 없음 ✨</span>
                    )}
                  </div>

                  <div className="rounded-lg bg-purple-50/80 border border-purple-200 px-3 py-2 flex items-center justify-between gap-2">
                    <span className="font-extrabold text-purple-800 shrink-0">
                      🌟 고난도 심화 완답
                    </span>
                    {(activeReport.killerSolvedQuestions || []).length > 0 ? (
                      <div className="flex flex-wrap justify-end gap-1">
                        {activeReport.killerSolvedQuestions.map((q: any) => (
                          <span
                            key={q.qNum}
                            className="text-[11px] font-bold bg-white text-purple-900 border border-purple-300 px-2 py-0.5 rounded tabular-nums"
                          >
                            {q.qNum}번 ○ ({q.questionAccPct}%)
                          </span>
                        ))}
                      </div>
                    ) : (
                      <span className="text-[11px] font-semibold text-slate-500">
                        {activeReport.hasKillerQuestions
                          ? "심화 문항 추가 도전 권장"
                          : "해당 회차 고난도 문항 없음"}
                      </span>
                    )}
                  </div>

                  {(activeReport.weakTopics || []).length > 0 && (
                    <div className="rounded-lg bg-white border border-slate-200 px-3 py-2 flex items-start justify-between gap-2">
                      <span className="font-extrabold text-slate-700 shrink-0 pt-0.5">
                        📌 보완 핵심 유형
                      </span>
                      <div className="flex flex-wrap justify-end gap-1">
                        {activeReport.weakTopics.map((topic: string, tIdx: number) => (
                          <span
                            key={`${topic}-${tIdx}`}
                            className="text-[11px] font-bold bg-slate-100 text-slate-700 px-2 py-0.5 rounded"
                          >
                            {topic}
                          </span>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* 우측: 5대 수학 교과역량 성취 점수표 */}
              <div className="rounded-xl border border-slate-200 bg-slate-50/40 p-4 flex flex-col gap-3.5">
                <div className="flex items-center justify-between flex-wrap gap-2">
                  <h4 className="text-[13px] font-extrabold text-slate-800 flex items-center gap-1.5">
                    <span className="w-1.5 h-3.5 rounded-full bg-indigo-600" />
                    5대 수학 교과역량 성취 점수표
                  </h4>
                  <div className="flex items-center gap-1.5 text-[11px] font-bold">
                    {activeReport.bestComp && (
                      <span className="px-2 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200">
                        강점: {activeReport.bestComp}
                      </span>
                    )}
                    {activeReport.worstComp && (
                      <span className="px-2 py-0.5 rounded bg-rose-50 text-rose-600 border border-rose-200">
                        보완: {activeReport.worstComp}
                      </span>
                    )}
                  </div>
                </div>

                <div className="bg-white rounded-lg border border-slate-200 overflow-hidden">
                  <table className="w-full text-xs border-collapse">
                    <thead>
                      <tr className="bg-slate-50 border-b border-slate-200 text-slate-600 whitespace-nowrap">
                        <th className="py-2 px-3 text-left font-extrabold whitespace-nowrap">교과 역량</th>
                        <th className="py-2 px-2 text-center font-extrabold whitespace-nowrap">문항수</th>
                        <th className="py-2 px-2 text-center font-extrabold whitespace-nowrap">만점</th>
                        <th className="py-2 px-2 text-center font-extrabold whitespace-nowrap">평균</th>
                        <th className="py-2 px-2 text-center font-extrabold whitespace-nowrap bg-emerald-50/50 text-[#1e493b]">
                          내 득점
                        </th>
                        <th className="py-2 px-3 text-left font-extrabold whitespace-nowrap w-36">
                          성취율 (나 vs 평균)
                        </th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {(activeReport.compRows || []).map((row: any) => {
                        const meta = ADMIN_COMPETENCY_META[row.name] || {
                          textCls: "text-slate-800",
                          barColor: "#334155",
                        };
                        const isEmpty = row.qCount === 0;
                        return (
                          <tr key={row.name} className={isEmpty ? "opacity-45" : ""}>
                            <td className="py-2.5 px-3 font-extrabold whitespace-nowrap">
                              <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
                                <span
                                  className="w-2 h-2 rounded-full shrink-0"
                                  style={{ backgroundColor: meta.barColor }}
                                />
                                <span className={meta.textCls}>{row.name}</span>
                              </span>
                            </td>
                            <td className="py-2.5 px-2 text-center font-bold text-slate-600 tabular-nums whitespace-nowrap">
                              {row.qCount}문항
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-slate-500 tabular-nums whitespace-nowrap">
                              {isEmpty ? "-" : `${fmtAdminScore(row.maxScore)}점`}
                            </td>
                            <td className="py-2.5 px-2 text-center font-semibold text-slate-500 tabular-nums whitespace-nowrap">
                              {isEmpty ? "-" : `${fmtAdminScore(row.cohortAvg)}점`}
                            </td>
                            <td className="py-2.5 px-2 text-center font-black text-[#1e493b] bg-emerald-50/30 tabular-nums whitespace-nowrap">
                              {isEmpty ? "-" : `${fmtAdminScore(row.initEarned)}점`}
                            </td>
                            <td className="py-2.5 px-3">
                              {isEmpty || row.initPct === null ? (
                                <span className="text-slate-400">-</span>
                              ) : (
                                <div className="space-y-1">
                                  <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums whitespace-nowrap">
                                    <span
                                      className={`font-black ${
                                        row.initPct >= 80
                                          ? "text-emerald-600"
                                          : row.initPct < 50
                                          ? "text-rose-500"
                                          : "text-slate-800"
                                      }`}
                                    >
                                      {row.initPct}%
                                    </span>
                                    {row.cohortPct !== null && (
                                      <span className="text-[10px] font-semibold text-slate-400 whitespace-nowrap">
                                        평균 {row.cohortPct}%
                                      </span>
                                    )}
                                  </div>
                                  <div className="w-full h-2 bg-slate-100 rounded-full relative overflow-hidden">
                                    <div
                                      className="h-full rounded-full transition-all"
                                      style={{
                                        width: `${Math.min(100, row.initPct || 0)}%`,
                                        backgroundColor: meta.barColor,
                                      }}
                                    />
                                    {row.cohortPct != null && row.cohortPct > 0 && (
                                      <div
                                        className="absolute top-0 bottom-0 w-0.5 bg-amber-500"
                                        style={{ left: `${Math.min(99, row.cohortPct)}%` }}
                                        title={`응시자 평균 성취율 ${row.cohortPct}%`}
                                      />
                                    )}
                                  </div>
                                </div>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <p className="text-[11px] text-slate-400 font-semibold leading-relaxed mt-auto">
                  * 각 대문항에 매핑된 주 역량·보조 역량을 1:1 동일 가중치로 합산한 점수이며, 세로 주황색 마커(|)는 동일 시험지 응시자 평균 성취율 위치입니다.
                </p>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="space-y-6 animate-[fadeIn_0.2s_ease-out]">
      {/* 🌟 테스트 성적 하위 4개 분류 탭 */}
      <div className="flex flex-wrap items-center gap-2 bg-slate-100/90 p-1.5 rounded-xl border border-slate-200 w-fit">
        {SUB_TABS.map((st) => {
          const isActive = activeExamSubTab === st.id;
          return (
            <button
              key={st.id}
              type="button"
              onClick={() => setActiveExamSubTab(st.id)}
              className={`px-4 py-2 rounded-lg text-xs font-bold transition-all flex items-center gap-1.5 ${
                isActive
                  ? "bg-white text-brand shadow-sm border border-slate-200/80"
                  : "text-slate-500 hover:text-slate-800 hover:bg-white/50 border border-transparent"
              }`}
            >
              <span>{st.label}</span>
              <span
                className={`px-1.5 py-0.5 rounded-full text-[10.5px] leading-none ${
                  isActive ? "bg-blue-50 text-blue-700" : "bg-slate-200/70 text-slate-500"
                }`}
              >
                {st.count}
              </span>
            </button>
          );
        })}
      </div>

      {isExamLoading ? (
        <div className="text-center py-16 text-slate-400 font-bold text-xs bg-slate-50 border border-slate-200 rounded-xl">
          테스트 성적 데이터를 불러오는 중입니다...
        </div>
      ) : (
        <>
          {activeExamSubTab === "weekly" &&
            renderWeeklyFormatSection("weekly", examResultsBySubTab.weekly, categoryAnalysisBySubTab.weekly)}
          {activeExamSubTab === "weekly_incorrect" &&
            renderWeeklyFormatSection(
              "weekly_incorrect",
              examResultsBySubTab.weekly_incorrect,
              categoryAnalysisBySubTab.weekly_incorrect
            )}
          {activeExamSubTab === "midterm" && renderPeriodicEvalSection("midterm", examResultsBySubTab.midterm)}
          {activeExamSubTab === "quarterly" && renderPeriodicEvalSection("quarterly", examResultsBySubTab.quarterly)}
        </>
      )}

      <div>
        <div className="flex justify-between items-center mb-3 border-b border-slate-100 pb-2 mt-2">
          <h3 className="font-bold text-slate-700 text-[13px] flex items-center gap-1.5">
            <span className="w-1 h-3 bg-indigo-500 rounded-full"></span>학교 내신 성적
          </h3>
          <button
            onClick={() => setIsSchoolExamModalOpen(true)}
            className="px-2.5 py-1 bg-indigo-50 text-indigo-600 font-bold rounded text-xs hover:bg-indigo-100 transition-colors shadow-sm"
          >
            + 성적 추가
          </button>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          {schoolExams.length === 0 ? (
            <div className="col-span-full text-xs text-center py-4 text-slate-400 bg-slate-50 rounded-xl">
              학교 성적이 없습니다.
            </div>
          ) : (
            schoolExams.map((se: any, idx: number) => (
              <div key={se.id || idx} className="bg-white p-3 rounded-xl border border-slate-200 shadow-sm relative group">
                <button
                  onClick={() => deleteSchoolExam(se.id)}
                  className="absolute top-1.5 right-1.5 text-slate-300 hover:text-rose-500 opacity-0 group-hover:opacity-100 bg-white rounded-full w-5 h-5 flex items-center justify-center border border-slate-100 text-xs"
                >
                  ✕
                </button>
                <div className="text-xs font-bold text-slate-400 mb-0.5">
                  {se.year}년 {se.semester}학기 {se.exam_type}
                </div>
                <div className="flex justify-between items-end">
                  <div className="font-bold text-xs text-slate-700">{se.subject}</div>
                  <div className="text-[13px] font-bold text-indigo-600">{se.score}점</div>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}

function HwTab({ hwList }: any) {
  return (
    <div className="space-y-4 animate-[fadeIn_0.2s_ease-out]">
      <h3 className="font-bold text-slate-700 text-[13px] mb-3">과제 제출 및 채점 기록</h3>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
        {hwList.length === 0 ? <div className="col-span-full text-center py-10 text-slate-400 font-bold text-xs bg-slate-50 border border-slate-200 rounded-xl">배부된 과제가 없습니다.</div> :
          hwList.filter((hw: any) => unwrap(hw.homework_assignment)?.homework_title !== '[시스템] 수업 진도 완료 기록').map((hw: any, idx: number) => {
            const assign = unwrap(hw.homework_assignment); if (!assign) return null;
            const qCount = assign.target_questions ? (typeof assign.target_questions === 'string' ? JSON.parse(assign.target_questions).length : assign.target_questions.length) : 0;
            const compCount = hw.completed_tq_ids ? (typeof hw.completed_tq_ids === 'string' ? JSON.parse(hw.completed_tq_ids).length : hw.completed_tq_ids.length) : 0;
            let statusCol = 'bg-slate-100 text-slate-600';
            if(hw.status.includes('제출')) statusCol = 'bg-blue-50 text-blue-600 border border-blue-200'; else if(hw.status.includes('완료')) statusCol = 'bg-emerald-50 text-emerald-600 border border-emerald-200'; else if(hw.status.includes('미')) statusCol = 'bg-rose-50 text-rose-500 border border-rose-100';
            return (
              <div key={idx} className="bg-white p-4 rounded-xl border border-slate-200 flex flex-col justify-between shadow-sm hover:border-blue-300 transition-colors">
                <div className="flex justify-between items-start mb-2"><span className="text-xs bg-slate-100 text-slate-500 px-1.5 py-0.5 rounded font-bold border border-slate-200">{unwrap(assign.textbook as any)?.title || '기타'}</span><span className={`text-xs font-bold px-1.5 py-0.5 rounded ${statusCol}`}>{hw.status}</span></div>
                <h4 className="font-bold text-slate-800 text-[13px] mb-2 truncate" title={assign.homework_title}>{assign.homework_title}</h4>
                <div className="flex flex-col gap-1 mt-1 mb-3 bg-slate-50 p-2.5 rounded-lg border border-slate-100">
                   <div className="flex justify-between items-center text-xs"><span className="font-bold text-slate-400">배부일: <span className="text-slate-600">{assign.created_at ? new Date(assign.created_at).toLocaleDateString().replace(/\.$/, '') : '-'}</span></span><span className="font-bold text-slate-400">마감일: <span className="text-rose-500">{assign.due_date ? new Date(assign.due_date).toLocaleDateString().replace(/\.$/, '') : '-'}</span></span></div>
                   <div className="flex justify-between items-center text-xs"><span className="font-bold text-slate-400">제출/확인: <span className="text-blue-600">{hw.status === '미제출' ? '-' : (hw.checked_at ? new Date(hw.checked_at).toLocaleDateString().replace(/\.$/, '') : '-')}</span></span></div>
                </div>
                <div className="flex justify-between items-end mt-auto pt-2 border-t border-slate-50"><div className="text-xs font-bold text-slate-600">진행률 <span className="text-brand ml-0.5">{compCount} / {qCount}</span></div></div>
              </div>
            );
          })
        }
      </div>
    </div>
  );
}

function LessonLogTab({ lessonLogList, isLoading, studentName }: { lessonLogList: any[]; isLoading: boolean; studentName: string }) {
  return (
    <div className="space-y-4 animate-[fadeIn_0.2s_ease-out]">
      <div className="flex items-center justify-between border-b border-slate-100 pb-3">
        <h3 className="font-bold text-slate-700 text-[13px]">수업일지 및 개별 코멘트 기록</h3>
        <span className="text-xs font-bold text-slate-400">총 {lessonLogList.length}건</span>
      </div>

      {isLoading ? (
        <div className="text-center py-12 text-slate-400 font-bold text-xs bg-slate-50 border border-slate-200 rounded-xl">
          수업일지를 불러오는 중입니다...
        </div>
      ) : lessonLogList.length === 0 ? (
        <div className="text-center py-12 text-slate-400 font-bold text-xs bg-slate-50 border border-slate-200 rounded-xl">
          작성된 수업일지가 없습니다.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {lessonLogList.map((log: any, idx: number) => (
            <div
              key={log.lesson_log_id || idx}
              className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm flex flex-col gap-3 hover:border-blue-300 transition-colors"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-2">
                <div className="flex items-center gap-2">
                  <span className="text-xs font-bold bg-blue-50 text-blue-700 border border-blue-200 px-2 py-0.5 rounded">
                    {log.className || "수업"}
                  </span>
                  <span className="text-[13px] font-bold text-slate-800">
                    {log.actual_date || "-"}
                  </span>
                </div>
              </div>

              {log.my_individual_comment && (
                <div className="bg-indigo-50/70 border border-indigo-100 rounded-lg px-3 py-2.5 flex flex-col gap-1">
                  <span className="text-[11.5px] font-bold text-indigo-700">
                    💌 {studentName} 학생 개별 코멘트
                  </span>
                  <p className="text-xs text-slate-700 font-medium leading-relaxed whitespace-pre-wrap">
                    {log.my_individual_comment}
                  </p>
                </div>
              )}

              {(log.parsed_progress || log.parsed_homework) && (
                <div className="flex flex-col gap-2 text-xs leading-relaxed">
                  {log.parsed_progress && (
                    <div className="flex items-start gap-2">
                      <span className="shrink-0 mt-0.5 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold text-[11px]">
                        진도
                      </span>
                      <span className="text-slate-700 font-medium whitespace-pre-wrap">
                        {log.parsed_progress}
                      </span>
                    </div>
                  )}
                  {log.parsed_homework && (
                    <div className="flex items-start gap-2">
                      <span className="shrink-0 mt-0.5 px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 font-bold text-[11px]">
                        과제
                      </span>
                      <span className="text-slate-600 font-medium whitespace-pre-wrap">
                        {log.parsed_homework}
                      </span>
                    </div>
                  )}
                </div>
              )}

              {log.instructor_note && String(log.instructor_note).trim() !== "" && (
                <div className="mt-auto pt-2 border-t border-slate-100 text-[11.5px] text-slate-500">
                  <span className="font-bold text-slate-600 mr-1.5">강사 메모:</span>
                  <span className="whitespace-pre-wrap">{log.instructor_note}</span>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// 🌟 새로 추가된 보강 이력 탭 컴포넌트
function MakeupTab({ makeupList }: any) {
  return (
    <div className="space-y-4 animate-[fadeIn_0.2s_ease-out]">
      <h3 className="font-bold text-slate-700 text-[13px] mb-3">개별 보강 이력</h3>
      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
        {makeupList.length === 0 ? (
          <div className="col-span-full text-center py-10 text-slate-400 font-bold text-xs bg-slate-50 border border-slate-200 rounded-xl">
            보강 이력이 없습니다.
          </div>
        ) : (
          makeupList.map((m: any, idx: number) => {
            const d = new Date(m.schedule_date);
            const dateStr = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
            const timeStr = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
            
            let statusCol = 'bg-slate-100 text-slate-600 border border-slate-200';
            if (m.status === '예정') statusCol = 'bg-blue-50 text-blue-600 border border-blue-200';
            else if (m.status === '진행중') statusCol = 'bg-amber-50 text-amber-600 border border-amber-200';
            else if (m.status === '완료') statusCol = 'bg-emerald-50 text-emerald-600 border border-emerald-200';
            else if (m.status === '취소') statusCol = 'bg-rose-50 text-rose-500 border border-rose-200';

            return (
              <div key={idx} className="bg-white p-3.5 rounded-xl border border-slate-200 flex flex-col justify-between shadow-sm hover:border-blue-300 transition-colors">
                <div className="flex justify-between items-start mb-2">
                  <span className={`text-xs font-bold px-1.5 py-0.5 rounded ${statusCol}`}>{m.status || '예정'}</span>
                  <span className="text-xs font-bold text-slate-400">{dateStr} {timeStr}</span>
                </div>
                <div className="text-xs font-bold text-slate-700 mb-2 truncate" title={m.target_category_id || '보강 내용 없음'}>
                  {m.target_category_id || '보강 내용 없음'}
                </div>
                <div className="text-xs font-bold text-slate-500 mt-auto flex justify-between bg-slate-50 p-1.5 rounded-md border border-slate-100">
                  <span>담당: <span className="text-slate-700">{unwrap(m.instructor as any)?.name || '미지정'}</span></span>
                  <span>장소: <span className="text-slate-700">{m.classroom || '-'}</span></span>
                </div>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

function BillingTab({ billingList, setIsBillingModalOpen, setPayFormInit, setIsPaymentModalOpen }: any) {
  let total = 0, paid = 0, unpaid = 0;
  billingList.forEach((b: any) => { const amt = parseInt(b.amount) || 0; total += amt; if (b.status === "완납") paid += amt; else unpaid += amt; });
  return (
    <div className="space-y-4 animate-[fadeIn_0.3s_ease-out]">
      <div className="flex justify-between items-center mb-4 border-b border-slate-100 pb-4">
        <h3 className="font-bold text-slate-700 text-[13px]">월별 수납 및 청구 내역</h3>
        <button onClick={() => setIsBillingModalOpen(true)} className="px-3 py-1.5 bg-emerald-600 text-white font-bold rounded-lg text-xs shadow-sm hover:bg-emerald-700 transition-colors flex items-center gap-1">+ 수동 청구</button>
      </div>
      <div className="grid grid-cols-3 gap-3 mb-4">
        <div className="bg-white border border-slate-200 rounded-xl p-3 shadow-sm flex flex-col items-center justify-center"><span className="text-xs font-bold text-slate-500 mb-0.5">총 청구 금액</span><span className="text-sm font-bold text-slate-800">{total.toLocaleString()}원</span></div>
        <div className="bg-rose-50 border border-rose-200 rounded-xl p-3 shadow-sm flex flex-col items-center justify-center"><span className="text-xs font-bold text-rose-500 mb-0.5">미납 금액</span><span className="text-sm font-bold text-rose-600">{unpaid.toLocaleString()}원</span></div>
        <div className="bg-emerald-50 border border-emerald-200 rounded-xl p-3 shadow-sm flex flex-col items-center justify-center"><span className="text-xs font-bold text-emerald-600 mb-0.5">납부 완료 금액</span><span className="text-sm font-bold text-emerald-700">{paid.toLocaleString()}원</span></div>
      </div>
      <div className="space-y-2">
        {billingList.length === 0 ? <div className="text-center py-10 text-slate-400 font-bold border border-slate-200 rounded-xl bg-slate-50 text-xs">청구 내역이 없습니다.</div> :
          billingList.map((bill: any, idx: number) => (
            <div key={bill.billing_id || bill.id || idx} className={`bg-white p-3 rounded-xl border ${bill.status === '완납' ? 'border-slate-200' : 'border-rose-300'} shadow-sm flex items-center justify-between hover:bg-slate-50 transition-colors`}>
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-lg bg-slate-100 flex flex-col items-center justify-center border border-slate-200 shrink-0 shadow-inner"><span className="text-[8px] text-slate-500 font-bold">{bill.billing_month.split('-')[0]}</span><span className="text-[12px] font-bold text-slate-700 leading-none">{bill.billing_month.split('-')[1]}월</span></div>
                <div>
                  <div className="flex items-center gap-2 mb-0.5">
                    {bill.status === "완납" ? <span className="bg-emerald-100 text-emerald-700 px-1.5 py-0.5 rounded text-xs font-bold border border-emerald-200">✅ 완납</span> : <span className="bg-rose-100 text-rose-600 px-1.5 py-0.5 rounded text-xs font-bold border border-rose-200">🔴 미납</span>}
                    <span className="text-[12px] font-bold text-brand">{unwrap(bill.class as any)?.name || '미배정'}</span>
                  </div>
                  <div className="text-xs font-bold text-slate-400">납부 기한: {bill.due_date}까지</div>
                </div>
              </div>
              <div className="flex flex-col items-end gap-1">
                <span className="text-[14px] font-bold text-slate-800">{parseInt(bill.amount).toLocaleString()}원</span>
                {bill.status === "완납" ? <span className="text-xs font-bold text-emerald-600 bg-emerald-50 px-2 py-0.5 rounded border border-emerald-100">결제완료</span> : <button onClick={() => { setPayFormInit({ billingId: bill.billing_id, amount: parseInt(bill.amount), method: "계좌이체" }); setIsPaymentModalOpen(true); }} className="px-3 py-1 bg-brand text-white text-xs font-bold rounded hover:bg-blue-900 transition-colors shadow-sm">수납 처리</button>}
              </div>
            </div>
          ))
        }
      </div>
    </div>
  );
}


function MessageHistoryTab({
  msgHistory,
  isLoading,
  onRefresh,
}: {
  msgHistory: { dbLogs: any[]; solapiLogs: any[]; trackedPhones: string[] };
  isLoading: boolean;
  onRefresh: () => void;
}) {
  const [sourceFilter, setSourceFilter] = useState<"all" | "solapi" | "db">("all");
  const [keyword, setKeyword] = useState("");

  const combinedLogs = useMemo(() => {
    const db = msgHistory.dbLogs || [];
    const sol = msgHistory.solapiLogs || [];
    if (sourceFilter === "solapi") return sol;
    if (sourceFilter === "db") return db;
    return [...sol, ...db].sort((a, b) =>
      String(b.sentAt || "").localeCompare(String(a.sentAt || ""))
    );
  }, [msgHistory, sourceFilter]);

  const filteredLogs = useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    if (!kw) return combinedLogs;
    return combinedLogs.filter(
      (item: any) =>
        String(item.body || "").toLowerCase().includes(kw) ||
        String(item.title || "").toLowerCase().includes(kw) ||
        String(item.recipientPhone || "").toLowerCase().includes(kw) ||
        String(item.recipientName || "").toLowerCase().includes(kw)
    );
  }, [combinedLogs, keyword]);

  const formatSentAt = (iso: string) => {
    if (!iso) return "-";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const days = ["일", "월", "화", "수", "목", "금", "토"];
    return `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, "0")}.${String(
      d.getDate()
    ).padStart(2, "0")}(${days[d.getDay()]}) ${String(d.getHours()).padStart(
      2,
      "0"
    )}:${String(d.getMinutes()).padStart(2, "0")}`;
  };

  return (
    <div className="space-y-4 animate-[fadeIn_0.2s_ease-out]">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-100 pb-3">
        <div>
          <h3 className="font-bold text-slate-700 text-[13px] flex items-center gap-2">
            <span>💬 학부모 카톡 알림톡 및 문자 발송 내역</span>
            {msgHistory.trackedPhones?.length > 0 && (
              <span className="text-[11px] font-bold bg-slate-100 text-slate-600 px-2 py-0.5 rounded-full border border-slate-200">
                조회 번호: {msgHistory.trackedPhones.join(", ")}
              </span>
            )}
          </h3>
          <p className="text-[11.5px] text-slate-400 font-medium mt-0.5">
            솔라피(Solapi) 발송 서버의 실제 원문과 학원 DB(notification_log) 기록을 함께 조회합니다.
          </p>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          <div className="flex bg-slate-100 p-1 rounded-lg border border-slate-200 text-xs font-bold">
            <button
              type="button"
              onClick={() => setSourceFilter("all")}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                sourceFilter === "all"
                  ? "bg-white text-brand shadow-xs"
                  : "text-slate-500 hover:text-slate-700"
              }`}
            >
              전체 ({(msgHistory.solapiLogs?.length || 0) + (msgHistory.dbLogs?.length || 0)})
            </button>
            <button
              type="button"
              onClick={() => setSourceFilter("solapi")}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                sourceFilter === "solapi"
                  ? "bg-white text-brand shadow-xs"
                  : "text-slate-500 hover:text-slate-700"
              }`}
            >
              솔라피 원문 ({msgHistory.solapiLogs?.length || 0})
            </button>
            <button
              type="button"
              onClick={() => setSourceFilter("db")}
              className={`px-2.5 py-1 rounded-md transition-colors ${
                sourceFilter === "db"
                  ? "bg-white text-brand shadow-xs"
                  : "text-slate-500 hover:text-slate-700"
              }`}
            >
              학원 DB 로그 ({msgHistory.dbLogs?.length || 0})
            </button>
          </div>

          <input
            type="text"
            value={keyword}
            onChange={(e) => setKeyword(e.target.value)}
            placeholder="메시지 내용·번호 검색"
            className="px-3 py-1.5 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 focus:outline-none focus:border-brand w-44 bg-white"
          />

          <button
            type="button"
            onClick={onRefresh}
            disabled={isLoading}
            className="px-3 py-1.5 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold border border-slate-200 transition-colors disabled:opacity-50"
          >
            {isLoading ? "조회 중..." : "🔄 새로고침"}
          </button>
        </div>
      </div>

      {isLoading ? (
        <div className="text-center py-14 text-slate-400 font-bold text-xs bg-slate-50 border border-slate-200 rounded-xl">
          솔라피 서버 및 학원 DB에서 발송 내역을 불러오는 중입니다...
        </div>
      ) : filteredLogs.length === 0 ? (
        <div className="text-center py-14 text-slate-400 font-bold text-xs bg-slate-50 border border-slate-200 rounded-xl">
          해당 학생 학부모님께 발송된 카톡/문자 내역이 없습니다.
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-3.5">
          {filteredLogs.map((item: any, idx: number) => {
            const isKakao = String(item.channelLabel || "").includes("알림톡");
            const isSuccess = String(item.status || "").includes("성공") || String(item.status || "").includes("완료");
            const isPending = String(item.status || "").includes("대기");

            const statusCls = isSuccess
              ? "bg-emerald-50 text-emerald-700 border-emerald-200"
              : isPending
              ? "bg-amber-50 text-amber-700 border-amber-200"
              : "bg-rose-50 text-rose-600 border-rose-200";

            const channelCls = isKakao
              ? "bg-[#FEF9C3] text-[#854D0E] border-[#FDE047]"
              : "bg-blue-50 text-blue-700 border-blue-200";

            return (
              <div
                key={item.id || idx}
                className="bg-white p-4 rounded-xl border border-slate-200 shadow-sm flex flex-col gap-2.5 hover:border-blue-300 transition-colors"
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span
                      className={`text-[11px] font-bold px-2 py-0.5 rounded border ${channelCls}`}
                    >
                      {isKakao ? "💬 " : "📱 "}
                      {item.channelLabel}
                    </span>
                    <span className="text-[10.5px] font-bold px-1.5 py-0.5 rounded bg-slate-100 text-slate-500 border border-slate-200">
                      {item.source === "solapi" ? "솔라피 서버" : "학원 DB"}
                    </span>
                    <span
                      className={`text-[11px] font-bold px-2 py-0.5 rounded border ${statusCls}`}
                    >
                      {item.status}
                    </span>
                  </div>
                  <span className="text-[11.5px] font-bold text-slate-400 tabular-nums shrink-0">
                    {formatSentAt(item.sentAt)}
                  </span>
                </div>

                <div className="flex items-center justify-between text-xs text-slate-600 bg-slate-50 px-2.5 py-1.5 rounded-lg border border-slate-100">
                  <span className="font-bold text-slate-700 truncate">
                    수신: {item.recipientName || "학부모"}
                  </span>
                  <span className="font-bold text-slate-500 tabular-nums">
                    {item.recipientPhone || "-"}
                  </span>
                </div>

                <div className="bg-slate-50/60 p-3 rounded-lg border border-slate-100 text-xs text-slate-700 font-medium leading-relaxed whitespace-pre-wrap break-words max-h-48 overflow-y-auto custom-scroll">
                  {item.body || item.title || "-"}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

