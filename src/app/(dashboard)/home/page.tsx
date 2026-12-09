// src/app/(dashboard)/home/page.tsx
"use client";

import React, { useEffect, useState, useMemo, useRef } from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import AgendaSidebar from "@/components/dashboard/AgendaSidebar";
import {
  queueAttendanceNotice,
  queueAttendanceNoticeBulk,
  addToQueue,
  sendQueuedMessages,
  deleteQueueItem,
  deleteQueueItems,
} from "@/app/actions/alimtalk";
import { parseQueueMeta } from "@/lib/alimtalkQueueMeta";

import LessonLogModal from "@/components/dashboard/LessonLogModal";

const ENDED_ENROLLMENT_STATUSES = ["수강종료", "종료", "퇴원", "취소"];
const isEndedEnrollment = (e: any): boolean => {
  if (!e) return true;
  if (ENDED_ENROLLMENT_STATUSES.includes(String(e.status || "").trim())) return true;
  if (e.end_date) return true;
  return false;
};

const getKSTDateStr = (offsetDays = 0) => {
  const now = new Date();
  const utc = now.getTime() + (now.getTimezoneOffset() * 60000);
  const kst = new Date(utc + (9 * 3600000) + (offsetDays * 86400000));
  return kst.toISOString().split('T')[0];
};

const formatTimeAsKST = (isoStr: string) => {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return "";
  const utc = d.getTime() + (d.getTimezoneOffset() * 60000);
  const kst = new Date(utc + (9 * 3600000));
  return `${String(kst.getHours()).padStart(2, '0')}:${String(kst.getMinutes()).padStart(2, '0')}`;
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
    console.warn("데이터 파싱 경고:", err);
  }
  return [];
};

export default function TeacherDashboardPage() {
  const router = useRouter();

  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);

  const [currentUser, setCurrentUser] = useState({ instId: "", name: "", isSuperLevel: false });
  const [tenantId, setTenantId] = useState("hq");
  const [myClasses, setMyClasses] = useState<any[]>([]);
  const [selectedClassId, setSelectedClassId] = useState<string>("all");
  // 🌟 [교재 관리 연동] /home?classId=...&openNotice=1 로 들어오면 그 반의 '알림/과제 전송' 창을 자동으로 연다
  const pendingNoticeClassRef = useRef<string | null>(null);
  const [studentsClassId, setStudentsClassId] = useState<string | null>(null);

  const [students, setStudents] = useState<any[]>([]);
  const [classStats, setClassStats] = useState({ avgScore: 0, hwRate: 0, bookName: "-", bookProgress: 0, bookId: null as string | null });
  
  const [upcomingSchedule, setUpcomingSchedule] = useState<{ type: string; title: string; time: string } | null>(null);
  const [upcomingMakeup, setUpcomingMakeup] = useState<{ title: string; time: string } | null>(null);

  const [csRequests, setCsRequests] = useState<any[]>([]);
  const [memos, setMemos] = useState<any[]>([]);

  const [attStudents, setAttStudents] = useState<any[]>([]);
  const [activeAttMenu, setActiveAttMenu] = useState<string | null>(null);

  const [manualModalData, setManualModalData] = useState<any | null>(null);
  const [manualForm, setManualForm] = useState({ status: "NONE", checkIn: "", checkOut: "" });

  const [isMemoModalOpen, setIsMemoModalOpen] = useState(false);
  const [memoData, setMemoData] = useState({ type: "일반공지", content: "" });

  const [isLessonLogModalOpen, setIsLessonLogModalOpen] = useState(false);
  
  const [isMessageModalOpen, setIsMessageModalOpen] = useState(false);
  const [pastLogs, setPastLogs] = useState<any[]>([]);
  const [msgForm, setMsgForm] = useState({ type: 'homework', title: '', dueDate: '', details: '' });
  const [msgStudents, setMsgStudents] = useState<any[]>([]); 
  
  const [myQueue, setMyQueue] = useState<any[]>([]);
  const [uncheckedMyQueueIds, setUncheckedMyQueueIds] = useState<string[]>([]);
  const [isSendingMyQueue, setIsSendingMyQueue] = useState(false);
  const [msgModalAction, setMsgModalAction] = useState<'queue' | 'send' | null>(null);
  const msgSubmitLockRef = useRef<boolean>(false);

  const [allowedMenus, setAllowedMenus] = useState<string[]>([]);
  const isBulkProcessing = useRef<boolean>(false);
  const fetchTimeoutRef = useRef<any>(null);
  const selectedClassIdRef = useRef<string>(selectedClassId);
  selectedClassIdRef.current = selectedClassId;

  const requestFetch = (classId: string) => {
    if (isBulkProcessing.current) return;
    if (fetchTimeoutRef.current) clearTimeout(fetchTimeoutRef.current);
    fetchTimeoutRef.current = setTimeout(() => {
      fetchAttendance(classId);
    }, 800);
  };

  useEffect(() => {
    const initHome = async () => {
      let instId = localStorage.getItem("logica_instructor_id") || "";
      let name = localStorage.getItem("logica_instructor_name") || "선생님";
      let role = localStorage.getItem("logica_instructor_role") || "";
      let position = localStorage.getItem("logica_instructor_position") || "";
      let tId = localStorage.getItem("logica_tenant_id") || "hq";

      const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

      const { data: { session } } = await supabase.auth.getSession();
      const uid = session?.user?.id || "";
      if (!session?.access_token || !isUuid(uid)) {
        // 세션이 없거나 만료된 상태(anon 폴백)에서는 localStorage 캐시만으로 대시보드 조회를 진행하지 않음
        return;
      }

      if (!isUuid(instId) || instId !== uid) {
        instId = uid;
        localStorage.setItem("logica_instructor_id", uid);
        const { data: instRow } = await supabase.from("instructor").select("*").eq("instructor_id", uid).maybeSingle();
        if (instRow) {
          name = instRow.name || name;
          role = instRow.role || role;
          position = instRow.position || position;
          tId = instRow.tenant_id || tId;
          localStorage.setItem("logica_instructor_name", name);
          if (role) localStorage.setItem("logica_instructor_role", role);
          if (position) localStorage.setItem("logica_instructor_position", position);
          if (instRow.tenant_id) {
            localStorage.setItem("logica_tenant_id", instRow.tenant_id);
          }
        }
      }

      setTenantId(tId);

      const isSuperLevel = role === 'SUPER_ADMIN' || role === 'ADMIN' || 
                           String(position).includes('최고관리자') || 
                           String(position).includes('원장') || 
                           String(position).includes('실장');
                           
      const isGodMode = role === 'SUPER_ADMIN' || role === 'ADMIN' || 
                        String(position).includes('최고관리자') || 
                        String(position).includes('원장');

      setCurrentUser({ instId, name, isSuperLevel });

      loadPermissions(role, tId, isGodMode);
      if (isUuid(instId)) {
        loadDashboardData(instId);
      } else {
        fetchMemos();
      }
    };
    initHome();

    const closeMenu = (e: MouseEvent) => {
      const target = e.target as Element;
      if (target.closest('.kebab-container')) return;
      setActiveAttMenu(null);
    };

    document.addEventListener("mousedown", closeMenu);
    return () => { document.removeEventListener("mousedown", closeMenu); };
  }, []);

  // 🌟 선택된 반이 변경될 때마다 로컬 스토리지에 저장하여 학생 페이지 방문 후 뒤로가기 시 복구되도록 설정
  useEffect(() => {
    if (selectedClassId && selectedClassId !== "all") {
      localStorage.setItem("logica_last_selected_class", selectedClassId);
    }
  }, [selectedClassId]);

  useEffect(() => {
    if (myClasses.length > 0 && selectedClassId !== "all") {
      fetchClassDetails(selectedClassId);
      requestFetch(selectedClassId);

      const syncInterval = setInterval(() => {
        if (typeof document !== "undefined" && document.visibilityState !== "visible") return;
        if (!isBulkProcessing.current) fetchAttendance(selectedClassId);
      }, 20000);

      const handleVisible = () => {
        if (document.visibilityState === "visible" && !isBulkProcessing.current) {
          requestFetch(selectedClassId);
        }
      };
      document.addEventListener("visibilitychange", handleVisible);

      return () => {
        clearInterval(syncInterval);
        document.removeEventListener("visibilitychange", handleVisible);
      };
    }
  }, [selectedClassId, myClasses.length]);

  const fetchMyQueue = async () => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) return;

    const myInstId = currentUser.instId || localStorage.getItem("logica_instructor_id") || "";
    const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
    if (!validTenantId) return;

    let myStudentIdSet = new Set<string>();
    if (myClasses.length > 0) {
      const classIds = myClasses.map(c => c.class_id);
      const { data: enrolls } = await supabase.from('enrollment').select('student_id, status, end_date').in('class_id', classIds);
      myStudentIdSet = new Set(
        (enrolls || []).filter((e: any) => !isEndedEnrollment(e)).map((e: any) => String(e.student_id))
      );
    }

    const { data } = await supabase.from('alimtalk_queue')
      .select('*')
      .eq('tenant_id', validTenantId)
      .eq('status', '대기')
      .order('created_at', { ascending: false });
    
    const filtered = (data || []).filter((item: any) => {
      const meta = parseQueueMeta(item);
      // 데스크 출결 알림톡 및 데스크 행정 공지는 강사 개인 대기열에 섞이지 않도록 제외
      if (meta.category === 'ATTENDANCE' || meta.category === 'DESK') return false;
      if (meta.createdById) {
        return Boolean(myInstId) && meta.createdById === myInstId;
      }
      return myStudentIdSet.has(String(item.student_id));
    });

    setMyQueue(filtered);
    setUncheckedMyQueueIds(prev => {
      const validSet = new Set(filtered.map((m: any) => String(m.queue_id)));
      return prev.filter(id => validSet.has(id));
    });
  };

  const fetchMyQueueRef = useRef(fetchMyQueue);
  fetchMyQueueRef.current = fetchMyQueue;
  const requestFetchRef = useRef(requestFetch);
  requestFetchRef.current = requestFetch;

  useEffect(() => {
    if (!tenantId) return;
    fetchMyQueueRef.current();
  }, [tenantId, myClasses.length, currentUser.instId]);

  const hasMyClasses = myClasses.length > 0;

  useEffect(() => {
    if (!tenantId) return;

    const unsubQueue = subscribePostgresChanges(
      { table: 'alimtalk_queue' },
      () => {
        fetchMyQueueRef.current();
      }
    );

    if (!hasMyClasses) {
      return () => {
        unsubQueue();
      };
    }

    const unsubAttendance = subscribePostgresChanges(
      { table: 'attendance' },
      () => {
        const curId = selectedClassIdRef.current;
        if (curId && curId !== 'all') requestFetchRef.current(curId);
      }
    );

    // 🌟 clinic_session_state의 UPDATE(하트비트) 구독 제외 (INSERT/DELETE만 공유 채널로 구독)
    const unsubClinic = subscribePostgresChanges(
      { table: 'clinic_session_state', serverEvents: ['INSERT', 'DELETE'] },
      () => {
        const curId = selectedClassIdRef.current;
        if (curId && curId !== 'all') requestFetchRef.current(curId);
      }
    );

    return () => {
      unsubQueue();
      unsubAttendance();
      unsubClinic();
    };
  }, [tenantId, hasMyClasses]);

  const loadPermissions = async (role: string, tId: string, isGodMode: boolean) => {
    let fetchedMenus: string[] = [];
    
    if (isGodMode) {
      setAllowedMenus(["ALL"]);
      fetchedMenus = ["ALL"];
    } else if (tId && role) {
      try {
        const { data } = await supabase
          .from('tenant_role_permissions')
          .select('allowed_menus')
          .eq('tenant_id', tId)
          .eq('role_name', role)
          .maybeSingle();

        if (data && Array.isArray(data.allowed_menus)) {
          setAllowedMenus(data.allowed_menus);
          fetchedMenus = data.allowed_menus;
        } else {
          setAllowedMenus([]);
          fetchedMenus = [];
        }
      } catch (err) {
        console.error("권한 로딩 에러:", err);
      }
    }

    const canAccessHome = fetchedMenus.includes("ALL") || fetchedMenus.includes("/home");
    const canAccessAdmission = fetchedMenus.includes("ALL") || fetchedMenus.includes("/admission");

    if (canAccessHome) {
      setIsAuthorized(true);
    } else if (canAccessAdmission) {
      router.replace("/admission");
    } else {
      setIsAuthorized(false);
    }
  };

  const hasAccess = (menuId: string) => {
    if (allowedMenus.includes("ALL")) return true;
    return allowedMenus.includes(menuId);
  };

  const loadDashboardData = async (instId: string) => {
    if (!instId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(instId)) return;
    const { data: classes } = await supabase
      .from("class")
      .select("*, class_schedule(day_of_week, start_time, end_time)")
      .eq("instructor_id", instId);

    const activeClasses = (classes || []).filter((c: any) => c.status !== "종료" && c.status !== "폐강");

    const sortedClasses = activeClasses.sort((a: any, b: any) => {
      const order = ["Ultimate", "Master", "Apex", "Titan", "Horizon", "여름 및 겨울 특강", "메이크업 및 보강"];
      let idxA = order.indexOf(a.level_name); let idxB = order.indexOf(b.level_name);
      if (idxA === -1) idxA = 999; if (idxB === -1) idxB = 999;
      if (idxA !== idxB) return idxA - idxB;
      return (a.name || "").localeCompare(b.name || "");
    });

    setMyClasses(sortedClasses);
    
    // 🌟 [교재 관리 연동] 주소로 넘어온 반이 내 담당 반이면 그 반을 최우선 선택
    const urlParams = new URLSearchParams(window.location.search);
    const requestedClassId = urlParams.get("classId");
    const wantsNotice = urlParams.get("openNotice") === "1";
    const requestedExists = !!requestedClassId && sortedClasses.some((c: any) => c.class_id === requestedClassId);
    if (requestedClassId && !requestedExists) {
      window.history.replaceState(null, "", "/home");
      alert("선택하신 반은 선생님의 담당 반이 아니어서 홈 화면에서 알림을 보낼 수 없습니다.\n담당 선생님 계정에서 진행하거나, 운영 대시보드의 단체 발송을 이용해주세요.");
    }

    if (sortedClasses.length > 0) {
      // 🌟 이전에 선택했던 반 상태를 localStorage에서 불러와 최우선 적용
      const savedClassId = localStorage.getItem("logica_last_selected_class");
      const existsInList = sortedClasses.some((c: any) => c.class_id === savedClassId);
      
      if (requestedClassId && requestedExists) {
        setSelectedClassId(requestedClassId);
        if (wantsNotice) pendingNoticeClassRef.current = requestedClassId;
        else window.history.replaceState(null, "", "/home");
      } else if (savedClassId && existsInList) {
        setSelectedClassId(savedClassId);
      } else {
        setSelectedClassId(sortedClasses[0].class_id);
      }
    }

    const { data: classIds } = await supabase.from("class").select("class_id, status").eq("instructor_id", instId);
    const cIds = classIds?.filter((c: any) => c.status !== "종료" && c.status !== "폐강").map((c: any) => c.class_id) || [];
    
    if (cIds.length > 0) {
      const { data: enrolls } = await supabase.from("enrollment").select("student_id, status, end_date").in("class_id", cIds);
      const activeEnrolls = (enrolls || []).filter((e: any) => !isEndedEnrollment(e));
      const sIds = Array.from(new Set(activeEnrolls.map((e: any) => e.student_id)));

      if (sIds.length > 0) {
        const safeStudentIds = sIds.slice(0, 200); 
        const { data: csData } = await supabase.from("parent_request_log")
          .select("*, student(name)").in("student_id", safeStudentIds).eq("status", "대기").order("created_at", { ascending: false }).limit(10);
        setCsRequests(csData || []);
      }
    }

    fetchUpcomingSchedules(instId); 
    fetchMemos();
  };

  const fetchUpcomingSchedules = async (instId: string) => {
    if (!instId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(instId)) return;
    const todayStr = getKSTDateStr();

    try {
      const { data: makeups } = await supabase
        .from("individual_makeup")
        .select("schedule_date, classroom, status, student(name), target_category_id")
        .eq("instructor_id", instId)
        .in("status", ["예정", "진행중"])
        .gte("schedule_date", todayStr)
        .order("schedule_date", { ascending: true })
        .limit(1);

      if (makeups && makeups.length > 0) {
        const m = makeups[0];
        const dateObj = new Date(m.schedule_date);
        const timeStr = formatTimeAsKST(m.schedule_date);
        
        const stuData: any = m.student;
        const stuName = Array.isArray(stuData) ? stuData[0]?.name : stuData?.name;
        
        setUpcomingMakeup({
          title: `${stuName || '학생'} 개별보강 (${m.classroom || '미정'})`,
          time: `${dateObj.getMonth() + 1}.${dateObj.getDate()} ${timeStr}`
        });
      } else {
        setUpcomingMakeup(null);
      }

      const { data: schedules } = await supabase
        .from("agenda") 
        .select("title, meeting_date") 
        .eq('source', 'Meeting')
        .gte("meeting_date", todayStr) 
        .order("meeting_date", { ascending: true }) 
        .limit(1);

      if (schedules && schedules.length > 0) {
        const dateObj = new Date(schedules[0].meeting_date);
        const timeStr = formatTimeAsKST(schedules[0].meeting_date);
        setUpcomingSchedule({
          type: "회의",
          title: schedules[0].title, 
          time: timeStr !== '00:00' ? `${dateObj.getMonth()+1}.${dateObj.getDate()} ${timeStr}` : `${dateObj.getMonth()+1}.${dateObj.getDate()}`
        });
      } else {
        setUpcomingSchedule(null);
      }
    } catch (e) { console.error("일정 로드 오류:", e); }
  };

  const fetchMemos = async () => {
    const { data: memoData } = await supabase.from("instructor_memo")
      .select("*").neq("status", "완료").order("created_at", { ascending: false }).limit(20);
    setMemos(memoData || []);
  };

  const fetchClassDetails = async (classId: string) => {
    const { data: enrollData } = await supabase
      .from("enrollment")
      .select("student_id, status, end_date")
      .eq("class_id", classId);

    const allTargetIds = Array.from(new Set(
      (enrollData || []).filter((e: any) => !isEndedEnrollment(e)).map((e: any) => e.student_id)
    ));

    if (allTargetIds.length === 0) {
      setStudents([]);
      setStudentsClassId(classId);
      setClassStats({ avgScore: 0, hwRate: 0, bookName: "주교재 미배정", bookProgress: 0, bookId: null });
      return;
    }

    const { data: classStudents } = await supabase
      .from("student")
      .select("*, parent(*), enrollment(status, end_date, class(name)), consultation_log(created_at)")
      .eq("status", "재원")
      .in("student_id", allTargetIds);
    
    setStudents((classStudents || []).sort((a: any, b: any) => (a.name || "").localeCompare(b.name || "")));
    setStudentsClassId(classId);
    const activeStudentIds = (classStudents || []).map((s: any) => s.student_id);

    const twoWeeksAgo = new Date(Date.now() - 14 * 24 * 3600000).toISOString();
    const { data: exams } = await supabase.from('exam_assignment')
      .select('total_score')
      .eq('class_id', classId)
      .gte('created_at', twoWeeksAgo)
      .not('total_score', 'is', null);

    const avgScore = exams && exams.length > 0 
      ? Math.round(exams.reduce((acc, curr) => acc + (curr.total_score || 0), 0) / exams.length) 
      : 0;

    let hwRate = 0;
    const { data: workbookData } = await supabase.from("class_textbook")
      .select("book_id, textbook(*)")
      .eq("class_id", classId)
      .eq("textbook.book_type", "워크북");
      
    const activeWorkbooks = (workbookData || []).filter((w: any) => w.textbook !== null);

    if (activeWorkbooks.length > 0 && activeStudentIds.length > 0) {
      let totalAssignedPages = 0;
      let totalCompletedPages = 0;
      const wbIds = activeWorkbooks.map((w: any) => w.book_id);

      const [{ data: allWbQs }, { data: allWbHws }] = await Promise.all([
        supabase.from("textbook_question").select("book_id, tq_id, page_number").in("book_id", wbIds),
        supabase.from("homework_assignment")
          .select("book_id, target_questions, student_homework_result(student_id, status, completed_tq_ids)")
          .eq("class_id", classId)
          .in("book_id", wbIds)
      ]);

      const DONE_HW_STATUSES = new Set(["채점완료", "제출완료", "완료", "최종완료"]);

      for (const wb of activeWorkbooks) {
        const wbId = wb.book_id;
        const qData = (allWbQs || []).filter((q: any) => String(q.book_id) === String(wbId));
        if (qData.length === 0) continue;

        const pageTqMap: Record<number, number[]> = {};
        qData.forEach((q: any) => {
          if (!pageTqMap[q.page_number]) pageTqMap[q.page_number] = [];
          pageTqMap[q.page_number].push(q.tq_id);
        });
        const totalPages = Object.keys(pageTqMap).map(Number);

        const hwsForProg = (allWbHws || []).filter((h: any) => String(h.book_id) === String(wbId));
        const studentDoneTqs: Record<string, Set<number>> = {};
        activeStudentIds.forEach((id: string) => studentDoneTqs[id] = new Set());

        hwsForProg.forEach((hw: any) => {
          const targetQs = safeParseIds(hw.target_questions);
          hw.student_homework_result?.forEach((res: any) => {
            const sId = res.student_id;
            if (studentDoneTqs[sId]) {
              const completedQs = safeParseIds(res.completed_tq_ids);
              completedQs.forEach(tqId => studentDoneTqs[sId].add(tqId));
              if (res.status && DONE_HW_STATUSES.has(String(res.status))) {
                targetQs.forEach(tqId => studentDoneTqs[sId].add(tqId));
              }
            }
          });
        });

        totalPages.forEach(p => {
          const tqsOnPage = pageTqMap[p];
          if (tqsOnPage.length === 0) return;

          activeStudentIds.forEach((sId: string) => {
            totalAssignedPages++;
            const isPageDone = tqsOnPage.every(tqId => studentDoneTqs[sId].has(tqId));
            if (isPageDone) totalCompletedPages++;
          });
        });
      }

      hwRate = totalAssignedPages > 0 ? Math.min(100, Math.round((totalCompletedPages / totalAssignedPages) * 100)) : 0;
    }

    // 🌟 [버그 픽스] 임베드 필터(textbook.book_type)는 조건에 안 맞는 행을 지우지 않고 textbook만 null로 돌려준다.
    // 그대로 [0]을 쓰면 워크북 행이 주교재로 잡힐 수 있으므로 null 행을 걸러낸다.
    const { data: cbData } = await supabase.from("class_textbook").select("*, textbook(*)").eq("class_id", classId).eq("textbook.book_type", "주교재");
    const mainBooks = (cbData || []).filter((cb: any) => cb.textbook !== null);
    const bookName = mainBooks.length > 0 ? mainBooks[0].textbook?.title : "주교재 미배정";
    const bookId: string | null = mainBooks.length > 0 ? mainBooks[0].book_id : null;
    
    // 주교재 진도율 = 반에서 가장 느린 학생 기준.
    // 페이지는 "그 페이지를 해야 하는 학생 전원"이 끝냈을 때만 반 완료로 센다.
    // 🌟 [중간 합류] 시작 페이지(student_textbook_start) 이전 페이지는 그 학생을 판정 대상에서 뺀다.
    //    → 합류생이 앞부분을 안 했다는 이유로 반 진도율이 떨어지지 않음 (/lesson의 반 진도율과 같은 규칙)
    let bookProgress = 0;
    if (bookId && activeStudentIds.length > 0) {
      // 1000행 제한 우회
      const qData: { tq_id: number; page_number: number | null }[] = [];
      for (let from = 0; ; from += 1000) {
        const { data } = await supabase.from("textbook_question").select("tq_id, page_number").eq("book_id", bookId).range(from, from + 999);
        if (!data || data.length === 0) break;
        qData.push(...data);
        if (data.length < 1000) break;
      }

      if (qData.length > 0) {
        const pageTqMap: Record<number, number[]> = {};
        qData.forEach(q => {
          const pNum = q.page_number || 0;
          if (!pageTqMap[pNum]) pageTqMap[pNum] = [];
          pageTqMap[pNum].push(q.tq_id);
        });
        const totalPages = Object.keys(pageTqMap).map(Number);

        const hwsForProg: any[] = [];
        for (let from = 0; ; from += 1000) {
          const { data } = await supabase.from("homework_assignment").select("target_questions, student_homework_result(student_id, status, completed_tq_ids)").eq("class_id", classId).eq("book_id", bookId).range(from, from + 999);
          if (!data || data.length === 0) break;
          hwsForProg.push(...data);
          if (data.length < 1000) break;
        }

        const DONE_BOOK_STATUSES = new Set(["채점완료", "제출완료", "완료", "최종완료"]);
        const studentDoneTqs: Record<string, Set<number>> = {};
        activeStudentIds.forEach((id: string) => studentDoneTqs[id] = new Set());
        hwsForProg.forEach(hw => {
          const targetQs = safeParseIds(hw.target_questions);
          hw.student_homework_result?.forEach((res: any) => {
            if (studentDoneTqs[res.student_id]) {
              safeParseIds(res.completed_tq_ids).forEach(tqId => studentDoneTqs[res.student_id].add(tqId));
              if (res.status && DONE_BOOK_STATUSES.has(String(res.status))) {
                targetQs.forEach(tqId => studentDoneTqs[res.student_id].add(tqId));
              }
            }
          });
        });

        // 학생별 시작 페이지 (테이블이 없거나 조회 실패 시 전원 처음부터)
        const startPageMap: Record<string, number> = {};
        const { data: spRows, error: spErr } = await supabase.from("student_textbook_start")
          .select("student_id, start_page")
          .eq("class_id", classId)
          .eq("book_id", bookId);
        if (spErr) console.warn("시작 페이지 조회 실패(무시하고 진행):", spErr.message);
        (spRows || []).forEach((r: any) => { startPageMap[r.student_id] = Number(r.start_page); });

        let classDonePagesCount = 0;
        let classCountedPagesCount = 0;
        totalPages.forEach(p => {
          const tqsOnPage = pageTqMap[p];
          const applicable = activeStudentIds.filter((sId: string) => startPageMap[sId] === undefined || p >= startPageMap[sId]);
          if (applicable.length === 0) return; // 전원이 이 페이지 이후에 합류 → 분모에서도 제외
          classCountedPagesCount++;
          const allStudentsDone = applicable.every((sId: string) => tqsOnPage.every(tqId => studentDoneTqs[sId].has(tqId)));
          if (allStudentsDone) classDonePagesCount++;
        });

        bookProgress = classCountedPagesCount > 0 ? Math.min(100, Math.round((classDonePagesCount / classCountedPagesCount) * 100)) : 0;
      }
    }

    setClassStats({ avgScore, hwRate, bookName, bookProgress, bookId });
  };

  const fetchAttendance = async (classId: string) => {
    const { data: { session } } = await supabase.auth.getSession();
    if (!session?.access_token) return;

    const today = getKSTDateStr();
    const yesterday = getKSTDateStr(-1);

    const { data: enrollData } = await supabase
      .from("enrollment")
      .select("student_id, status, end_date")
      .eq("class_id", classId);

    const allTargetIds = Array.from(new Set(
      (enrollData || []).filter((e: any) => !isEndedEnrollment(e)).map((e: any) => e.student_id)
    ));

    if (allTargetIds.length === 0) {
      setAttStudents([]);
      return;
    }

    // 🌟 [Egress 대폭 절감] 과거 전체 출결 이력(attendance(*)) 및 학원 전체 클리닉 행 대신
    // 해당 반 학생(allTargetIds)의 오늘 출결·클리닉 세션만 병렬 조회!
    const [
      { data: classStudents },
      { data: todayAttRows },
      { data: clinicData }
    ] = await Promise.all([
      supabase
        .from("student")
        .select("student_id, name, parent(name, phone)")
        .eq("status", "재원")
        .in("student_id", allTargetIds),
      supabase
        .from("attendance")
        .select("attendance_id, student_id, status, check_in_time, check_out_time, attendance_date")
        .in("student_id", allTargetIds)
        .eq("attendance_date", today),
      supabase
        .from("clinic_session_state")
        .select("student_id, ended_at, started_at, last_seen_at, session_date")
        .in("student_id", allTargetIds)
        .in("session_date", [today, yesterday])
    ]);
    
    const todayClinics = clinicData || [];
    const attByStudent = new Map<string, any[]>();
    (todayAttRows || []).forEach((a: any) => {
      const key = String(a.student_id);
      if (!attByStudent.has(key)) attByStudent.set(key, []);
      attByStudent.get(key)!.push(a);
    });

    const mappedAtt = (classStudents || []).map((st: any) => {
      const todayAttList = attByStudent.get(String(st.student_id)) || [];
      const todayAtt = todayAttList.sort((a: any, b: any) => (b.attendance_id || 0) - (a.attendance_id || 0))[0];
      const parentInfo = Array.isArray(st.parent) ? st.parent[0] : st.parent; 

      let currentStatus = todayAtt?.status || "NONE";

      const studentClinics = todayClinics.filter(c => String(c.student_id) === String(st.student_id));
      const isActiveInClinic = studentClinics.some(c => {
          if (c.ended_at) return false; 
          const targetTime = c.last_seen_at || c.started_at;
          if (!targetTime) return false;
          return (Date.now() - new Date(targetTime).getTime()) < 3 * 60 * 1000;
      });

      if (isActiveInClinic && !['하원', '조퇴'].includes(currentStatus)) {
          currentStatus = "클리닉중";
      }

      return { 
        id: st.student_id, 
        name: st.name, 
        parentPhone: parentInfo?.phone || null,
        parentName: parentInfo?.name || st.name,
        att_id: todayAtt?.attendance_id, 
        status: currentStatus, 
        checkIn: todayAtt?.check_in_time,
        checkOut: todayAtt?.check_out_time
      };
    });

    setAttStudents(mappedAtt.sort((a: any, b: any) => (a.name || "").localeCompare(b.name || "")));
  };

  const loadPastLogs = async (classId: string) => {
    try {
      const { data, error } = await supabase
        .from('daily_lesson_log')
        .select('*')
        .eq('class_id', classId)
        .order('actual_date', { ascending: false })
        .limit(10);
      if (error) throw error;
      setPastLogs(data || []);
    } catch (err) {
      console.error("일지 불러오기 실패:", err);
    }
  };

  // 🌟 [교재 관리 연동] 요청된 반의 학생 목록이 준비되면 알림/과제 전송 창을 한 번만 자동으로 연다
  useEffect(() => {
    const target = pendingNoticeClassRef.current;
    if (!target) return;
    if (selectedClassId !== target || studentsClassId !== target) return;
    pendingNoticeClassRef.current = null;
    window.history.replaceState(null, "", "/home");
    openMessageModal();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedClassId, studentsClassId, students]);

  const openMessageModal = async () => {
    if (!selectedClassId || selectedClassId === "all") return alert("먼저 반을 선택해주세요.");
    await loadPastLogs(selectedClassId);
    setMsgForm({ type: 'homework', title: '', dueDate: '', details: '' });

    const initMsgStudents = students.map(s => {
       const pInfo = Array.isArray(s.parent) ? s.parent[0] : s.parent;
       return {
          id: s.student_id,
          name: s.name,
          pInfo: pInfo, 
          primaryParentName: pInfo?.name || pInfo?.name_2 || pInfo?.name_3 || "학부모",
          primaryRel: [pInfo?.relationship, pInfo?.relationship_2, pInfo?.relationship_3].map((r: any) => String(r || "").replace(/\(\s*\)/g, "").trim()).find((r) => r && r !== "-" && r !== "미입력") || "",
          checked: true,
          individualMemo: ""
       };
    });
    setMsgStudents(initMsgStudents);
    setIsMessageModalOpen(true);
  };

  const applyLogToForm = async (log: any) => {
    const desc = log.homework_desc || "";
    
    let hRaw = desc;
    const hwMatch = desc.match(/\[📝 공통 과제\]\n([\s\S]*?)(?=\n\n\[🧑‍🎓 개별 과제\]|$)/);
    if (hwMatch) {
      hRaw = hwMatch[1].trim();
    } else {
      const indivIndex = desc.indexOf('[🧑‍🎓 개별 과제]');
      if (indivIndex !== -1) {
        hRaw = desc.substring(0, indivIndex).replace(/\[📝 공통 과제\]\n?/, '').trim();
      } else {
        hRaw = desc.replace(/\[📝 공통 과제\]\n?/, '').trim();
      }
    }

    let t = "";
    let d = "";
    let h = hRaw;

    const titleMatch = h.match(/^🏷️ 과제명: (.*?)(\n|$)/);
    if (titleMatch) {
      t = titleMatch[1].trim();
      h = h.replace(titleMatch[0], "");
    }
    
    const dueMatch = h.match(/^⏰ 기한: (.*?)(\n|$)/);
    if (dueMatch) {
      d = dueMatch[1].trim();
      h = h.replace(dueMatch[0], "");
    }

    setMsgForm({
      type: 'homework',
      title: t,
      dueDate: d,
      details: h.trim()
    });

    let commentsMap: Record<string, string> = {};
    try {
      const { data: commentsData, error } = await supabase
        .from('lesson_log_student_comment')
        .select('student_id, comment')
        .eq('lesson_log_id', log.lesson_log_id);

      if (error) throw error;
      
      if (commentsData) {
        commentsData.forEach((c: any) => {
          commentsMap[c.student_id] = c.comment || "";
        });
      }
    } catch (err) {
      console.error("개별 코멘트 불러오기 실패:", err);
    }

    setMsgStudents(prevStudents => prevStudents.map(st => ({
       ...st,
       individualMemo: commentsMap[st.id] || "" 
    })));
  };

  const submitInstructorMessages = async (mode: 'queue' | 'send') => {
    if (msgSubmitLockRef.current) return;
    if (msgForm.type === 'homework' && (!msgForm.title || !msgForm.dueDate || !msgForm.details)) return alert('공통 항목을 모두 입력해주세요.');
    if (msgForm.type === 'general' && !msgForm.details) return alert('내용을 입력해주세요.');
    
    const selectedStudents = msgStudents.filter(s => s.checked);
    if (selectedStudents.length === 0) return alert('발송 대상 학생을 선택해주세요.');

    const currentTimeStr = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
    const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
    const myInstId = currentUser.instId || localStorage.getItem('logica_instructor_id') || '';
    const myInstName = currentUser.name || localStorage.getItem('logica_instructor_name') || '선생님';

    const newMessages: any[] = [];

    selectedStudents.forEach((st: any) => {
      const pushTarget = (phone: string, name: string, rel: string) => {
        if (!phone || phone.includes('unassigned') || phone.trim() === '') return;
        
        const relClean = String(rel || '').replace(/\(\s*\)/g, '').trim();
        const validRel = relClean && relClean !== '-' && relClean !== '미입력' && relClean !== '학부모' ? relClean : '';
        const finalName = validRel ? `${st.name}(${validRel})` : st.name;

        let fullDetails = "";
        let previewTitle = "";

        if (msgForm.type === 'homework') {
          fullDetails = `과제 안내드립니다.\n\n[과제명]: ${msgForm.title}\n[제출기한]: ${msgForm.dueDate}\n\n[공통 안내]\n${msgForm.details}`;
          if (st.individualMemo) {
            fullDetails += `\n\n[개별 과제 및 안내]\n${st.individualMemo}`;
          }
          previewTitle = `[과제] ${msgForm.title}`;
        } else {
          fullDetails = `${msgForm.details}`;
          if (st.individualMemo) {
            fullDetails += `\n\n[개별 추가 내용]\n${st.individualMemo}`;
          }
          previewTitle = `[일반문자]`;
        }

        newMessages.push({
          tenant_id: validTenantId, 
          student_id: st.id, 
          student_name: st.name, 
          parent_name: finalName, 
          parent_phone: phone,
          template_id: 'GENERAL_SMS', 
          details: fullDetails,
          preview_title: previewTitle, 
          preview_desc: `${st.name} ${finalName}`, 
          time_string: currentTimeStr, 
          status: '대기'
        });
      };

      if (st.pInfo) {
        pushTarget(st.pInfo.phone, st.pInfo.name, st.pInfo.relationship);
        pushTarget(st.pInfo.phone_2, st.pInfo.name_2, st.pInfo.relationship_2);
        pushTarget(st.pInfo.phone_3, st.pInfo.name_3, st.pInfo.relationship_3);
      }
    });

    if (newMessages.length === 0) return alert('유효한 발송 연락처가 없습니다.');

    if (mode === 'send') {
      if (!confirm(`선택한 ${selectedStudents.length}명의 학부모님(총 ${newMessages.length}건)께 지금 바로 문자를 발송하시겠습니까?\n(데스크 대기열의 다른 문자에는 영향을 주지 않습니다)`)) {
        return;
      }
    }

    msgSubmitLockRef.current = true;
    setMsgModalAction(mode);

    try {
      const res = await addToQueue(newMessages, {
        origin: {
          category: 'INSTRUCTOR',
          createdById: myInstId,
          createdByName: myInstName,
        },
      });

      if (!res.success) {
        alert(`대기열 등록 실패: ${res.message}`);
        return;
      }

      if (mode === 'send') {
        const targetIds = res.queueIds || [];
        if (targetIds.length === 0) {
          alert('발송할 대상이 생성되지 않았습니다.');
          return;
        }
        const sendRes = await sendQueuedMessages(validTenantId, { queueIds: targetIds });
        await fetchMyQueue();
        if (!sendRes.success) {
          alert(`즉시 발송 중 오류가 발생했습니다.\n(생성된 문자는 내 대기열에 안전하게 보관되어 있습니다)\n${sendRes.message || ''}`);
          return;
        }
        alert(`메시지 즉시 발송 완료!\n(성공: ${sendRes.sent}건, 실패: ${sendRes.failed}건)`);
        setIsMessageModalOpen(false);
        return;
      }

      await fetchMyQueue();
      if (res.inserted === 0 && (res.skippedDuplicates || 0) > 0) {
        alert('이미 동일한 내용의 문자가 대기열에 있어 중복 등록하지 않았습니다.');
      } else if ((res.skippedDuplicates || 0) > 0) {
        alert(`내 발송 대기열에 ${res.inserted}건 등록되었습니다!\n(동일 내용 중복 ${res.skippedDuplicates}건 자동 제외)`);
      } else {
        alert(`성공적으로 ${res.inserted}건이 내 발송 대기열에 등록되었습니다!`);
      }
      setIsMessageModalOpen(false);
    } finally {
      msgSubmitLockRef.current = false;
      setMsgModalAction(null);
    }
  };

  const checkedMyQueueIds = useMemo(
    () =>
      myQueue
        .map((m: any) => String(m.queue_id))
        .filter((id: string) => Boolean(id) && !uncheckedMyQueueIds.includes(id)),
    [myQueue, uncheckedMyQueueIds]
  );

  const handleSendMyQueue = async () => {
    if (checkedMyQueueIds.length === 0) {
      alert('발송할 메시지를 1건 이상 선택해주세요.');
      return;
    }
    if (!confirm(`내 대기열에서 선택한 ${checkedMyQueueIds.length}건의 메시지만 발송하시겠습니까?\n(데스크 출결 문자나 다른 강사님의 문자는 발송되지 않습니다)`)) return;

    setIsSendingMyQueue(true);
    try {
      const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
      const res = await sendQueuedMessages(validTenantId, { queueIds: checkedMyQueueIds });

      await fetchMyQueue();

      if (!res.success) {
        alert(`발송 중 오류가 발생했습니다.\n${res.message || ""}`);
        return;
      }
      alert(`메시지 전송 완료!\n(성공: ${res.sent}건, 실패: ${res.failed}건)`);
    } finally {
      setIsSendingMyQueue(false);
    }
  };

  const handleDeleteSelectedMyQueue = async () => {
    if (checkedMyQueueIds.length === 0) return;
    if (!confirm(`내 대기열에서 선택한 ${checkedMyQueueIds.length}건을 삭제하시겠습니까?`)) return;
    const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
    const res = await deleteQueueItems(validTenantId, checkedMyQueueIds);
    if (!res.success) alert(`삭제 실패: ${res.message}`);
    await fetchMyQueue();
  };

  const attSummary = useMemo(() => {
    let total = 0, present = 0, inClinic = 0, goneHome = 0, absent = 0;
    attStudents.forEach(st => {
      total++;
      if (st.status === "결석") absent++;
      else if (st.status === "클리닉중") inClinic++;
      else if (["출석", "등원", "지각"].includes(st.status)) present++;
      else if (["하원", "조퇴"].includes(st.status)) goneHome++;
    });
    return { total, present, inClinic, goneHome, absent };
  }, [attStudents]);

  const handleAttAction = async (student: any, action: string) => {
    const today = getKSTDateStr();
    const nowTimestamp = new Date().toISOString(); 
    let payload: any = {};

    if (action === "ABSENT" && student.status !== "결석") {
      if (!confirm(`[${student.name}] 학생을 '결석' 처리하시겠습니까?`)) return;
    }

    if (action === "DELETE") {
      if (!confirm(`[${student.name}] 학생의 오늘 출결 기록을 초기화(삭제)하시겠습니까?`)) return;
      if (student.att_id) {
        await supabase.from("attendance").delete().eq("attendance_id", student.att_id);
      }
      requestFetch(selectedClassId);
      return;
    }

    let statusLabel = "";

    if (action === "PRESENT") {
      payload = { status: "등원" };
      if (!student.checkIn) payload.check_in_time = nowTimestamp;
      statusLabel = "등원";
    } else if (action === "LATE") {
      payload = { status: "지각" };
      if (!student.checkIn) payload.check_in_time = nowTimestamp;
      statusLabel = "지각";
    } else if (action === "ABSENT") {
      payload = { status: "결석", check_in_time: null, check_out_time: null };
      statusLabel = "결석";
    } else if (action === "EARLY_LEAVE") {
      payload = { status: "조퇴" };
      if (!student.checkOut) payload.check_out_time = nowTimestamp;
      statusLabel = "조퇴";
    } else if (action === "CLINIC") {
      payload = { status: "클리닉중" };
    } else if (action === "GO_HOME") {
      payload = { status: "하원" };
      if (!student.checkOut) payload.check_out_time = nowTimestamp;
      statusLabel = "하원";
    }

    try {
      if (student.att_id) {
        await supabase.from("attendance").update(payload).eq("attendance_id", student.att_id);
      } else {
        const { data: fbRows } = await supabase.from("enrollment").select("enrollment_id, status, end_date").eq("student_id", student.id).eq("class_id", selectedClassId);
        const fallback = (fbRows || []).find((e: any) => !isEndedEnrollment(e)) || fbRows?.[0];
        await supabase.from("attendance").insert({
          student_id: student.id, class_id: selectedClassId, enrollment_id: fallback?.enrollment_id || null, attendance_date: today, ...payload
        });
      }
      
      if (statusLabel && !isBulkProcessing.current) {
        const res = await queueAttendanceNotice({
          studentId: student.id,
          statusLabel,
          actionTime: nowTimestamp,
        });
        if (!res.success) console.error("[알림톡 대기열 실패]", res.message);
      }

    } catch (e) { console.error(e); } finally {
      requestFetch(selectedClassId);
    }
  };

  const bulkAttend = async () => {
    if (!confirm('현재 미처리된 모든 학생을 "등원" 처리하시겠습니까?\n(알림톡 발송됨)')) return;
    const toUpdate = attStudents.filter(s => s.status === "NONE");
    const at = new Date().toISOString();

    isBulkProcessing.current = true;
    for (const s of toUpdate) {
      await handleAttAction(s, "PRESENT");
    }
    isBulkProcessing.current = false;

    if (toUpdate.length > 0) {
      const res = await queueAttendanceNoticeBulk(
        toUpdate.map(s => ({ studentId: s.id, statusLabel: "등원", actionTime: at }))
      );
      if (!res.success) console.error("[일괄 알림톡 일부 실패]", res);
    }

    requestFetch(selectedClassId);
  };

  const bulkGoHome = async () => {
    if (!confirm('현재 등원/클리닉 중인 전체 학생을 "하원" 처리하시겠습니까?\n(알림톡 발송됨)')) return;
    const toUpdate = attStudents.filter(s => s.att_id && !['하원', '조퇴', '결석', 'NONE'].includes(s.status));
    const at = new Date().toISOString();

    isBulkProcessing.current = true;
    for (const s of toUpdate) {
      await handleAttAction(s, "GO_HOME");
    }
    isBulkProcessing.current = false;

    if (toUpdate.length > 0) {
      const res = await queueAttendanceNoticeBulk(
        toUpdate.map(s => ({ studentId: s.id, statusLabel: "하원", actionTime: at }))
      );
      if (!res.success) console.error("[일괄 알림톡 일부 실패]", res);
    }

    requestFetch(selectedClassId);
  };

  const openManualModal = (student: any) => {
    setManualModalData(student);
    setManualForm({
      status: student.status === "NONE" ? "등원" : student.status,
      checkIn: formatTimeAsKST(student.checkIn),
      checkOut: formatTimeAsKST(student.checkOut)
    });
    setActiveAttMenu(null);
  };

  const handleManualSave = async () => {
    const today = getKSTDateStr();
    const toIsoString = (timeStr: string) => {
      if (!timeStr) return null;
      const [hh, mm] = timeStr.split(':');
      const d = new Date(`${today}T${hh}:${mm}:00+09:00`);
      return d.toISOString();
    };

    const { status, checkIn, checkOut } = manualForm;

    try {
      if (status === "NONE") {
        if (manualModalData.att_id) {
          await supabase.from("attendance").delete().eq("attendance_id", manualModalData.att_id);
        }
      } else {
        const payload: any = {
          status,
          check_in_time: toIsoString(checkIn),
          check_out_time: toIsoString(checkOut)
        };

        if (status === "결석") {
          payload.check_in_time = null;
          payload.check_out_time = null;
        }

        if (manualModalData.att_id) {
          await supabase.from("attendance").update(payload).eq("attendance_id", manualModalData.att_id);
        } else {
          const { data: fbRows } = await supabase.from("enrollment").select("enrollment_id, status, end_date").eq("student_id", manualModalData.id).eq("class_id", selectedClassId);
          const fallback = (fbRows || []).find((e: any) => !isEndedEnrollment(e)) || fbRows?.[0];
          await supabase.from("attendance").insert({
            student_id: manualModalData.id, class_id: selectedClassId, enrollment_id: fallback?.enrollment_id || null, attendance_date: today, ...payload
          });
        }

        if (['등원', '지각', '결석', '조퇴', '하원'].includes(status)) {
          const timeTarget = status === '조퇴' || status === '하원' ? checkOut : checkIn;
          const actionTime = timeTarget ? toIsoString(timeTarget)! : new Date().toISOString();

          const res = await queueAttendanceNotice({
            studentId: manualModalData.id,
            statusLabel: status,
            actionTime,
          });
          if (!res.success) console.error("[알림톡 대기열 실패]", res.message);
        }
      }
      alert("✅ 출결이 성공적으로 수동 반영되었습니다.");
    } catch (e) { alert("❌ 업데이트 중 오류가 발생했습니다."); } 
    finally {
      setManualModalData(null);
      requestFetch(selectedClassId);
    }
  };

  const saveMemo = async () => {
    if (!memoData.content.trim()) return alert("내용을 입력해주세요.");
    try {
      await supabase.from('instructor_memo').insert({ 
        instructor_id: currentUser.instId, 
        author_name: currentUser.name, 
        memo_type: memoData.type, 
        content: memoData.content,
        tenant_id: tenantId
      });
      setIsMemoModalOpen(false);
      setMemoData({ type: "일반공지", content: "" });
      fetchMemos();
    } catch (err) { alert("등록 실패"); }
  };

  const deleteMemo = async (memoId: string) => {
    if (!confirm("이 공지를 삭제하시겠습니까?")) return;
    try {
      await supabase.from("instructor_memo").delete().eq("memo_id", memoId);
      fetchMemos();
    } catch (e) { alert("삭제 실패"); }
  };

  const formatGrade = (grade: any) => {
    if (!grade) return "-";
    const g = parseInt(grade);
    if (isNaN(g)) return grade;
    if (g >= 1 && g <= 6) return `초${g}`;
    if (g >= 7 && g <= 9) return `중${g - 6}`;
    if (g >= 10 && g <= 12) return `고${g - 9}`;
    return `${g}학년`;
  };

  const getBadgeColor = (title: string) => {
    if (!title) return 'bg-transparent text-transparent border-transparent';
    if (title.includes('출석') || title.includes('등원') || title.includes('원내체류')) return 'bg-blue-50 text-blue-700 border-blue-200';
    if (title.includes('하원') || title.includes('조퇴')) return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    if (title.includes('지각')) return 'bg-amber-50 text-amber-600 border-amber-100';
    if (title.includes('결석')) return 'bg-rose-50 text-rose-500 border-rose-100';
    if (title.includes('과제')) return 'bg-cyan-50 text-cyan-600 border-cyan-200'; 
    return 'bg-slate-100 text-slate-600 border-slate-200';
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

  if (isAuthorized === false) {
    return (
      <div className="flex w-full h-screen items-center justify-center bg-slate-50 p-4">
        <div className="bg-white p-10 rounded-2xl shadow-xl border border-slate-200 text-center max-w-md w-full">
          <div className="text-5xl mb-4">⛔</div>
          <h2 className="text-xl font-bold text-rose-600 mb-2">접근 권한이 제한되었습니다</h2>
          <p className="text-sm font-medium text-slate-500 leading-relaxed">
            현재 로그인하신 계정으로는 어떠한 메뉴에도 접근할 수 없습니다.<br/>
            최고관리자 또는 원장님께 <strong>메뉴 접근 권한 부여</strong>를 요청해 주세요.
          </p>
          <button onClick={() => router.replace("/")} className="mt-8 px-6 py-2.5 bg-slate-100 text-slate-600 font-bold rounded-lg hover:bg-slate-200 transition-colors w-full">
            로그인 화면으로 돌아가기
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex w-full h-full bg-slate-50 overflow-hidden">
      
      <div className="flex-1 flex flex-col h-full overflow-y-auto custom-scroll p-4 sm:p-6 lg:p-8 gap-5 relative max-w-[1400px] mx-auto min-w-0">
        
        <section className="flex flex-col xl:flex-row xl:items-center gap-3 xl:gap-6 shrink-0 w-full">
          <h1 className="text-lg font-bold text-slate-800 flex items-center gap-2 shrink-0">👨‍🏫 내 담당 클래스</h1>
          <div className="flex gap-2.5 flex-wrap">
            {myClasses.length === 0 ? <span className="text-slate-400 font-bold text-sm">배정된 반이 없습니다.</span> : 
              myClasses.map((c: any) => {
                let scheduleStr = "시간표 미설정";
                if (c.class_schedule?.length > 0) {
                  const days = ["월", "화", "수", "목", "금", "토", "일"];
                  c.class_schedule.sort((a: any, b: any) => days.indexOf(a.day_of_week) - days.indexOf(b.day_of_week));
                  scheduleStr = c.class_schedule.map((sc: any) => {
                    const st = sc.start_time?.substring(0, 5) || ""; const et = sc.end_time?.substring(0, 5) || "";
                    return et ? `${sc.day_of_week} ${st}~${et}` : `${sc.day_of_week} ${st}`;
                  }).join(", ");
                } else if (c.schedule_days) {
                  scheduleStr = c.schedule_days;
                }

                const isActive = selectedClassId === c.class_id;
                return (
                  <button 
                    key={c.class_id} onClick={() => setSelectedClassId(c.class_id)}
                    className={`px-4 py-2 rounded-xl border-2 shadow-sm flex flex-col items-start transition-all text-left min-w-[120px] ${isActive ? "bg-brand text-white border-brand" : "bg-white text-slate-500 border-transparent hover:border-slate-400 hover:text-slate-700"}`}
                  >
                    <span className="text-sm font-bold tracking-tight leading-tight">{c.name}</span>
                    <span className="text-xs mt-0.5 font-medium opacity-80 leading-none tracking-tight whitespace-nowrap">{scheduleStr}</span>
                  </button>
                );
              })
            }
          </div>
        </section>

        <section className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4 shrink-0 mt-1">
          <div className="flex flex-col gap-3 h-[220px]">
            <div className="flex gap-3 flex-1">
              
              <div onClick={() => router.push(`/class-report?class_id=${selectedClassId}&tab=EXAM`)} className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm flex-1 flex flex-col justify-between hover:border-blue-300 transition-colors cursor-pointer group">
                <div className="flex flex-col">
                  <span className="text-xs font-bold text-blue-600 bg-blue-50 px-1.5 py-0.5 rounded w-fit mb-1 border border-blue-100">최근 2주</span>
                  <span className="text-xs font-bold text-slate-600 group-hover:text-blue-600 transition-colors">시험 성취도 🔍</span>
                </div>
                <div className="text-right mt-1 flex items-end justify-end gap-0.5">
                  <span className="text-2xl font-bold text-slate-800 group-hover:text-blue-600 transition-colors leading-none">{classStats.avgScore > 0 ? classStats.avgScore : "-"}</span>
                  <span className="text-xs font-bold text-slate-500 mb-0.5">점</span>
                </div>
              </div>
              
              <div onClick={() => router.push(`/class-report?class_id=${selectedClassId}&tab=HW`)} className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm flex-1 flex flex-col justify-between hover:border-amber-300 transition-colors cursor-pointer group">
                <div className="flex flex-col">
                  <span className="text-xs font-bold text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded w-fit mb-1 border border-amber-100">워크북</span>
                  <span className="text-xs font-bold text-slate-600 group-hover:text-amber-600 transition-colors">과제 제출률 🔍</span>
                </div>
                <div className="text-right mt-1 flex items-end justify-end gap-0.5">
                  <span className="text-2xl font-bold text-amber-500 group-hover:text-amber-600 transition-colors leading-none">{classStats.hwRate}</span>
                  <span className="text-xs font-bold text-amber-400 mb-0.5">%</span>
                </div>
              </div>

            </div>
            
            <div onClick={() => router.push('/progress')} className="bg-white rounded-2xl p-4 border border-slate-200 shadow-sm flex-1 flex flex-col justify-center hover:border-emerald-300 transition-colors cursor-pointer">
              <div className="flex justify-between items-start mb-1">
                <span className="text-xs font-bold text-slate-500">주교재 진도율</span>
              </div>
              <h3 className="text-xs font-bold text-slate-700 truncate mb-1">{classStats.bookName}</h3>
              <div className="flex items-center gap-2">
                <div className="w-full bg-slate-100 h-1.5 rounded-full overflow-hidden flex-1">
                  <div className="bg-emerald-500 h-full rounded-full transition-all duration-500" style={{ width: `${classStats.bookProgress}%` }}></div>
                </div>
                <span className="text-sm font-bold text-emerald-500">{classStats.bookProgress}%</span>
              </div>
            </div>
          </div>

          <div className="bg-white rounded-2xl p-5 border border-slate-200 shadow-sm flex flex-col justify-center hover:border-indigo-300 transition-colors h-[220px]">
            <span className="text-sm font-bold text-slate-500 mb-4 shrink-0">📅 오늘의 주요 일정</span>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col justify-center bg-indigo-50 p-3 rounded-xl border border-indigo-100 transition-colors h-[68px]">
                <span className="text-xs font-bold text-indigo-500 mb-1">🗣️ 진행 예정 회의</span>
                {upcomingSchedule ? (
                   <div className="flex items-center gap-2">
                      <span className="text-xs font-bold bg-white text-indigo-600 px-1.5 py-0.5 rounded border border-indigo-200 shrink-0">{upcomingSchedule.time}</span>
                      <span className="text-sm font-bold text-indigo-800 truncate leading-tight" title={upcomingSchedule.title}>{upcomingSchedule.title}</span>
                   </div>
                ) : (
                   <span className="text-xs font-bold text-indigo-400">예정된 회의 일정이 없습니다.</span>
                )}
              </div>
              
              <div onClick={() => hasAccess('/makeup') ? router.push('/makeup') : alert("접근 권한이 없습니다.")} className={`flex flex-col justify-center bg-emerald-50 p-3 rounded-xl border border-emerald-100 transition-colors h-[68px] ${hasAccess('/makeup') ? 'cursor-pointer hover:bg-emerald-100' : 'cursor-not-allowed opacity-70'}`}>
                <span className="text-xs font-bold text-emerald-500 mb-1">💡 임박한 보강/클리닉</span>
                {upcomingMakeup ? (
                   <div className="flex items-center gap-2">
                      <span className="text-xs font-bold bg-white text-emerald-600 px-1.5 py-0.5 rounded border border-emerald-200 shrink-0">{upcomingMakeup.time}</span>
                      <span className="text-sm font-bold text-emerald-800 truncate leading-tight" title={upcomingMakeup.title}>{upcomingMakeup.title}</span>
                   </div>
                ) : (
                   <span className="text-xs font-bold text-emerald-400">예정된 보강 일정이 없습니다.</span>
                )}
              </div>

            </div>
          </div>

          <div onClick={() => hasAccess('/cs') ? router.push('/cs') : alert("접근 권한이 없습니다.")} className={`bg-white rounded-2xl p-4 border border-rose-100 shadow-sm flex flex-col transition-colors h-[220px] ${hasAccess('/cs') ? 'hover:border-rose-300 cursor-pointer' : 'cursor-not-allowed opacity-80'}`}>
            <div className="flex justify-between items-center mb-2 shrink-0">
              <span className="text-sm font-bold text-rose-500 flex items-center gap-1">🚨 미처리 학부모 요청</span>
            </div>
            <div className="flex-1 flex flex-col gap-1.5 overflow-y-auto custom-scroll pr-1 min-h-0">
              {csRequests.length === 0 ? <div className="text-center py-6 text-slate-400 font-bold text-xs">새로 배정된 요청이 없습니다. 🎉</div> : 
                csRequests.map((r: any) => (
                  <div key={r.request_id} className="shrink-0 text-xs font-bold text-slate-600 bg-rose-50 p-2 rounded border border-rose-100 truncate shadow-sm cursor-pointer hover:bg-rose-100 transition-colors">
                    <span className="text-rose-600 mr-1">{r.student?.name || '알수없음'}:</span>{r.reason}
                  </div>
                ))
              }
            </div>
          </div>

          <div className={`bg-white rounded-2xl p-4 border border-purple-100 shadow-sm flex flex-col transition-colors h-[220px] ${hasAccess('/task') ? 'hover:border-purple-300 cursor-pointer' : 'cursor-not-allowed opacity-80'}`} onClick={() => hasAccess('/task') ? router.push('/task') : alert("접근 권한이 없습니다.")}>
            <div className="flex justify-between items-center mb-2 shrink-0">
              <span className="text-sm font-bold text-slate-500 flex items-center gap-1">📌 업무 공유 보드</span>
              <button onClick={(e) => { e.stopPropagation(); if(hasAccess('/task')){ setIsMemoModalOpen(true); } else { alert("권한이 없습니다.")} }} className="text-xs bg-blue-50 text-blue-600 hover:bg-blue-100 px-2 py-1.5 rounded font-bold transition-colors border border-blue-200 shadow-sm">+ 작성</button>
            </div>
            <div className="flex-1 flex flex-col gap-1.5 overflow-y-auto custom-scroll pr-1 min-h-0">
              {memos.length === 0 ? <div className="text-center py-6 text-slate-400 font-bold text-xs mt-2">등록된 공지/업무가 없습니다.</div> : 
                memos.map((m: any) => {
                  let typeColor = 'text-slate-600 bg-slate-100 border-slate-200'; 
                  if (m.memo_type === '긴급공지') typeColor = 'text-rose-600 bg-rose-100 border-rose-200';
                  else if (m.memo_type === '학생인계') typeColor = 'text-blue-600 bg-blue-100 border-blue-200';
                  else if (m.memo_type === '일반공지') typeColor = 'text-emerald-600 bg-emerald-100 border-emerald-200';
                  return (
                    <div key={m.memo_id} className="shrink-0 flex flex-col border-b border-slate-100 pb-2 mb-1 last:border-0 hover:bg-slate-50/50 p-1 rounded transition-colors group">
                      <div className="flex items-center justify-between mb-1">
                        <span className={`text-xs font-bold ${typeColor} px-1.5 py-0.5 rounded border`}>{m.memo_type}</span>
                        <div className="flex items-center">
                          <span className="text-xs font-bold text-slate-400">{m.author_name}</span>
                          {String(m.instructor_id) === currentUser.instId && <button onClick={(e) => { e.stopPropagation(); deleteMemo(m.memo_id); }} className="opacity-0 group-hover:opacity-100 text-slate-300 hover:text-rose-500 font-bold ml-2 transition-colors">×</button>}
                        </div>
                      </div>
                      <span className="text-xs font-bold text-slate-700 leading-snug whitespace-pre-wrap truncate">{m.content}</span>
                    </div>
                  );
                })
              }
            </div>
          </div>
        </section>

        <section className="flex-1 grid grid-cols-1 lg:grid-cols-4 gap-4 overflow-hidden min-h-[400px]">
          
          <div className="lg:col-span-3 bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col overflow-hidden h-full">
            <div className="px-4 py-3 border-b border-slate-200 bg-slate-50 flex justify-between items-center shrink-0">
              <h2 className="font-bold text-slate-800 text-sm flex items-center gap-2">👨‍🎓 반 학생 상세 현황</h2>
              
              <div className="flex items-center gap-3 ml-auto mr-4">
                <button 
                  onClick={openMessageModal} 
                  className="px-5 py-2 bg-[#fef01b] hover:bg-[#f4e500] text-[#3a2929] text-sm font-bold rounded-xl transition-all shadow-md hover:shadow-lg flex items-center gap-2 hover:-translate-y-0.5"
                >
                  <span className="text-lg leading-none">✉️</span> 알림/과제 전송
                </button>
                <button 
                  onClick={() => setIsLessonLogModalOpen(true)} 
                  className="relative px-6 py-2 bg-gradient-to-r from-indigo-600 to-blue-700 text-white text-sm font-bold rounded-xl hover:from-indigo-500 hover:to-blue-600 transition-all shadow-md hover:shadow-lg flex items-center gap-2 group hover:-translate-y-0.5"
                >
                  <span className="absolute -top-1.5 -right-1.5 flex h-3.5 w-3.5">
                    <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-rose-400 opacity-75"></span>
                    <span className="relative inline-flex rounded-full h-3.5 w-3.5 bg-rose-500 border-2 border-white"></span>
                  </span>
                  <span className="text-lg leading-none group-hover:rotate-12 transition-transform">📝</span> 
                  오늘 수업 일지 작성
                </button>
              </div>

              <span className="text-xs font-bold text-slate-500 bg-white border border-slate-200 px-3 py-1.5 rounded-lg shadow-sm">총 {students.length}명</span>
            </div>
            
            <div className="overflow-x-auto overflow-y-auto custom-scroll flex-1">
              <table className="w-full text-left border-collapse min-w-[700px]">
                <thead className="bg-white sticky top-0 shadow-sm z-10">
                  <tr>
                    <th className="py-2 pl-3 pr-1 w-24 text-xs font-bold text-slate-400 uppercase tracking-wider">이름</th>
                    <th className="py-2 px-1 w-32 text-xs font-bold text-slate-400 uppercase tracking-wider">수강중 반 목록</th>
                    <th className="py-2 px-1 w-20 text-xs font-bold text-slate-400 uppercase tracking-wider text-center">학교</th>
                    <th className="py-2 px-1 w-12 text-xs font-bold text-slate-400 uppercase tracking-wider text-center">학년</th>
                    <th className="py-2 px-1 w-24 text-xs font-bold text-slate-400 uppercase tracking-wider text-center">학생 연락처</th>
                    <th className="py-2 px-1 w-24 text-xs font-bold text-slate-400 uppercase tracking-wider text-center">부모 연락처</th>
                    <th className="py-2 px-1 w-20 text-xs font-bold text-slate-400 uppercase tracking-wider text-center">최근 상담</th>
                    <th className="py-2 pl-1 pr-3 w-16 text-xs font-bold text-slate-400 uppercase tracking-wider text-right">관리</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {students.length === 0 ? <tr><td colSpan={8} className="py-16 text-center text-slate-400 font-bold">이 반에 등록된 학생이 없습니다.</td></tr> : 
                    students.map(s => {
                      const schoolName = s.school || "-";
                      const gradeText = formatGrade(s.grade);
                      const studentContact = s.phone || s.student_contact || "-";
                      const parentContact = s.parent?.phone || s.parent?.parent_contact || "-";
                      const activeEnrolls = (s.enrollment || []).filter((e: any) => !isEndedEnrollment(e));
                      const classNames = Array.from(new Set(activeEnrolls.map((e: any) => e.class?.name).filter(Boolean))).join(", ") || "반 미배정";

                      let consultHtml = <span className="text-xs font-bold text-slate-300">기록없음</span>;
                      if (s.consultation_log && s.consultation_log.length > 0) {
                        const logs = [...s.consultation_log].sort((a: any, b: any) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime());
                        const recentDate = new Date(logs[0].created_at).toLocaleDateString('ko-KR', { year: '2-digit', month: '2-digit', day: '2-digit' }).replace(/\.$/, '');
                        
                        consultHtml = (
                          <button 
                            onClick={() => {
                               if (hasAccess('/student') && hasAccess('action_view_consult')) {
                                  router.push(`/student/${s.student_id}?tab=consult`);
                               } else {
                                  alert("해당 학생의 상담 기록 열람 권한이 없습니다.");
                               }
                            }}
                            className={`text-xs font-bold px-2 py-1 rounded transition-colors shadow-sm ${hasAccess('/student') && hasAccess('action_view_consult') ? 'text-indigo-600 bg-indigo-50 hover:bg-indigo-100 hover:text-indigo-700' : 'text-slate-400 bg-slate-100 cursor-not-allowed'}`}
                          >
                            {recentDate}
                          </button>
                        );
                      }

                      return (
                        <tr key={s.student_id} className="hover:bg-blue-50/40 transition-colors border-b border-slate-100">
                          <td className="py-2.5 pl-3 pr-1 w-24">
                            <div className={`flex items-center gap-2 group w-max ${hasAccess('/student') ? 'cursor-pointer' : 'cursor-not-allowed opacity-80'}`} onClick={() => hasAccess('/student') ? router.push(`/student/${s.student_id}`) : alert("접근 권한이 없습니다.")}>
                              <div className="w-6 h-6 rounded-full bg-blue-100 text-brand flex items-center justify-center text-xs font-bold shrink-0 transition-colors group-hover:bg-brand group-hover:text-white">
                                {s.name.substring(1)}
                              </div>
                              <span className={`text-xs font-bold text-slate-800 whitespace-nowrap transition-colors ${hasAccess('/student') ? 'group-hover:text-blue-600 group-hover:underline' : ''}`}>
                                {s.name}
                              </span>
                            </div>
                          </td>
                          <td className="py-2.5 px-1 text-xs font-bold text-slate-600 truncate max-w-[120px]" title={classNames}>{classNames}</td>
                          <td className="py-2.5 px-1 text-center text-xs font-medium text-slate-500 truncate max-w-[70px]" title={schoolName}>{schoolName}</td>
                          <td className="py-2.5 px-1 text-center text-xs font-bold text-slate-600 whitespace-nowrap">{gradeText}</td>
                          <td className="py-2.5 px-1 text-center text-xs font-medium text-slate-500 whitespace-nowrap">{studentContact}</td>
                          <td className="py-2.5 px-1 text-center text-xs font-medium text-slate-500 whitespace-nowrap">{parentContact}</td>
                          <td className="py-2.5 px-1 text-center whitespace-nowrap">{consultHtml}</td>
                          <td className="py-2.5 pl-1 pr-3 text-right">
                            <button onClick={() => hasAccess('/student') ? router.push(`/student/${s.student_id}`) : alert("접근 권한이 없습니다.")} className={`text-xs font-bold bg-white border border-slate-300 px-2 py-1 rounded transition-colors shadow-sm whitespace-nowrap ${hasAccess('/student') ? 'text-slate-600 hover:bg-slate-50' : 'text-slate-300 cursor-not-allowed'}`}>리포트</button>
                          </td>
                        </tr>
                      );
                    })
                  }
                </tbody>
              </table>
            </div>
          </div>

          <div className="lg:col-span-1 bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col overflow-hidden hover:border-blue-300 transition-colors h-full">
            <div className="bg-slate-50 px-4 py-3 border-b border-slate-200 flex flex-col gap-2 shrink-0">
              <div className="flex justify-between items-center">
                <span className="text-sm font-bold text-slate-500">오늘의 출결 현황</span>
                <button onClick={() => fetchAttendance(selectedClassId)} className="text-xs font-bold text-brand bg-blue-50 px-2 py-1 rounded hover:bg-blue-100 transition-colors">새로고침</button>
              </div>
            </div>
            
            <div className="grid grid-cols-5 divide-x divide-slate-100 border-b border-slate-100 bg-white shrink-0">
              <div className="flex flex-col items-center py-2"><span className="text-xs font-bold text-slate-800">{attSummary.total}</span><span className="text-xs font-bold text-slate-400 mt-0.5">전체</span></div>
              <div className="flex flex-col items-center py-2"><span className="text-xs font-bold text-blue-600">{attSummary.present}</span><span className="text-xs font-bold text-slate-400 mt-0.5">등원</span></div>
              <div className="flex flex-col items-center py-2"><span className="text-xs font-bold text-purple-600">{attSummary.inClinic}</span><span className="text-xs font-bold text-slate-400 mt-0.5">클리닉</span></div>
              <div className="flex flex-col items-center py-2"><span className="text-xs font-bold text-emerald-500">{attSummary.goneHome}</span><span className="text-xs font-bold text-slate-400 mt-0.5">하원</span></div>
              <div className="flex flex-col items-center py-2"><span className="text-xs font-bold text-rose-500">{attSummary.absent}</span><span className="text-xs font-bold text-slate-400 mt-0.5">결석</span></div>
            </div>

            <div className="flex gap-2 p-2 border-b border-slate-100 bg-white shrink-0">
              <button onClick={bulkAttend} className="flex-1 text-xs font-bold bg-brand text-white py-1.5 rounded hover:bg-blue-900 transition-colors shadow-sm">전체 등원</button>
              <button onClick={bulkGoHome} className="flex-1 text-xs font-bold bg-emerald-600 text-white py-1.5 rounded hover:bg-emerald-700 transition-colors shadow-sm">전체 하원</button>
            </div>

            <div className="flex-1 overflow-y-auto custom-scroll p-3 bg-slate-50 relative pb-10">
              {attStudents.length === 0 ? <div className="text-center py-6 text-xs text-slate-400 font-bold">해당 반에 조회된 학생이 없습니다.</div> :
                <div className="grid grid-cols-1 2xl:grid-cols-2 gap-2">
                  {attStudents.map(student => {
                    const isMenuOpen = activeAttMenu === student.id;
                    const isNotArrived = student.status === 'NONE';

                    let flowIcon = "❓"; let flowText = "미등원"; let flowColor = "text-slate-500 bg-slate-200/50 border-slate-300";
                    if (['출석', '등원', '지각'].includes(student.status)) { flowIcon = "🏫"; flowText = "원내(등원)"; flowColor = "text-blue-700 bg-blue-50 border-blue-200"; }
                    else if (student.status === '클리닉중') { flowIcon = "✍️"; flowText = "클리닉중"; flowColor = "text-purple-700 bg-purple-50 border-purple-200"; }
                    else if (['하원', '조퇴'].includes(student.status)) { flowIcon = "👋"; flowText = "하원완료"; flowColor = "text-emerald-700 bg-emerald-50 border-emerald-200"; }
                    else if (student.status === '결석') { flowIcon = "❌"; flowText = "결석"; flowColor = "text-rose-700 bg-rose-50 border-rose-200"; }

                    const timeInStr = student.checkIn ? formatTimeAsKST(student.checkIn) : "";
                    const timeOutStr = student.checkOut ? formatTimeAsKST(student.checkOut) : "";
                    
                    const cardBgClass = isNotArrived 
                      ? "bg-slate-100 border-slate-300 border-dashed opacity-80 hover:opacity-100" 
                      : "bg-white border-slate-200 hover:border-indigo-300";

                    return (
                      <div key={student.id} className={`p-2 rounded-xl border flex flex-col text-xs transition-all relative gap-1 ${cardBgClass} ${isMenuOpen ? 'z-50 shadow-lg ring-2 ring-indigo-200' : 'z-10 shadow-sm'}`}>
                        <div className="flex justify-between items-start w-full">
                          <div className="flex flex-col gap-0.5">
                            <div className="flex items-center gap-1.5">
                              <span className="font-bold text-slate-800 text-[12px] truncate max-w-[50px]">{student.name}</span>
                              <span className={`px-1 py-0.5 rounded text-xs font-bold border ${flowColor} whitespace-nowrap`}>
                                {flowIcon} {flowText}
                              </span>
                            </div>
                            <span className="text-xs font-bold text-slate-400 pl-0.5 mt-0.5">
                              {!timeInStr && !timeOutStr ? '시간 기록없음' : (
                                <>
                                  {timeInStr && <span>{timeInStr} 등원</span>}
                                  {timeInStr && timeOutStr && <span className="text-slate-300 mx-1">›</span>}
                                  {timeOutStr && <span className="text-emerald-600">{timeOutStr} 하원</span>}
                                </>
                              )}
                            </span>
                          </div>

                          <div className="relative inline-block shrink-0 kebab-container">
                            <button onClick={() => setActiveAttMenu(isMenuOpen ? null : student.id)} className="p-0.5 text-slate-400 hover:text-indigo-600 hover:bg-indigo-50 rounded transition-colors mt-0.5">
                              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="1.5"></circle><circle cx="12" cy="5" r="1.5"></circle><circle cx="12" cy="19" r="1.5"></circle></svg>
                            </button>
                            
                            {isMenuOpen && (
                              <div className="absolute right-0 top-6 w-28 bg-white shadow-2xl rounded-xl border border-slate-200 z-[9999] py-1 text-left">
                                <button onClick={() => { setActiveAttMenu(null); handleAttAction(student, 'LATE'); }} className="w-full text-left px-3 py-2 text-xs font-bold text-amber-600 hover:bg-slate-50 flex items-center gap-1.5">⏰ 지각 처리</button>
                                <button onClick={() => { setActiveAttMenu(null); handleAttAction(student, 'EARLY_LEAVE'); }} className="w-full text-left px-3 py-2 text-xs font-bold text-indigo-600 hover:bg-slate-50 flex items-center gap-1.5">🏃 조퇴 처리</button>
                                <button onClick={() => { setActiveAttMenu(null); handleAttAction(student, 'ABSENT'); }} className="w-full text-left px-3 py-2 text-xs font-bold text-rose-600 hover:bg-slate-50 flex items-center gap-1.5">❌ 결석 처리</button>
                                <hr className="border-slate-100 my-0.5" />
                                <button onClick={() => openManualModal(student)} className="w-full text-left px-3 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 flex items-center gap-1.5">⚙️ 수동 설정</button>
                                <button onClick={() => { setActiveAttMenu(null); handleAttAction(student, 'DELETE'); }} className="w-full text-left px-3 py-2 text-xs font-bold text-rose-500 hover:bg-slate-50 flex items-center gap-1.5">🗑️ 기록 삭제</button>
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex gap-1 mt-1 pt-1.5 border-t border-slate-200/60">
                          <button onClick={() => handleAttAction(student, 'PRESENT')} className="flex-1 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 font-bold rounded-[4px] text-xs transition-colors border border-blue-100">등원</button>
                          <button onClick={() => handleAttAction(student, 'CLINIC')} className="flex-1 py-1 bg-purple-50 hover:bg-purple-100 text-purple-700 font-bold rounded-[4px] text-xs transition-colors border border-purple-100">클리닉</button>
                          <button onClick={() => handleAttAction(student, 'GO_HOME')} className="flex-1 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 font-bold rounded-[4px] text-xs transition-colors border border-emerald-100">하원</button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              }
            </div>
          </div>

        </section>

        <section className="mt-4 grid grid-cols-1 gap-4 overflow-hidden min-h-[300px]">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col overflow-hidden h-full">
            <div className="px-6 py-4 border-b border-slate-200 flex flex-wrap justify-between items-center gap-2 bg-slate-50 shrink-0">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">
                  📬 나의 발송 대기열 (내가 작성한 문자 전용)
                  {myQueue.length > 0 && <span className="text-xs font-bold text-[#3a2929] bg-[#fef01b] px-2 py-0.5 rounded-full shadow-sm">{checkedMyQueueIds.length} / {myQueue.length}건 선택됨</span>}
                </h3>
                <span className="text-[11px] font-medium text-slate-400 hidden sm:inline">
                  * 데스크 출결 문자와 완전히 분리되어 내 문자만 안전하게 발송됩니다.
                </span>
              </div>
              {myQueue.length > 0 && (
                <div className="flex items-center gap-2.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setUncheckedMyQueueIds([])}
                    className="font-bold text-indigo-600 hover:underline"
                  >
                    전체 선택
                  </button>
                  <span className="text-slate-300">|</span>
                  <button
                    type="button"
                    onClick={() => setUncheckedMyQueueIds(myQueue.map((m: any) => String(m.queue_id)))}
                    className="font-bold text-slate-500 hover:underline"
                  >
                    전체 해제
                  </button>
                  <span className="text-slate-300">|</span>
                  <button
                    type="button"
                    disabled={checkedMyQueueIds.length === 0}
                    onClick={handleDeleteSelectedMyQueue}
                    className="font-bold text-rose-500 hover:text-rose-600 disabled:opacity-40"
                  >
                    선택 삭제
                  </button>
                </div>
              )}
            </div>
            
            <div className="flex-1 overflow-y-auto custom-scroll p-4 bg-slate-50/30">
              {myQueue.length === 0 ? (
                <div className="h-full flex flex-col items-center justify-center text-slate-400 opacity-80 min-h-[150px]">
                  <span className="text-5xl mb-3 drop-shadow-sm">📬</span>
                  <p className="font-bold text-sm">내 대기열에 보관 중인 메시지가 없습니다.</p>
                </div>
              ) : (
                <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
                  {myQueue.map((msg: any, idx: number) => {
                    const qId = String(msg.queue_id || "");
                    const isChecked = qId ? !uncheckedMyQueueIds.includes(qId) : true;
                    return (
                      <div
                        key={qId || idx}
                        onClick={() => {
                          if (!qId) return;
                          setUncheckedMyQueueIds(prev =>
                            prev.includes(qId) ? prev.filter(id => id !== qId) : [...prev, qId]
                          );
                        }}
                        className={`px-3 py-2 rounded-xl border shadow-sm flex flex-col group cursor-pointer transition-colors relative gap-1 ${
                          isChecked
                            ? "bg-white border-indigo-200 hover:border-indigo-400"
                            : "bg-slate-100/70 border-slate-200 opacity-65"
                        }`}
                      >
                        <div className="flex items-center justify-between border-b border-slate-100 pb-1.5 mb-1">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <input
                              type="checkbox"
                              checked={isChecked}
                              onChange={() => {}}
                              onClick={(e) => {
                                e.stopPropagation();
                                if (!qId) return;
                                setUncheckedMyQueueIds(prev =>
                                  prev.includes(qId) ? prev.filter(id => id !== qId) : [...prev, qId]
                                );
                              }}
                              className="w-3.5 h-3.5 accent-indigo-600 rounded cursor-pointer shrink-0"
                            />
                            <span className={`text-xs font-bold px-1.5 py-0.5 rounded shadow-sm border truncate max-w-[80px] ${getBadgeColor(msg.preview_title)}`}>{msg.preview_title}</span>
                            <div className="flex items-baseline gap-1 truncate">
                              <span className="text-[12px] font-bold text-slate-700">{msg.student_name}</span>
                              <span className="text-xs text-indigo-500 font-bold">{msg.parent_name}</span>
                            </div>
                          </div>
                          <div className="flex items-center pr-6 shrink-0">
                            <span className="text-xs font-bold text-slate-400">{msg.time_string || ''}</span>
                          </div>
                          <button onClick={async (e) => {
                             e.stopPropagation();
                             const res = await deleteQueueItem(msg.queue_id);
                             if (!res.success) alert(`삭제 실패: ${res.message}`);
                             fetchMyQueue(); 
                          }} className="w-5 h-5 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center hover:bg-rose-100 hover:text-rose-500 transition-colors opacity-0 group-hover:opacity-100 font-bold shrink-0 absolute right-2 top-2">×</button>
                        </div>
                        
                        {msg.template_id !== "KA01TP260921034958500GAtQOl600yJ" && msg.details && (
                          <div className="bg-slate-50 px-2.5 py-2 rounded-lg text-xs text-slate-600 border border-slate-100 whitespace-pre-wrap leading-relaxed max-h-[80px] overflow-y-auto custom-scroll">
                            {msg.details}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
            
            <div className="p-4 bg-white border-t border-slate-200 flex justify-end shrink-0">
              <button onClick={handleSendMyQueue} disabled={checkedMyQueueIds.length === 0 || isSendingMyQueue} className="px-6 py-2.5 bg-[#fef01b] hover:bg-[#eade16] disabled:opacity-50 disabled:bg-slate-100 disabled:text-slate-400 text-[#3a2929] text-sm font-bold rounded-xl shadow-sm transition-colors flex items-center justify-center gap-2">
                {isSendingMyQueue ? <>발송 중... <span className="animate-spin">⏳</span></> : <>🚀 선택한 {checkedMyQueueIds.length}건 발송</>}
              </button>
            </div>
          </div>
        </section>

      </div>

      <AgendaSidebar currentUser={currentUser} tenantId={tenantId} hasAccess={hasAccess} />

      {manualModalData && (
        <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/50 backdrop-blur-sm px-4">
          <div className="bg-white p-6 rounded-2xl w-full max-w-sm shadow-2xl">
            <h3 className="text-lg font-bold text-slate-800 mb-5 border-b border-slate-100 pb-3 flex items-center gap-2">⚙️ 수동 상태 설정 <span className="text-sm font-bold text-indigo-600 bg-indigo-50 px-2 py-0.5 rounded ml-auto">{manualModalData.name}</span></h3>
            
            <div className="space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1.5">위치 / 상태</label>
                <select value={manualForm.status} onChange={e => setManualForm({...manualForm, status: e.target.value})} className="border border-slate-300 p-2.5 w-full rounded-xl text-sm font-bold text-slate-700 focus:outline-none focus:border-brand bg-slate-50">
                  <option value="등원">🏫 원내체류 (등원)</option>
                  <option value="클리닉중">✍️ 클리닉중</option>
                  <option value="하원">👋 하원 완료</option>
                  <option value="결석">❌ 결석</option>
                  <option value="지각">⏰ 지각</option>
                  <option value="조퇴">🏃 조퇴</option>
                  <option value="NONE">🗑️ 미처리 (초기화)</option>
                </select>
              </div>

              {manualForm.status !== "NONE" && manualForm.status !== "결석" && (
                <div>
                  <label className="block text-xs font-bold text-slate-500 mb-1.5">등원 시간</label>
                  <input type="time" value={manualForm.checkIn} onChange={e => setManualForm({...manualForm, checkIn: e.target.value})} className="border border-slate-300 p-2 w-full rounded-xl text-sm font-bold text-slate-700 focus:outline-none focus:border-brand" />
                </div>
              )}

              {manualForm.status !== "NONE" && manualForm.status !== "결석" && (
                <div>
                  <label className="block text-xs font-bold text-slate-500 mb-1.5">종료/하원 시간</label>
                  <input type="time" value={manualForm.checkOut} onChange={e => setManualForm({...manualForm, checkOut: e.target.value})} className="border border-slate-300 p-2 w-full rounded-xl text-sm font-bold text-slate-700 focus:outline-none focus:border-brand" />
                </div>
              )}
            </div>

            <div className="flex justify-end gap-2 mt-8">
              <button onClick={() => setManualModalData(null)} className="px-5 py-2.5 bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold rounded-xl text-sm transition-colors">취소</button>
              <button onClick={handleManualSave} className="px-5 py-2.5 bg-brand hover:bg-blue-900 text-white font-bold rounded-xl text-sm shadow-md transition-colors">저장하기</button>
            </div>
          </div>
        </div>
      )}

      {isMemoModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center">
          <div className="bg-white w-full max-w-sm rounded-2xl shadow-2xl flex flex-col overflow-hidden">
            <div className="bg-brand p-4 text-white flex justify-between items-center shrink-0">
              <h2 className="font-bold text-sm">업무 공유 / 공지사항 작성</h2>
              <button onClick={() => setIsMemoModalOpen(false)} className="text-white hover:text-rose-400 text-2xl font-bold leading-none">&times;</button>
            </div>
            <div className="p-5 space-y-4">
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1.5">분류 (태그)</label>
                <select value={memoData.type} onChange={(e) => setMemoData({...memoData, type: e.target.value})} className="w-full text-sm font-bold text-slate-700 border border-slate-300 rounded-lg p-2 focus:outline-none focus:border-brand">
                  <option value="긴급공지">🚨 긴급공지</option>
                  <option value="일반공지">📢 일반공지</option>
                  <option value="학생인계">🤝 학생인계</option>
                  <option value="행정요청">📝 행정요청</option>
                </select>
              </div>
              <div>
                <label className="block text-xs font-bold text-slate-500 mb-1.5">내용 작성</label>
                <textarea value={memoData.content} onChange={(e) => setMemoData({...memoData, content: e.target.value})} rows={4} className="w-full text-sm font-medium text-slate-800 border border-slate-300 rounded-lg p-3 focus:outline-none focus:border-brand resize-none" placeholder="선생님들께 공유할 내용을 입력하세요..."></textarea>
              </div>
            </div>
            <div className="p-4 bg-slate-50 border-t border-slate-200 flex justify-end gap-2 shrink-0">
              <button onClick={() => setIsMemoModalOpen(false)} className="px-4 py-2 bg-white border border-slate-300 text-slate-600 text-xs font-bold rounded-lg hover:bg-slate-50 transition-colors shadow-sm">취소</button>
              <button onClick={async () => {
                if (!memoData.content.trim()) return alert("내용을 입력해주세요.");
                const myTenantId = localStorage.getItem("logica_tenant_id");
                if (!myTenantId) return alert("소속 지점 정보가 없습니다.");
                try {
                  await supabase.from('instructor_memo').insert({
                    instructor_id: currentUser.instId, author_name: currentUser.name,
                    memo_type: memoData.type, content: memoData.content, tenant_id: myTenantId
                  });
                  setIsMemoModalOpen(false); setMemoData({ type: "일반공지", content: "" }); fetchMemos();
                } catch (err) { alert("등록 실패"); }
              }} className="px-4 py-2 bg-brand text-white text-xs font-bold rounded-lg hover:bg-blue-900 transition-colors shadow-sm">공지 등록</button>
            </div>
          </div>
        </div>
      )}

      {isMessageModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-6xl h-[85vh] rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-[fadeIn_0.2s_ease-out]">
            
            <div className="bg-brand p-4 text-white flex justify-between items-center shrink-0">
              <h2 className="font-bold text-sm flex items-center gap-2"><span>✉️</span> 학부모 알림/과제 문자 발송 (개별 설정)</h2>
              <button onClick={() => setIsMessageModalOpen(false)} className="text-white hover:text-rose-400 text-2xl font-bold leading-none">&times;</button>
            </div>

            <div className="flex-1 flex overflow-hidden">
              
              <div className="w-1/4 bg-slate-50 border-r border-slate-200 flex flex-col h-full">
                <div className="p-4 bg-white border-b border-slate-200 shrink-0">
                  <h3 className="font-bold text-sm text-slate-800 flex items-center gap-1.5">📚 1. 최근 일지 불러오기</h3>
                  <p className="text-xs text-slate-500 mt-1">클릭하면 공통 내용과 개별 과제가 자동 입력됩니다.</p>
                </div>
                <div className="flex-1 overflow-y-auto p-3 space-y-2 custom-scroll">
                  {pastLogs.length === 0 ? (
                    <div className="text-center text-xs text-slate-400 py-10 font-bold">작성된 일지가 없습니다.</div>
                  ) : (
                    pastLogs.map(log => (
                      <div key={log.lesson_log_id} onClick={() => applyLogToForm(log)} className="bg-white p-3 rounded-xl border border-slate-200 cursor-pointer hover:border-indigo-400 hover:shadow-md transition-all group">
                        <div className="flex justify-between items-center mb-1">
                          <span className="text-xs font-bold text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-100">{log.actual_date}</span>
                        </div>
                        <p className="text-xs font-medium text-slate-600 line-clamp-3 mt-1.5 leading-snug group-hover:text-slate-800">{log.homework_desc || "내용 없음"}</p>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <div className="w-1/3 flex flex-col h-full border-r border-slate-200 bg-white">
                <div className="p-4 bg-slate-50 border-b border-slate-200 shrink-0">
                  <h3 className="font-bold text-sm text-slate-800 flex items-center gap-1.5">📢 2. 공통 발송 내용</h3>
                </div>
                <div className="flex-1 p-5 overflow-y-auto custom-scroll flex flex-col gap-4">
                  <div>
                    <label className="block text-xs font-bold text-slate-500 mb-1.5">발송 유형</label>
                    <select value={msgForm.type} onChange={e => setMsgForm({...msgForm, type: e.target.value})} className="w-full border border-slate-300 rounded-lg p-2.5 text-sm font-bold text-slate-700 bg-slate-50 focus:outline-none focus:border-brand">
                      <option value="homework">📚 과제 안내</option>
                      <option value="general">💬 일반 공지</option>
                    </select>
                  </div>

                  {msgForm.type === 'homework' && (
                    <>
                      <div>
                        <label className="block text-xs font-bold text-slate-500 mb-1.5">과제명</label>
                        <input type="text" placeholder="예: 9월 2주차 주간지" value={msgForm.title} onChange={e => setMsgForm({...msgForm, title: e.target.value})} className="w-full border border-slate-300 rounded-lg p-2.5 text-sm font-bold text-slate-700 focus:outline-none focus:border-brand" />
                      </div>
                      <div>
                        <label className="block text-xs font-bold text-slate-500 mb-1.5">제출 기한</label>
                        <input type="text" placeholder="예: 9/14(수) 22:00까지" value={msgForm.dueDate} onChange={e => setMsgForm({...msgForm, dueDate: e.target.value})} className="w-full border border-slate-300 rounded-lg p-2.5 text-sm font-bold text-slate-700 focus:outline-none focus:border-brand" />
                      </div>
                    </>
                  )}

                  <div className="flex-1 flex flex-col min-h-[150px]">
                    <label className="block text-xs font-bold text-slate-500 mb-1.5">공통 상세 내용</label>
                    <textarea placeholder="반 전체에 발송할 공통 내용을 입력하세요..." value={msgForm.details} onChange={e => setMsgForm({...msgForm, details: e.target.value})} className="w-full border border-slate-300 rounded-lg p-3 text-sm font-medium text-slate-800 flex-1 resize-none focus:outline-none focus:border-brand leading-relaxed"></textarea>
                  </div>
                </div>
              </div>

              <div className="flex-1 flex flex-col h-full bg-slate-50/50">
                <div className="p-4 bg-white border-b border-slate-200 flex justify-between items-center shrink-0">
                  <h3 className="font-bold text-sm text-slate-800 flex items-center gap-1.5">🧑‍🎓 3. 학생별 개별 설정</h3>
                  <div className="flex items-center gap-3 text-xs">
                    <button onClick={() => setMsgStudents(msgStudents.map(s => ({...s, checked: true})))} className="text-indigo-600 font-bold hover:underline">전체 선택</button>
                    <span className="text-slate-300">|</span>
                    <button onClick={() => setMsgStudents(msgStudents.map(s => ({...s, checked: false})))} className="text-slate-500 font-bold hover:underline">전체 해제</button>
                  </div>
                </div>
                
                <div className="flex-1 p-4 overflow-y-auto custom-scroll space-y-3">
                  {msgStudents.map(st => (
                    <div key={st.id} className={`flex flex-col p-3 rounded-xl border transition-all ${st.checked ? 'bg-white border-indigo-200 shadow-sm' : 'bg-slate-100 border-slate-200 opacity-60'}`}>
                      <div className="flex items-center gap-3 mb-2">
                        <input 
                          type="checkbox" 
                          checked={st.checked} 
                          onChange={(e) => setMsgStudents(prev => prev.map(s => s.id === st.id ? {...s, checked: e.target.checked} : s))}
                          className="w-4 h-4 text-brand rounded focus:ring-brand cursor-pointer"
                        />
                        <div className="flex items-baseline gap-1.5 flex-1">
                          <span className="text-[13px] font-bold text-slate-800">{st.name}</span>
                          <span className="text-xs font-bold text-slate-500">{st.primaryParentName ? String(st.primaryParentName).replace(/\(\s*\)/g, "").trim() : st.name}{st.primaryRel ? `(${st.primaryRel})` : ""}</span>
                        </div>
                      </div>
                      <div className="pl-7">
                        <input 
                          type="text" 
                          placeholder={`${st.name} 학생만을 위한 개별 과제/메시지 추가...`} 
                          value={st.individualMemo}
                          onChange={(e) => setMsgStudents(prev => prev.map(s => s.id === st.id ? {...s, individualMemo: e.target.value} : s))}
                          disabled={!st.checked}
                          className="w-full border border-slate-200 rounded-lg p-2 text-xs font-bold text-slate-700 bg-slate-50 focus:bg-white focus:outline-none focus:border-indigo-400 transition-colors disabled:bg-slate-100 disabled:cursor-not-allowed"
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
              
            </div>

            <div className="p-4 bg-slate-100 border-t border-slate-200 flex flex-wrap justify-between items-center gap-2 shrink-0">
              <span className="text-xs font-bold text-slate-500 ml-2">
                총 <span className="text-indigo-600 font-bold">{msgStudents.filter(s=>s.checked).length}</span> 명 대상 (중복 생성 자동 방지 적용)
              </span>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={msgModalAction !== null}
                  onClick={() => setIsMessageModalOpen(false)}
                  className="px-5 py-2.5 bg-white border border-slate-300 text-slate-600 text-xs font-bold rounded-xl hover:bg-slate-50 transition-colors shadow-sm disabled:opacity-50"
                >
                  취소
                </button>
                <button
                  type="button"
                  disabled={msgModalAction !== null}
                  onClick={() => submitInstructorMessages('queue')}
                  className="px-5 py-2.5 bg-slate-700 hover:bg-slate-800 text-white text-xs font-bold rounded-xl transition-colors shadow-sm flex items-center gap-1.5 disabled:opacity-50"
                >
                  {msgModalAction === 'queue' ? (
                    <>⏳ 대기열 등록 중...</>
                  ) : (
                    <>📥 내 대기열에 담아두기</>
                  )}
                </button>
                <button
                  type="button"
                  disabled={msgModalAction !== null}
                  onClick={() => submitInstructorMessages('send')}
                  className="px-6 py-2.5 bg-brand hover:bg-blue-900 text-white text-xs font-bold rounded-xl transition-colors shadow-sm flex items-center gap-1.5 disabled:opacity-50"
                >
                  {msgModalAction === 'send' ? (
                    <>⏳ 즉시 발송 중...</>
                  ) : (
                    <>🚀 바로 발송하기 ({msgStudents.filter(s=>s.checked).length}명)</>
                  )}
                </button>
              </div>
            </div>

          </div>
        </div>
      )}

      <LessonLogModal 
        isOpen={isLessonLogModalOpen} 
        onClose={() => setIsLessonLogModalOpen(false)} 
        onSuccess={() => {
           fetchClassDetails(selectedClassId);
           if (confirm("✅ 수업 일지가 성공적으로 작성되었습니다!\n\n방금 작성하신 일지 내용을 바탕으로 학부모님들께 안내/과제 문자를 발송하시겠습니까?")) {
             setIsLessonLogModalOpen(false);
             setTimeout(() => openMessageModal(), 300);
           } else {
             setIsLessonLogModalOpen(false);
           }
        }} 
        classId={selectedClassId} 
        students={students} 
      />

    </div>
  );
}