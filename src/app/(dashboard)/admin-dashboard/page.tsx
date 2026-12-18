// src/app/(dashboard)/admin-dashboard/page.tsx
"use client";

import { useEffect, useState, useRef, useMemo } from "react";
import React from "react";
import { useRouter } from "next/navigation";
import { supabase } from "@/lib/supabase";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";
import AgendaSidebar from "@/components/dashboard/AgendaSidebar";
import AttendanceControlPanel from "@/components/admin/AttendanceControlPanel";
import QuickSearchWidget from "@/components/admin/QuickSearchWidget";
import MemoCreateModal from "@/components/admin/MemoCreateModal";
import ClassDetailModal from "@/components/admin/ClassDetailModal";
import InstructorPerformance from "@/components/admin/InstructorPerformance";
import {
  sendAttendanceAlimtalk,
  sendScheduleNoticeAlimtalk,
  sendClassChangeAlimtalk,
  sendGeneralMessage,
  sendQueuedMessages,
  deleteQueueItem,
  deleteQueueItems,
  addToQueue,
  getQueueAutoSendSetting,
  setQueueAutoSendSetting,
} from "@/app/actions/alimtalk";
import {
  QueueCategory,
  parseQueueMeta,
  getDisplayStatusLabel,
  isAttendanceQueueRow,
  formatQueueDateTime,
} from "@/lib/alimtalkQueueMeta";

const unwrap = <T,>(obj: T | T[] | undefined | null): T | undefined => {
  if (Array.isArray(obj)) return obj[0];
  return obj || undefined;
};

// 학부모 표기 정리: 관계가 공란이거나 빈 괄호 '()'인 경우 괄호를 아예 쓰지 않고 이름만 반환
const formatParentDisplayName = (rawName?: string | null, rel?: string | null, studentName?: string | null): string => {
  const rawRelTrim = String(rel || "").replace(/\(\s*\)/g, "").trim();
  const validRel =
    rawRelTrim && rawRelTrim !== "-" && rawRelTrim !== "미입력" && rawRelTrim !== "학부모"
      ? rawRelTrim
      : "";
  const raw = String(rawName || "").trim();
  const cleanStu = String(studentName || "")
    .replace(/\(\s*\)/g, "")
    .replace(/\s*학부모님?\s*/g, " ")
    .trim();

  const parenMatch = raw.match(/^(.*?)\s*\(([^)]*)\)\s*$/);
  if (parenMatch) {
    const innerTrim = parenMatch[2].trim();
    const validInner =
      innerTrim && innerTrim !== "-" && innerTrim !== "미입력" && innerTrim !== "학부모"
        ? innerTrim
        : validRel;
    const cleanedPrefix = parenMatch[1]
      .replace(/\(\s*\)/g, "")
      .replace(/\s*학부모님?\s*/g, " ")
      .trim();
    const base = cleanedPrefix && cleanedPrefix !== "미입력" ? cleanedPrefix : (cleanStu || "원생");
    return validInner ? `${base}(${validInner})` : base;
  }

  const cleaned = raw
    .replace(/\(\s*\)/g, "")
    .replace(/\s*학부모님?\s*/g, " ")
    .trim();
  const base = cleaned && cleaned !== "미입력" ? cleaned : (cleanStu || "원생");
  return validRel ? `${base}(${validRel})` : base;
};

const ENDED_ENROLLMENT_STATUSES = ["수강종료", "종료", "퇴원", "취소"];
const isEndedEnrollment = (e: any): boolean => {
  if (!e) return true;
  if (ENDED_ENROLLMENT_STATUSES.includes(String(e.status || "").trim())) return true;
  if (e.end_date) return true;
  return false;
};


const getKSTDateStr = (offsetDays = 0) => {
  const kstAdjusted = new Date(Date.now() + (9 * 3600000) - (6 * 3600000) + (offsetDays * 86400000));
  return kstAdjusted.toISOString().split('T')[0];
};

const formatTimeAsKST = (isoStr: string) => {
  if (!isoStr) return "";
  const d = new Date(isoStr);
  if (isNaN(d.getTime())) return "";
  const kst = new Date(d.getTime() + (9 * 3600000));
  return `${String(kst.getUTCHours()).padStart(2, '0')}:${String(kst.getUTCMinutes()).padStart(2, '0')}`;
};

const getConsultBadgeColor = (type: string) => {
  switch(type) {
    case '퇴원상담': return 'bg-rose-50 text-rose-600 border-rose-200';
    case '신규상담': return 'bg-emerald-50 text-emerald-600 border-emerald-200';
    case '성적상담': return 'bg-violet-50 text-violet-600 border-violet-200';
    case '태도상담': return 'bg-amber-50 text-amber-600 border-amber-200';
    case '입학상담': return 'bg-amber-50 text-amber-700 border-amber-200';
    default: return 'bg-indigo-50 text-indigo-600 border-indigo-100'; 
  }
};

function RecentConsultPanel({ recentConsults }: { recentConsults: any[] }) {
  const router = useRouter();

  return (
    <div className="bg-white rounded-2xl p-5 border border-slate-200 shadow-sm flex flex-col hover:border-indigo-300 transition-colors flex-1 min-h-[250px] max-h-[300px]">
      <div className="flex justify-between items-center mb-3 shrink-0">
        <span className="text-sm font-bold text-slate-700 flex items-center gap-1.5">🗣️ 최근 상담</span>
      </div>
      <div className="flex-1 overflow-y-auto custom-scroll pr-1 flex flex-col gap-2">
        {recentConsults.length === 0 ? (
          <div className="flex h-full items-center justify-center text-xs font-bold text-slate-400">상담 기록이 없습니다.</div>
        ) : (
          recentConsults.map((consult: any, i: number) => {
            const badgeColor = getConsultBadgeColor(consult.consultation_type);
            const d = new Date(consult.created_at);
            const kst = new Date(d.getTime() + (9 * 3600000));
            const dateStr = `${kst.getUTCFullYear()}.${String(kst.getUTCMonth()+1).padStart(2,'0')}.${String(kst.getUTCDate()).padStart(2,'0')}`;
            const timeStr = `${String(kst.getUTCHours()).padStart(2, '0')}:${String(kst.getUTCMinutes()).padStart(2, '0')}`;
            
            const hasSummary = consult.parent_summary && consult.parent_summary.trim() !== "";

            return (
              <div 
                key={`consult-${i}`} 
                onClick={() => {
                  if (consult.student_id) {
                    router.push(`/student/${consult.student_id}?tab=consult`);
                  }
                }}
                className={`flex justify-between items-start gap-2 p-3 rounded-xl bg-slate-50/80 hover:bg-white border border-slate-200 hover:border-indigo-300 transition-colors shadow-sm group ${consult.student_id ? 'cursor-pointer' : ''}`}
              >
                <div className="flex flex-col gap-1.5 min-w-0 flex-1">
                  <div className="flex items-center gap-1.5 flex-wrap">
                    <span className={`text-xs font-bold px-1.5 py-0.5 rounded border ${badgeColor} whitespace-nowrap`}>
                      {consult.consultation_type || '상담'}
                    </span>
                    <div className="flex items-baseline gap-1 text-xs truncate">
                       <span className="font-bold text-indigo-700">{consult.className}</span>
                       {consult.className !== '미배정' && <span className="font-bold text-indigo-400 text-xs">({consult.classInstructor})</span>}
                       <span className="font-bold text-slate-700 ml-0.5 shrink-0">{consult.studentName} 학생</span>
                    </div>
                  </div>
                  
                  {hasSummary ? (
                    <div className="flex items-center gap-1.5 pl-0.5 mt-0.5">
                      <span className="text-xs font-bold text-indigo-500 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-100 shrink-0">주제</span>
                      <span className="text-xs font-bold text-slate-700 truncate" title={consult.parent_summary}>{consult.parent_summary}</span>
                    </div>
                  ) : (
                    <span className="text-xs font-medium text-slate-600 line-clamp-2 leading-snug pl-0.5" title={consult.content}>
                      {consult.content}
                    </span>
                  )}
                </div>

                <div className="flex flex-col items-end shrink-0 text-right gap-1 border-l border-slate-200 pl-3 py-0.5">
                  <div className="flex flex-col items-end leading-tight">
                     <span className="text-xs font-bold text-slate-500">{dateStr}</span>
                     <span className="text-xs font-bold text-slate-400">{timeStr}</span>
                  </div>
                  <span className="text-xs font-bold text-slate-600 bg-slate-100 px-1.5 py-0.5 rounded mt-0.5 border border-slate-200 whitespace-nowrap">
                    {consult.consultantName}
                  </span>
                </div>
              </div>
            )
          })
        )}
      </div>
    </div>
  );
}

export default function AdminDashboardPage() {
  const router = useRouter();

  const [isAuthorized, setIsAuthorized] = useState<boolean | null>(null);
  
  const [currentUser, setCurrentUser] = useState({ instId: "", name: "관리자", isSuperAdmin: false });
  const [tenantId, setTenantId] = useState("hq");
  const [tenantName, setTenantName] = useState("로딩중...");
  
  const [todayString, setTodayString] = useState("데이터를 불러오는 중입니다...");
  const [thisMonthStr, setThisMonthStr] = useState("");
  const [firstDayOfMonth, setFirstDayOfMonth] = useState("");
  const [todayIso, setTodayIso] = useState("");

  const [kpi, setKpi] = useState({
    totalStu: 0, newStu: 0, leftStu: 0, payRate: 0, paidAmt: 0, unpaidAmt: 0, waitingStu: 0, passedStu: 0, csCount: 0
  });

  const [allStudentsData, setAllStudentsData] = useState<any[]>([]);
  const [csRequests, setCsRequests] = useState<any[]>([]);
  const [memos, setMemos] = useState<any[]>([]);
  const [instructorsStats, setInstructorsStats] = useState<any[]>([]);
  const [classStats, setClassStats] = useState<any[]>([]);
  const [levelCounts, setLevelCounts] = useState<any>(null);
  const [admissions, setAdmissions] = useState<any[]>([]);
  const [liveFeeds, setLiveFeeds] = useState<any[]>([]);

  const [todayAgendas, setTodayAgendas] = useState<any[]>([]);
  const [recentConsults, setRecentConsults] = useState<any[]>([]);
  const [riskStudents, setRiskStudents] = useState<any[]>([]);

  const [isMemoModalOpen, setIsMemoModalOpen] = useState(false);
  const [memoData, setMemoData] = useState({ type: "일반공지", content: "" });
  
  const [isClassModalOpen, setIsClassModalOpen] = useState(false);
  const [classModalData, setClassModalData] = useState<any>({});
  const [classStudents, setClassStudents] = useState<any[]>([]);
  const [classSchedules, setClassSchedules] = useState<any[]>([]);

  const [queuedMessages, setQueuedMessages] = useState<any[]>([]);
  const [activeQueueTab, setActiveQueueTab] = useState<QueueCategory>("ATTENDANCE");
  const [uncheckedDeskQueueIds, setUncheckedDeskQueueIds] = useState<string[]>([]);
  const [checkedInstructorQueueIds, setCheckedInstructorQueueIds] = useState<string[]>([]);
  const [isSendingAlimtalk, setIsSendingAlimtalk] = useState(false);
  const [isQueueAutoSend, setIsQueueAutoSend] = useState<boolean>(false);
  const [isQueueModeSaving, setIsQueueModeSaving] = useState<boolean>(false);
  const [isAutoFlushingQueue, setIsAutoFlushingQueue] = useState<boolean>(false);
  const autoFlushLockRef = useRef<boolean>(false);
  const attemptedAutoFlushIdsRef = useRef<Set<string>>(new Set());
  const [bulkSubmitMode, setBulkSubmitMode] = useState<'queue' | 'send' | null>(null);
  const bulkSubmitLockRef = useRef<boolean>(false);
  
  const [bulkType, setBulkType] = useState('schedule');
  const [bulkTarget, setBulkTarget] = useState('all');
  const [selectedBulkStudentIds, setSelectedBulkStudentIds] = useState<string[]>([]);
  const [isBulkStudentModalOpen, setIsBulkStudentModalOpen] = useState(false);
  const [bulkStudentSearchQuery, setBulkStudentSearchQuery] = useState("");
  const [bulkStudentClassFilter, setBulkStudentClassFilter] = useState("all");
  const [previewQueueIdx, setPreviewQueueIdx] = useState<number | null>(null);
  
  const [bulkForm, setBulkForm] = useState({ 
    scheduleName: '', applyDate: '', 
    oldDate: '', newDate: '', 
    homeworkTitle: '', dueDate: '', 
    details: '' 
  });

  const [isInquiryOpen, setIsInquiryOpen] = useState(false);

  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.altKey && (e.key.toLowerCase() === 'c' || e.key === 'ㅊ')) {
        e.preventDefault(); 
        setIsInquiryOpen(prev => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  const fetchQueue = async () => {
    if (!tenantId) return;
    const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
    const { data } = await supabase
      .from('alimtalk_queue')
      .select('*')
      .eq('tenant_id', validTenantId)
      .eq('status', '대기')
      .order('created_at', { ascending: false });
      
    const raw = data || [];
    const uniqueMap = new Map();
    raw.forEach((item: any) => {
        const key = isAttendanceQueueRow(item) ? `${item.student_id}_${item.parent_phone}_ATT` : item.queue_id;
        if (!uniqueMap.has(key)) {
          const cleanedParent = formatParentDisplayName(item.parent_name, "학부모", item.student_name);
          const cleanedDesc = typeof item.preview_desc === "string"
            ? item.preview_desc.replace(/\s*학부모\s*(\([^)]+\))/g, "$1")
            : item.preview_desc;
          uniqueMap.set(key, {
            ...item,
            parent_name: cleanedParent,
            preview_desc: cleanedDesc,
            __meta: parseQueueMeta(item),
          });
        }
    });
    const nextList = Array.from(uniqueMap.values());
    setQueuedMessages(nextList);
    const validIdSet = new Set(nextList.map((m: any) => String(m.queue_id)));
    setUncheckedDeskQueueIds((prev) => prev.filter((id) => validIdSet.has(id)));
    setCheckedInstructorQueueIds((prev) => prev.filter((id) => validIdSet.has(id)));
  };

  const fetchQueueModeSetting = async () => {
    if (!tenantId) return;
    const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
    try {
      const res = await getQueueAutoSendSetting(validTenantId);
      if (res.success) {
        setIsQueueAutoSend(Boolean(res.autoSend));
      }
    } catch (err) {
      console.error("자동발송 설정 조회 실패:", err);
    }
  };

  useEffect(() => {
    if (!tenantId) return;
    fetchQueue();
    fetchQueueModeSetting();

    const unsubQueue = subscribePostgresChanges(
      { table: 'alimtalk_queue' },
      () => {
        fetchQueue();
      }
    );

    const unsubTenant = subscribePostgresChanges(
      { table: 'academy_tenant' },
      () => {
        fetchQueueModeSetting();
      }
    );

    return () => {
      unsubQueue();
      unsubTenant();
    };
  }, [tenantId]);

  useEffect(() => {
    const checkAccess = async () => {
      const role = localStorage.getItem("logica_instructor_role") || "";
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const tId = localStorage.getItem("logica_tenant_id") || "";
      
      const isGodMode = role === 'SUPER_ADMIN' || role === 'ADMIN' || 
                        pos.includes('최고관리자') || pos.includes('대장') || pos.includes('원장');
      
      if (isGodMode) {
        setIsAuthorized(true);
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

      if (!data || (!data.allowed_menus.includes("ALL") && !data.allowed_menus.includes("/admin-dashboard"))) {
        alert("⛔ 운영 대시보드(KPI/통계)에 접근할 권한이 없습니다.");
        router.replace("/home");
      } else {
        setIsAuthorized(true);
      }
    };
    checkAccess();
  }, [router]);

  useEffect(() => {
    if (isAuthorized) {
      const instId = localStorage.getItem('logica_instructor_id') || "";
      const name = localStorage.getItem('logica_instructor_name') || "관리자";
      const tId = localStorage.getItem("logica_tenant_id") || "hq"; 
      
      const role = localStorage.getItem("logica_instructor_role") || "";
      const pos = localStorage.getItem("logica_instructor_position") || "";
      const isGodMode = role === 'SUPER_ADMIN' || role === 'ADMIN' || pos.includes('최고관리자') || pos.includes('대장') || pos.includes('원장');

      setCurrentUser({ instId, name, isSuperAdmin: isGodMode });
      setTenantId(tId);

      const getTenantName = async () => {
        if (tId && tId !== 'hq') {
          const { data } = await supabase.from('academy_tenant').select('name').eq('tenant_id', tId).single();
          if (data) setTenantName(data.name);
        } else if (tId === 'hq') {
          setTenantName('본사 (HQ)');
        }
      };
      getTenantName();

      const today = new Date();
      const days = ['일', '월', '화', '수', '목', '금', '토'];
      setTodayString(`${today.getFullYear()}년 ${today.getMonth() + 1}월 ${today.getDate()}일 (${days[today.getDay()]}) 실시간 요약 지표`);
      setThisMonthStr(`${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}`);
      setTodayIso(today.toISOString().split('T')[0]);
      setFirstDayOfMonth(new Date(today.getFullYear(), today.getMonth(), 1).toISOString());
    }
  }, [isAuthorized]);

  useEffect(() => {
    if (isAuthorized && thisMonthStr && firstDayOfMonth) {
      loadDashboardData();
    }
  }, [isAuthorized, thisMonthStr, firstDayOfMonth]);

  useEffect(() => {
    if (!tenantId) return;
    const unsubFeed = subscribePostgresChanges(
      { table: 'notification_log', events: ['INSERT'] },
      () => {
        fetchLiveFeeds();
      }
    );
    return () => { unsubFeed(); };
  }, [tenantId]);

  const loadDashboardData = async () => {
    await Promise.allSettled([
      fetchKPIStudents(), fetchKPIBilling(), fetchKPIAdmission(),
      fetchCSRequests(), fetchAdmissions(), fetchLiveFeeds(),
      fetchInstructorStats(), fetchClassMonitoring(), fetchMemos(), fetchAllSearchData(),
      fetchTodayAgendas(), fetchRecentConsults(), fetchRiskStudents() 
    ]);
  };

  const fetchAllSearchData = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let query = supabase.from('student').select('student_id, name, phone, school, grade, status, parent(name, phone, relationship, name_2, phone_2, relationship_2), enrollment(status, end_date, class(class_id, name))');
    if (tId && tId !== 'hq') query = query.eq('tenant_id', tId);
    
    const { data } = await query.order('name');
    setAllStudentsData(data || []);
  };

  const fetchTodayAgendas = async () => {
    const today = getKSTDateStr();
    const nextDay = getKSTDateStr(1);
    
    try {
      const { data } = await supabase
        .from("agenda")
        .select("title, meeting_date, source")
        .gte("meeting_date", `${today}T00:00:00`)
        .lt("meeting_date", `${nextDay}T00:00:00`)
        .order("meeting_date", { ascending: true })
        .limit(10);
        
      setTodayAgendas(data || []);
    } catch(e) { console.error(e) }
  };

  const fetchRecentConsults = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    try {
      let query = supabase.from("consultation_log")
        .select(`
          student_id,
          content, 
          parent_summary, 
          created_at, 
          consultation_type, 
          instructor(name),
          student(
            name,
            enrollment(
              status,
              end_date,
              class(name, instructor(name))
            )
          )
        `)
        .order("created_at", { ascending: false })
        .limit(10);
        
      if (tId && tId !== 'hq') query = query.eq('tenant_id', tId);
      
      const { data } = await query;
      
      const mappedConsults = (data || []).map((log: any) => {
        const studentData = unwrap(log.student);
        const enrolls = Array.isArray(studentData?.enrollment) ? studentData.enrollment : (studentData?.enrollment ? [studentData.enrollment] : []);
        const validEnrolls = enrolls.filter((e: any) => !isEndedEnrollment(e));
        const activeEnroll = validEnrolls.find((e: any) => e.status === '수강중') || validEnrolls[0];
        const classObj = unwrap(activeEnroll?.class);

        return {
          ...log,
          studentName: studentData?.name || '알수없음',
          className: classObj?.name || '미배정',
          classInstructor: unwrap(classObj?.instructor)?.name || '미정',
          consultantName: unwrap(log.instructor)?.name || '시스템'
        };
      });

      setRecentConsults(mappedConsults);
    } catch(e) { console.error(e) }
  };

  const fetchRiskStudents = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let query = supabase.from('student')
      .select('student_id, name, parent(name, phone), attendance(status, attendance_date), consultation_log(created_at)')
      .eq('status', '재원');
    if (tId && tId !== 'hq') query = query.eq('tenant_id', tId);
    
    const { data } = await query;
    if (!data) return;
    
    const twoWeeksAgo = getKSTDateStr(-14);
    const oneMonthAgo = new Date(Date.now() - 30 * 86400000).getTime();
    
    const risks: any[] = [];
    data.forEach((st: any) => {
       let absentCount = 0;
       let lateCount = 0;
       st.attendance?.forEach((a: any) => {
          if (a.attendance_date >= twoWeeksAgo) {
             if (a.status === '결석') absentCount++;
             if (a.status === '지각') lateCount++;
          }
       });
       
       let lastConsultTime = 0;
       if (st.consultation_log && st.consultation_log.length > 0) {
           const logs = [...st.consultation_log].sort((x: any, y: any) => new Date(y.created_at).getTime() - new Date(x.created_at).getTime());
           lastConsultTime = new Date(logs[0].created_at).getTime();
       }
       
       const noConsult = lastConsultTime === 0 || lastConsultTime < oneMonthAgo;
       
       let reasons = [];
       if (absentCount >= 2) reasons.push(`결석 ${absentCount}회`);
       if (lateCount >= 3) reasons.push(`지각 ${lateCount}회`);
       if (noConsult) reasons.push('상담 한달 경과');
       
       if (reasons.length > 0) {
           const parentInfo = Array.isArray(st.parent) ? st.parent[0] : st.parent;
           risks.push({ id: st.student_id, name: st.name, phone: parentInfo?.phone, reasons });
       }
    });
    
    risks.sort((a: any, b: any) => b.reasons.length - a.reasons.length);
    setRiskStudents(risks.slice(0, 6)); 
  };

  const fetchKPIStudents = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let query = supabase.from('student').select('*');
    if (tId && tId !== 'hq') query = query.eq('tenant_id', tId);

    const { data } = await query;
    let enrolled = 0, newM = 0, leftM = 0;
    // 이름에 '테스트'·'선생님'이 들어간 더미 학생은 인원에서 제외 (신규·퇴원 수 포함)
    const isDummy = (name: any) => /테스트|선생님/.test(String(name || '').replace(/\s/g, ''));
    data?.forEach((s: any) => {
      if (isDummy(s.name)) return;
      if (s.status === '재원') {
        enrolled++;
        if (s.created_at >= firstDayOfMonth) newM++;
      } else if (s.status === '퇴원' || s.status === '휴원') {
        if (s.updated_at >= firstDayOfMonth) leftM++;
      }
    });
    setKpi(prev => ({ ...prev, totalStu: enrolled, newStu: newM, leftStu: leftM }));
  };

  const fetchKPIBilling = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let query = supabase.from('academy_billing').select('*').eq('billing_month', thisMonthStr);
    if (tId && tId !== 'hq') query = query.eq('tenant_id', tId);

    const { data } = await query;
    let paidAmt = 0, unpaidAmt = 0;
    data?.forEach((b: any) => {
      const amt = parseInt(b.amount) || 0;
      if (b.status === '완납') paidAmt += amt; else unpaidAmt += amt;
    });
    const totalAmt = paidAmt + unpaidAmt;
    const payRate = totalAmt > 0 ? Math.round((paidAmt / totalAmt) * 100) : 0;
    setKpi(prev => ({ ...prev, payRate, paidAmt, unpaidAmt }));
  };

  const fetchKPIAdmission = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let stuQuery = supabase.from('student').select('*').eq('status', '입학테스트');
    if (tId && tId !== 'hq') stuQuery = stuQuery.eq('tenant_id', tId);
    const { data: students } = await stuQuery;
    
    const { data: apps } = await supabase.from('admission_application').select('*').gte('created_at', firstDayOfMonth);
    const passedCount = apps?.filter((a: any) => ['합격'].includes(a.test_result || a.status || a.application_status)).length || 0;
    
    setKpi(prev => ({ ...prev, passedStu: passedCount, waitingStu: students?.length || 0 }));
  };

  const fetchCSRequests = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let query = supabase.from('parent_request_log')
      .select('*, student!inner(name, tenant_id)')
      .neq('status', '완료') 
      .order('created_at', { ascending: false })
      .limit(15);
      
    if (tId && tId !== 'hq') query = query.eq('student.tenant_id', tId);
    
    const { data } = await query;
    setCsRequests(data || []);
    setKpi(prev => ({ ...prev, csCount: data?.length || 0 }));
  };

  const fetchMemos = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    try {
      let query = supabase.from('instructor_memo')
        .select('*')
        .in('status', ['할일', '진행중'])
        .order('created_at', { ascending: false })
        .limit(20);
        
      if (tId && tId !== 'hq') query = query.eq('tenant_id', tId);
      const { data, error } = await query;
      if (error) throw error;
      setMemos(data || []);
    } catch (err) { console.error("업무 보드 로딩 에러:", err); setMemos([]); }
  };

  const fetchAdmissions = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let query = supabase.from('admission_session').select('*, admission_application(*)').gte('test_date', todayIso).order('test_date', { ascending: true }).limit(5);
    if (tId && tId !== 'hq') query = query.eq('tenant_id', tId);

    const { data } = await query;
    setAdmissions(data || []);
  };

  const fetchLiveFeeds = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    let query = supabase.from('notification_log').select('*').order('created_at', { ascending: false }).limit(40);
    if (tId && tId !== 'hq') query = query.eq('tenant_id', tId);

    const { data } = await query;
    setLiveFeeds(data || []);
  };

  const deleteNotificationLog = async (logId: string) => {
    if (!confirm("이 발송 기록을 삭제하시겠습니까?")) return;
    try {
      const { error } = await supabase.from('notification_log').delete().eq('noti_log_id', logId);
      if (error) {
        alert("삭제에 실패했습니다.");
        return;
      }
      fetchLiveFeeds();
    } catch (e) {
      alert("삭제 실패");
    }
  };

  const clearNotificationLogs = async () => {
    if (!confirm("최근 발송 내역을 모두 삭제하시겠습니까? (이 작업은 되돌릴 수 없습니다.)")) return;
    try {
      const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
      const { error } = await supabase.from('notification_log').delete().eq('tenant_id', validTenantId);
      if (error) {
        alert("전체 삭제에 실패했습니다.");
        return;
      }
      fetchLiveFeeds();
    } catch (e) {
      alert("전체 삭제 실패");
    }
  };

  const fetchInstructorStats = async () => {
    const tId = localStorage.getItem("logica_tenant_id");
    const hqTenantId = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'; 

    let instQuery = supabase.from('instructor').select('*').eq('status', '재직');
    let classQuery = supabase.from('class').select('*, class_schedule(*)').eq('status', '진행중');
    let stuQuery = supabase.from('student').select('*');
    let enrollQuery = supabase.from('enrollment').select('*');

    if (tId && tId !== 'hq') {
      instQuery = instQuery.eq('tenant_id', tId);
      classQuery = classQuery.eq('tenant_id', tId);
      stuQuery = stuQuery.eq('tenant_id', tId);
    }

    const [{ data: rawInsts }, { data: classes }, { data: students }, { data: enrolls }] = await Promise.all([
      instQuery, classQuery, stuQuery, enrollQuery
    ]);

    const getRoleRank = (pos: string) => {
      if (!pos) return 99;
      if (pos.includes('원장') && !pos.includes('부원장')) return 1; 
      if (pos.includes('부원장')) return 2;
      if (pos.includes('실장')) return 3;
      if (pos.includes('전임')) return 4; 
      if (pos.includes('파트')) return 5; 
      return 99;
    };

    const insts = (rawInsts || [])
      .filter((i: any) => i.tenant_id !== hqTenantId) 
      .filter((i: any) => {
        const pos = i.position || '';
        const role = i.role || '';
        return !(pos.includes('테스트') || pos.includes('체험') || role === 'GUEST' || pos.includes('최고관리자') || role === 'SUPER_ADMIN' || pos.includes('조교') || role === 'TA');
      })
      .sort((a: any, b: any) => {
        const rankA = getRoleRank(a.position), rankB = getRoleRank(b.position);
        if (rankA !== rankB) return rankA - rankB;
        return (b.name || '').localeCompare(a.name || '');
      });

    const stats = insts.map((inst: any) => {
      const myClasses = (classes || []).filter((c: any) => c.instructor_id === inst.instructor_id);
      const classIds = myClasses.map((c: any) => c.class_id);
      let myStudents = new Set();
      let newCnt = 0, leftCnt = 0;

      const activeEnrolls = (enrolls || []).filter((e: any) => !isEndedEnrollment(e));
      (students || []).forEach((s: any) => {
        let belongs = classIds.includes(s.class_id) || activeEnrolls.some((e: any) => e.student_id === s.student_id && classIds.includes(e.class_id));
        if (belongs) {
          if (s.status === '재원') {
            myStudents.add(s.student_id);
            if (s.created_at >= firstDayOfMonth) newCnt++;
          } else if (s.status === '퇴원' || s.status === '휴원') {
            if (s.updated_at >= firstDayOfMonth) leftCnt++;
          }
        }
      });
      return { ...inst, myClasses, studentCount: myStudents.size, newCnt, leftCnt };
    });
    setInstructorsStats(stats);
  };

  const fetchClassMonitoring = async () => {
    const tId = localStorage.getItem("logica_tenant_id");

    let classQuery = supabase.from('class').select('*, instructor(*), class_schedule(*)').eq('status', '진행중');
    let stuQuery = supabase.from('student').select('student_id, status');
    let enrollQuery = supabase.from('enrollment').select('*');

    if (tId && tId !== 'hq') {
      classQuery = classQuery.eq('tenant_id', tId);
      stuQuery = stuQuery.eq('tenant_id', tId);
    }

    const [{ data: classes }, { data: students }, { data: enrolls }] = await Promise.all([
      classQuery, stuQuery, enrollQuery
    ]);

    const activeStudentIds = new Set(
      (students || []).filter((s: any) => s.status === '재원').map((s: any) => s.student_id)
    );

    const activeEnrolls = (enrolls || []).filter((e: any) => !isEndedEnrollment(e));
    const cStats = (classes || []).map((c: any) => {
      let sCount = 0;
      activeEnrolls.forEach((e: any) => {
        if (e.class_id === c.class_id && activeStudentIds.has(e.student_id)) {
          sCount++;
        }
      });
      const capacity = c.capacity || 12;
      const vacancy = Math.max(0, capacity - sCount);
      const fillRate = Math.min(100, Math.round((sCount / capacity) * 100));
      return { ...c, sCount, capacity, vacancy, fillRate };
    }).sort((a: any, b: any) => b.vacancy - a.vacancy);
    
    let lvCounts: any = { 'Ultimate': 0, 'Master': 0, 'Apex': 0, 'Titan': 0, 'Horizon': 0, '기타': 0 };
    cStats.forEach((c: any) => {
      const lv = c.level_name || '기타';
      if (lvCounts[lv] !== undefined) lvCounts[lv] += c.sCount;
      else lvCounts['기타'] += c.sCount;
    });

    setClassStats(cStats);
    setLevelCounts(lvCounts);
  };

  const openClassModal = async (classItem: any) => {
    setClassModalData({ ...classItem, instructorName: classItem.instructor?.name || '미정' });
    const DAYS = ["월", "화", "수", "목", "금", "토", "일"];
    const schedules = DAYS.map(day => {
      const exist = (classItem.class_schedule || []).find((s: any) => s.day_of_week === day);
      return { day, checked: !!exist, start_time: exist?.start_time?.substring(0, 5) || "", end_time: exist?.end_time?.substring(0, 5) || "" };
    });
    setClassSchedules(schedules);
    setIsClassModalOpen(true);

    const { data: enrollData } = await supabase.from("enrollment").select("student_id, status, end_date").eq("class_id", classItem.class_id);
    const enrollIds = Array.from(new Set(
      (enrollData || []).filter((e: any) => !isEndedEnrollment(e)).map((e: any) => e.student_id)
    ));
    if (enrollIds.length === 0) { setClassStudents([]); return; }
    
    const { data } = await supabase.from("student").select("*, parent(name, phone), enrollment(status, end_date, class(name))").in("student_id", enrollIds);
    setClassStudents(data || []);
  };

  const saveMemo = async () => {
    if (!memoData.content.trim()) return alert("내용을 입력해주세요.");
    const myTenantId = localStorage.getItem("logica_tenant_id");
    const validTenantId = myTenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : myTenantId;

    try {
      await supabase.from('instructor_memo').insert({ 
        instructor_id: currentUser.instId, author_name: currentUser.name, 
        memo_type: memoData.type, content: memoData.content, tenant_id: validTenantId, status: '할일'
      });
      setIsMemoModalOpen(false);
      setMemoData({ type: "일반공지", content: "" });
      fetchMemos();
    } catch (err: any) { alert("등록 실패"); }
  };

  const deleteMemo = async (memoId: string) => {
    if (!confirm("이 업무를 삭제하시겠습니까?")) return;
    await supabase.from('instructor_memo').delete().eq('memo_id', memoId);
    fetchMemos();
  };

  const loadRecentLessonLogForBulk = async () => {
    let targetClassId = bulkTarget !== 'all' && bulkTarget !== 'custom' ? bulkTarget : "";
    if (!targetClassId && selectedBulkStudentIds.length > 0) {
      const firstStu = allStudentsData.find((s: any) => String(s.student_id) === String(selectedBulkStudentIds[0]));
      const activeEnrolls = (firstStu?.enrollment || []).filter((e: any) => !isEndedEnrollment(e));
      const firstCls = unwrap(activeEnrolls[0]?.class);
      if (firstCls?.class_id) targetClassId = String(firstCls.class_id);
    }

    if (!targetClassId) {
      alert("⚠️ 먼저 일지를 불러올 대상을 '특정 반' 또는 '개별 학생'으로 선택해주세요.");
      return;
    }

    try {
      const { data, error } = await supabase
        .from('daily_lesson_log')
        .select('homework_desc')
        .eq('class_id', targetClassId)
        .order('actual_date', { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (!data || !data.homework_desc) {
        alert("해당 반의 최근 작성된 수업 일지나 과제 내역이 없습니다.");
        return;
      }

      const desc = data.homework_desc;
      const hwMatch = desc.match(/\[📝 공통 과제\]\n([\s\S]*?)(?=\n\n\[🧑‍🎓 개별 과제\]|$)/);
      let hRaw = hwMatch ? hwMatch[1].trim() : "";
      
      let t = "";
      let d = "";
      let h = hRaw;

      if (!hwMatch) h = desc;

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

      setBulkForm(prev => ({
        ...prev,
        homeworkTitle: t || prev.homeworkTitle,
        dueDate: d || prev.dueDate,
        details: h.trim() || prev.details
      }));

      setBulkType('homework');
      alert("✅ 성공적으로 최근 과제 일지 내역을 불러왔습니다!");

    } catch (err) {
      console.error(err);
      alert("일지를 불러오는 중 오류가 발생했습니다.");
    }
  };

  const submitBulkMessages = async (mode: 'queue' | 'send') => {
    if (bulkSubmitLockRef.current) return;
    if (bulkType === 'schedule' && (!bulkForm.scheduleName || !bulkForm.applyDate || !bulkForm.details)) return alert('모든 항목을 입력해주세요.');
    if (bulkType === 'makeup' && (!bulkForm.oldDate || !bulkForm.newDate || !bulkForm.details)) return alert('모든 항목을 입력해주세요.');
    if (bulkType === 'homework' && (!bulkForm.homeworkTitle || !bulkForm.dueDate || !bulkForm.details)) return alert('모든 항목을 입력해주세요.');
    if (bulkType === 'general' && !bulkForm.details) return alert('발송할 자유 내용을 입력해주세요.');

    let targets = allStudentsData.filter((s: any) => s.status === '재원');
    if (selectedBulkStudentIds.length > 0) {
      const selectedSet = new Set(selectedBulkStudentIds.map(String));
      targets = allStudentsData.filter((s: any) => selectedSet.has(String(s.student_id)));
    } else if (bulkTarget !== 'all' && bulkTarget !== 'custom') {
      targets = targets.filter((s: any) => {
        const activeEnrolls = s.enrollment?.filter((e:any) => !isEndedEnrollment(e)) || [];
        return activeEnrolls.some((e:any) => unwrap(e.class)?.class_id === bulkTarget);
      });
    }

    if (targets.length === 0) return alert('발송 대상(재원생)이 없습니다.');

    const currentTimeStr = new Date().toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit', hour12: false });
    const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;

    const newMessages: any[] = [];

    targets.forEach((student: any) => {
      const pInfo = unwrap(student.parent);
      if (!pInfo) return;

      const pushTarget = (phone: string, name: string, rel: string) => {
        if (!phone || phone.includes('unassigned')) return;
        const finalName = formatParentDisplayName(name, rel, student.name);

        if (bulkType === 'schedule') {
          newMessages.push({
            tenant_id: validTenantId, student_id: student.student_id, student_name: student.name, parent_name: finalName, parent_phone: phone,
            template_id: 'KA01TP260921035109788D7zIQYMgqvp', schedule_name: bulkForm.scheduleName, apply_date: bulkForm.applyDate, details: bulkForm.details,
            preview_title: `[일정] ${bulkForm.scheduleName}`, preview_desc: `${student.name} ${finalName}`, time_string: currentTimeStr, status: '대기'
          });
        } else if (bulkType === 'makeup') {
          newMessages.push({
            tenant_id: validTenantId, student_id: student.student_id, student_name: student.name, parent_name: finalName, parent_phone: phone,
            template_id: 'KA01TP26092103514300371OMrxorSxG', old_date: bulkForm.oldDate, new_date: bulkForm.newDate, details: bulkForm.details,
            preview_title: `[보강] ${student.name}`, preview_desc: `${bulkForm.oldDate} ➡️ ${bulkForm.newDate}`, time_string: currentTimeStr, status: '대기'
          });
        } else if (bulkType === 'homework') {
          // 🌟 일반 문자의 경우, 상단에 [로지카대치본원학원] 태그 추가
          const fullDetails = `[로지카대치본원학원]\n[과제명]: ${bulkForm.homeworkTitle}\n[제출기한]: ${bulkForm.dueDate}\n\n${bulkForm.details}`;
          newMessages.push({
            tenant_id: validTenantId, student_id: student.student_id, student_name: student.name, parent_name: finalName, parent_phone: phone,
            template_id: 'GENERAL_SMS', details: fullDetails,
            preview_title: `[과제] ${bulkForm.homeworkTitle}`, preview_desc: `${student.name} ${finalName}`, time_string: currentTimeStr, status: '대기'
          });
        } else {
          // 🌟 일반 문자의 경우, 상단에 [로지카대치본원학원] 태그 추가
          const fullDetails = `[로지카대치본원학원]\n\n${bulkForm.details}`;
          newMessages.push({
            tenant_id: validTenantId, student_id: student.student_id, student_name: student.name, parent_name: finalName, parent_phone: phone,
            template_id: 'GENERAL_SMS', details: fullDetails,
            preview_title: `[일반문자]`, preview_desc: `${student.name} ${finalName}`, time_string: currentTimeStr, status: '대기'
          });
        }
      };

      pushTarget(pInfo.phone, pInfo.name, pInfo.relationship);
      pushTarget(pInfo.phone_2, pInfo.name_2, pInfo.relationship_2);
    });

    if (newMessages.length === 0) return alert('유효한 발송 연락처가 없습니다.');

    if (mode === 'send') {
      if (!confirm(`작성한 단체 알림/문자(총 ${newMessages.length}건)를 지금 바로 발송하시겠습니까?\n(출결 대기열 및 강사 대기열의 다른 문자는 발송되지 않습니다)`)) {
        return;
      }
    }

    bulkSubmitLockRef.current = true;
    setBulkSubmitMode(mode);
    try {
      const res = await addToQueue(newMessages, {
        skipAutoSend: true,
        origin: {
          category: "DESK",
          createdById: currentUser.instId || localStorage.getItem("logica_instructor_id") || "",
          createdByName: currentUser.name || localStorage.getItem("logica_instructor_name") || "데스크",
        },
      });

      if (!res.success) {
        alert(`대기열 등록 실패: ${res.message}`);
        return;
      }

      if (mode === 'send') {
        const targetIds = res.queueIds || [];
        const sendRes = await sendQueuedMessages(validTenantId, { queueIds: targetIds });
        await Promise.all([fetchQueue(), fetchLiveFeeds()]);
        if (!sendRes.success) {
          alert(`즉시 발송 중 오류가 발생했습니다.\n(문자는 [행정·공지] 대기 탭에 보관되어 있습니다)\n${sendRes.message || ""}`);
          setActiveQueueTab("DESK");
          return;
        }
        alert(`단체 메시지 즉시 발송 완료!\n(성공: ${sendRes.sent}건, 실패: ${sendRes.failed}건)`);
        setBulkForm({ scheduleName: '', applyDate: '', oldDate: '', newDate: '', homeworkTitle: '', dueDate: '', details: '' });
        return;
      }

      if (isQueueAutoSend && res.queueIds && res.queueIds.length > 0) {
        const holdIds = res.queueIds.map(String);
        holdIds.forEach((id) => attemptedAutoFlushIdsRef.current.add(id));
        setUncheckedDeskQueueIds((prev) => Array.from(new Set([...prev, ...holdIds])));
      }

      setActiveQueueTab("DESK");
      setPreviewQueueIdx(null);
      await fetchQueue();
      if (res.inserted === 0 && (res.skippedDuplicates || 0) > 0) {
        alert("이미 동일한 내용의 메시지가 대기열에 등록되어 있습니다.");
      } else if (isQueueAutoSend) {
        alert(
          `${res.inserted}건이 [행정·공지] 대기열에 보류 상태로 담겼습니다.\n(자동발송 모드 중이므로 체크 후 발송 버튼을 누를 때만 발송됩니다)`
        );
      } else if ((res.skippedDuplicates || 0) > 0) {
        alert(`${res.inserted}건이 [행정·공지] 대기열에 등록되었습니다. (중복 ${res.skippedDuplicates}건 제외)`);
      } else {
        alert(`${res.inserted}건이 [행정·공지] 대기열에 등록되었습니다.`);
      }
      setBulkForm({ scheduleName: '', applyDate: '', oldDate: '', newDate: '', homeworkTitle: '', dueDate: '', details: '' });
    } finally {
      bulkSubmitLockRef.current = false;
      setBulkSubmitMode(null);
    }
  };

  const queueByCategory = useMemo(() => {
    const attendance: any[] = [];
    const desk: any[] = [];
    const instructor: any[] = [];
    queuedMessages.forEach((msg: any) => {
      const meta = msg.__meta || parseQueueMeta(msg);
      if (meta.category === "ATTENDANCE") attendance.push(msg);
      else if (meta.category === "INSTRUCTOR") instructor.push(msg);
      else desk.push(msg);
    });
    return { ATTENDANCE: attendance, DESK: desk, INSTRUCTOR: instructor };
  }, [queuedMessages]);

  const visibleQueueMessages = queueByCategory[activeQueueTab];

  const isQueueItemChecked = (msg: any): boolean => {
    const qId = String(msg?.queue_id || "");
    if (!qId) return false;
    if (activeQueueTab === "INSTRUCTOR") {
      return checkedInstructorQueueIds.includes(qId);
    }
    return !uncheckedDeskQueueIds.includes(qId);
  };

  const toggleQueueItemChecked = (qId: string) => {
    if (!qId) return;
    if (activeQueueTab === "INSTRUCTOR") {
      setCheckedInstructorQueueIds((prev) =>
        prev.includes(qId) ? prev.filter((id) => id !== qId) : [...prev, qId]
      );
    } else {
      setUncheckedDeskQueueIds((prev) =>
        prev.includes(qId) ? prev.filter((id) => id !== qId) : [...prev, qId]
      );
    }
  };

  const selectAllInActiveTab = () => {
    const tabIds = visibleQueueMessages.map((m: any) => String(m.queue_id)).filter(Boolean);
    if (activeQueueTab === "INSTRUCTOR") {
      setCheckedInstructorQueueIds(tabIds);
    } else {
      const tabSet = new Set(tabIds);
      setUncheckedDeskQueueIds((prev) => prev.filter((id) => !tabSet.has(id)));
    }
  };

  const deselectAllInActiveTab = () => {
    const tabIds = visibleQueueMessages.map((m: any) => String(m.queue_id)).filter(Boolean);
    if (activeQueueTab === "INSTRUCTOR") {
      setCheckedInstructorQueueIds([]);
    } else {
      setUncheckedDeskQueueIds((prev) => Array.from(new Set([...prev, ...tabIds])));
    }
  };

  const selectedIdsInActiveTab = useMemo(
    () =>
      visibleQueueMessages
        .filter((m: any) => isQueueItemChecked(m))
        .map((m: any) => String(m.queue_id))
        .filter(Boolean),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [visibleQueueMessages, activeQueueTab, uncheckedDeskQueueIds, checkedInstructorQueueIds]
  );

  const tabLabelMap: Record<QueueCategory, string> = {
    ATTENDANCE: "출결 대기",
    DESK: "행정·공지 대기",
    INSTRUCTOR: "강사 대기",
  };

  // ⚡ 자동발송 모드가 켜져 있을 때 대기열로 신규 유입된 출결 항목(보류 제외)을 즉시 자동 발송하는 클라이언트 안전망
  useEffect(() => {
    if (!isQueueAutoSend || !tenantId) return;
    if (autoFlushLockRef.current || isSendingAlimtalk) return;

    const autoCandidates = queueByCategory.ATTENDANCE
      .map((m: any) => String(m.queue_id || ""))
      .filter(
        (qId) =>
          Boolean(qId) &&
          !uncheckedDeskQueueIds.includes(qId) &&
          !attemptedAutoFlushIdsRef.current.has(qId)
      );

    if (autoCandidates.length === 0) return;

    autoFlushLockRef.current = true;
    autoCandidates.forEach((id) => attemptedAutoFlushIdsRef.current.add(id));
    setIsAutoFlushingQueue(true);

    const validTenantId =
      tenantId === "hq" ? "1ff4299c-d72b-4d99-97b0-45fee08e3b73" : tenantId;

    sendQueuedMessages(validTenantId, { queueIds: autoCandidates })
      .then(async () => {
        await Promise.all([fetchQueue(), fetchLiveFeeds()]);
      })
      .catch((err) => {
        console.error("[자동발송 처리 오류]", err);
      })
      .finally(() => {
        autoFlushLockRef.current = false;
        setIsAutoFlushingQueue(false);
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isQueueAutoSend, tenantId, queueByCategory.ATTENDANCE, isSendingAlimtalk]);

  const handleToggleQueueMode = async (nextAuto: boolean) => {
    if (isQueueModeSaving || nextAuto === isQueueAutoSend) return;
    const validTenantId =
      tenantId === "hq" ? "1ff4299c-d72b-4d99-97b0-45fee08e3b73" : tenantId;

    const existingCheckedAutoTargets = [...queueByCategory.ATTENDANCE, ...queueByCategory.DESK]
      .map((m: any) => String(m.queue_id || ""))
      .filter((qId) => Boolean(qId) && !uncheckedDeskQueueIds.includes(qId));

    let flushExisting = false;
    if (nextAuto && existingCheckedAutoTargets.length > 0) {
      flushExisting = confirm(
        `⚡ [자동발송] 모드로 전환합니다.\n\n현재 대기열(출결·행정)에 선택된 ${existingCheckedAutoTargets.length}건의 메시지도 지금 바로 발송하시겠습니까?\n\n• [확인]: 기존 ${existingCheckedAutoTargets.length}건 즉시 발송 후 자동발송 시작\n• [취소]: 기존 ${existingCheckedAutoTargets.length}건은 체크 해제(보류)로 남기고 새로 들어오는 알림부터 자동 발송`
      );
      if (!flushExisting) {
        existingCheckedAutoTargets.forEach((id) => attemptedAutoFlushIdsRef.current.add(id));
        setUncheckedDeskQueueIds((prev) =>
          Array.from(new Set([...prev, ...existingCheckedAutoTargets]))
        );
      }
    }

    setIsQueueModeSaving(true);
    try {
      const res = await setQueueAutoSendSetting(validTenantId, nextAuto);
      if (!res.success) {
        alert(`발송 모드 변경 실패: ${res.message || "오류가 발생했습니다."}`);
        return;
      }

      if (nextAuto && flushExisting && existingCheckedAutoTargets.length > 0) {
        existingCheckedAutoTargets.forEach((id) => attemptedAutoFlushIdsRef.current.add(id));
        setIsAutoFlushingQueue(true);
        try {
          await sendQueuedMessages(validTenantId, { queueIds: existingCheckedAutoTargets });
          await Promise.all([fetchQueue(), fetchLiveFeeds()]);
        } finally {
          setIsAutoFlushingQueue(false);
        }
      }

      setIsQueueAutoSend(nextAuto);
    } finally {
      setIsQueueModeSaving(false);
    }
  };

  const handleSendQueuedMessages = async () => {
    if (selectedIdsInActiveTab.length === 0) {
      alert("발송할 항목을 체크박스로 1건 이상 선택해주세요.");
      return;
    }
    const tabName = tabLabelMap[activeQueueTab];
    const extraNotice =
      activeQueueTab === "INSTRUCTOR"
        ? "\n\n※ 강사님이 작성해 둔 대기열입니다. 강사님 대신 지금 발송하시겠습니까?"
        : "\n(체크 해제한 항목과 다른 탭의 문자는 삭제되지 않고 그대로 보존됩니다)";
    if (!confirm(`[${tabName}] 탭에서 선택한 ${selectedIdsInActiveTab.length}건만 발송하시겠습니까?${extraNotice}`)) return;

    setIsSendingAlimtalk(true);
    try {
      const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
      const res = await sendQueuedMessages(validTenantId, { queueIds: selectedIdsInActiveTab });
      await fetchQueue();

      if (!res.success) {
        alert(`발송 중 오류가 발생했습니다.\n${res.message || ""}`);
        return;
      }
      alert(`[${tabName}] 선택 발송 완료!\n(성공: ${res.sent}건, 실패: ${res.failed}건)`);
    } finally {
      setIsSendingAlimtalk(false);
    }
  };

  const handleDeleteSelectedInActiveTab = async () => {
    if (selectedIdsInActiveTab.length === 0) return;
    const tabName = tabLabelMap[activeQueueTab];
    const warn =
      activeQueueTab === "INSTRUCTOR"
        ? `\n⚠️ 주의: 강사님이 작성해 둔 과제/안내 문자가 삭제됩니다. 정말 삭제하시겠습니까?`
        : `\n(다른 탭이나 체크하지 않은 문자는 그대로 유지됩니다)`;
    if (!confirm(`[${tabName}] 탭에서 선택한 ${selectedIdsInActiveTab.length}건을 삭제하시겠습니까?${warn}`)) return;

    const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
    const res = await deleteQueueItems(validTenantId, selectedIdsInActiveTab);
    if (!res.success) alert(`삭제 실패: ${res.message}`);
    setPreviewQueueIdx(null);
    await fetchQueue();
  };

  const getBadgeColor = (title: string) => {
    if (!title) return 'bg-transparent text-transparent border-transparent';
    if (title.includes('출석') || title.includes('등원') || title.includes('원내체류')) return 'bg-blue-50 text-blue-700 border-blue-200';
    if (title.includes('하원') || title.includes('조퇴')) return 'bg-emerald-50 text-emerald-700 border-emerald-200';
    if (title.includes('지각')) return 'bg-amber-50 text-amber-600 border-amber-100';
    if (title.includes('결석')) return 'bg-rose-50 text-rose-500 border-rose-100';
    if (title.includes('일정')) return 'bg-indigo-50 text-indigo-600 border-indigo-100';
    if (title.includes('보강')) return 'bg-purple-50 text-purple-600 border-purple-100';
    if (title.includes('과제')) return 'bg-cyan-50 text-cyan-600 border-cyan-200'; 
    if (title.includes('일반문자')) return 'bg-slate-100 text-slate-600 border-slate-300';
    return 'bg-slate-100 text-slate-600 border-slate-200';
  };

  if (isAuthorized === null) return <div className="p-10 text-center font-bold text-slate-400">보안 권한 확인 중...</div>;
  if (isAuthorized === false) return null; 

  return (
    <div className="flex w-full h-full bg-slate-50 overflow-hidden font-pretendard">
      
      <div className="flex-1 flex flex-col h-full overflow-y-auto custom-scroll relative z-0 -mx-8 -mt-4">
        <header className="bg-gradient-to-br from-[#0f172a] to-[#1e1b4b] text-white pt-8 pb-20 px-8 shrink-0 relative z-0">
          <div className="absolute inset-0 opacity-10 bg-[url('https://www.transparenttextures.com/patterns/cubes.png')]"></div>
          <div className="relative z-10 flex justify-between items-center ml-6">
            <div>
              <h1 className="text-3xl font-bold tracking-tight font-lexend flex items-center gap-3">
                <span>LOGICA 학원 통합 관리</span>
                <span className="bg-blue-500/30 text-blue-100 text-[15px] px-3 py-1 rounded-lg font-bold border border-blue-400/30 font-pretendard shadow-sm flex items-center">🏢 {tenantName}</span>
                <button onClick={() => router.push('/supervisor')} className="shrink-0 ml-3 bg-gradient-to-r from-indigo-500 to-blue-600 hover:from-indigo-600 hover:to-blue-700 text-white border border-indigo-400/50 px-4 py-1.5 rounded-xl text-sm font-bold shadow-md transition-all flex items-center gap-1.5">
                  <span className="text-lg">📡</span> 클리닉 관제탑
                </button>
              </h1>
              <p className="text-slate-300 text-sm mt-2 font-medium tracking-tight">{todayString}</p>
            </div>
          </div>
        </header>

        <main className="flex-1 overflow-visible px-8 pb-10 -mt-14 relative z-10 bg-transparent">
          
          {/* 전체 16칸 그리드 시스템 */}
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-[repeat(16,minmax(0,1fr))] gap-6 mb-6 px-6 sticky top-4 z-[50]">
            
            {/* 1. 핵심 지표 박스 (잘림 현상 해결: 내부 여백 및 간격 최적화) */}
            <div className="xl:col-span-2 col-span-1 bg-white rounded-2xl p-4 border border-slate-200/80 shadow-[0_8px_30px_rgba(0,0,0,0.06)] relative overflow-hidden flex flex-col justify-between h-64">
              <div className="absolute right-[-10px] top-[-10px] w-32 h-32 bg-slate-50 rounded-full opacity-50 pointer-events-none"></div>
              
              {/* 전체 재원생 섹션 */}
              <div className="flex-1 flex flex-col justify-center border-b border-slate-100 pb-2 cursor-pointer group relative z-10" onClick={() => router.push('/student')}>
                 <span className="text-xs font-bold text-slate-500 mb-0.5">전체 재원생</span>
                 
                 <div className="flex items-baseline gap-1 mb-1.5">
                   <span className="text-3xl font-bold text-brand group-hover:text-blue-600 transition-colors leading-none tracking-tight">{kpi.totalStu}</span>
                   <span className="text-xs font-bold text-slate-400">명</span>
                 </div>
                 
                 <div className="flex gap-1 flex-wrap">
                   <span className="text-[11px] font-bold text-emerald-600 bg-emerald-50 px-1.5 py-0.5 rounded border border-emerald-100 shadow-sm">
                     신규 +{kpi.newStu}
                   </span>
                   <span className="text-[11px] font-bold text-rose-500 bg-rose-50 px-1.5 py-0.5 rounded border border-rose-100 shadow-sm">
                     퇴원 {kpi.leftStu > 0 ? `-${kpi.leftStu}` : '0'}
                   </span>
                 </div>
              </div>

              {/* 입학 대기생 섹션 */}
              <div className="flex-1 flex flex-col justify-center pt-2 cursor-pointer group relative z-10" onClick={() => router.push('/admission')}>
                 <span className="text-xs font-bold text-slate-500 mb-0.5">입학 대기생</span>
                 
                 <div className="flex items-baseline gap-1 mb-1.5">
                   <span className="text-2xl font-bold text-amber-500 group-hover:text-amber-400 transition-colors leading-none tracking-tight">{kpi.waitingStu}</span>
                   <span className="text-xs font-bold text-slate-400">명</span>
                 </div>
                 
                 <div className="flex gap-1 flex-wrap">
                   <span className="text-[11px] font-bold text-amber-600 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200 shadow-sm">
                     이번 달 승인 {kpi.passedStu}명
                   </span>
                 </div>
              </div>
            </div>

            {/* 2. 유선 문의 대장 (기존 2칸 유지) */}
            <div 
              onClick={() => setIsInquiryOpen(true)}
              className="xl:col-span-2 col-span-1 bg-white rounded-2xl p-5 border border-slate-200 shadow-sm hover:border-indigo-300 hover:shadow-md transition-all cursor-pointer h-64 flex flex-col items-center justify-center group relative overflow-hidden"
            >
              <div className="w-16 h-16 bg-slate-50 rounded-full flex items-center justify-center mb-4 group-hover:scale-110 group-hover:bg-indigo-50 transition-all border border-slate-100 group-hover:border-indigo-100 shadow-sm">
                 <span className="text-3xl grayscale group-hover:grayscale-0 transition-all duration-300">📞</span>
              </div>
              <span className="font-bold text-[14px] text-slate-700 mb-2">유선 문의 대장</span>
              <span className="text-xs font-bold text-slate-400 bg-slate-100 px-2.5 py-1 rounded-md border border-slate-200 group-hover:text-indigo-600 group-hover:bg-indigo-100 transition-colors shadow-sm">단축키: Alt + C</span>
            </div>

            {/* 3. 통합 원생 검색기 (공간을 5칸에서 6칸으로 다시 확장) */}
            <div className="xl:col-span-6 md:col-span-2 col-span-1 h-64 w-full [&>*]:h-full [&>*]:w-full">
              <QuickSearchWidget allStudentsData={allStudentsData} />
            </div>

            {/* 4. 학부모 요청 (기존 3칸 유지) */}
            <div onClick={() => router.push('/cs')} className="xl:col-span-3 col-span-1 bg-white rounded-2xl p-5 border border-rose-100 shadow-[0_8px_30px_rgba(0,0,0,0.06)] relative overflow-hidden hover:border-rose-400 transition-colors cursor-pointer h-64 flex flex-col">
              <div className="absolute left-0 top-0 w-1.5 h-full bg-rose-500"></div>
              <div className="flex justify-between items-center mb-3 pl-1 shrink-0 relative z-10">
                <span className="text-sm font-bold text-slate-700 flex items-center gap-1">🚨 학부모 요청</span>
                <span className="bg-rose-100 text-rose-600 text-xs font-bold px-1.5 py-0.5 rounded border border-rose-200 shadow-sm">{kpi.csCount}건 미결</span>
              </div>
              <div className="flex-1 flex flex-col gap-2 overflow-y-auto custom-scroll pr-1 relative z-10 min-h-0">
                {csRequests.length === 0 ? <div className="text-center py-6 text-slate-400 font-bold text-xs mt-4">미처리 요청이 없습니다. 🎉</div> : 
                  csRequests.map((r: any) => {
                    const isProcessing = r.status === '처리중';
                    return (
                      <div key={r.request_id} className="shrink-0 flex items-center gap-1.5 text-xs font-bold text-slate-600 bg-rose-50 p-2 rounded border border-rose-100 shadow-sm">
                        <span className={`px-1 py-0.5 rounded text-xs shrink-0 ${isProcessing ? 'bg-amber-100 text-amber-700 border border-amber-200' : 'bg-rose-200 text-rose-700 border border-rose-300'}`}>
                          {isProcessing ? '처리중' : '대기'}
                        </span>
                        <span className="truncate flex-1"><span className="text-rose-600 mr-1">{r.student?.name || '알수없음'}:</span>{r.reason}</span>
                      </div>
                    );
                  })
                }
              </div>
            </div>

            {/* 5. 업무 공유 보드 (기존 3칸 유지) */}
            <div className="xl:col-span-3 col-span-1 bg-white rounded-2xl p-5 border border-purple-100 shadow-[0_8px_30px_rgba(0,0,0,0.06)] relative overflow-hidden hover:border-purple-300 transition-colors cursor-pointer h-64 flex flex-col" onClick={() => router.push('/task')}>
              <div className="flex justify-between items-center mb-2 shrink-0 relative z-10">
                <span className="text-sm font-bold text-slate-700 flex items-center gap-1">📌 업무 공유 보드</span>
                <button onClick={(e) => { e.stopPropagation(); setIsMemoModalOpen(true); }} className="text-xs bg-blue-50 text-blue-600 hover:bg-blue-100 px-2 py-1.5 rounded font-bold transition-colors border border-blue-200 shadow-sm">+ 작성</button>
              </div>
              <div className="flex-1 flex flex-col gap-2.5 overflow-y-auto custom-scroll pr-1 relative z-10 min-h-0">
                {memos.length === 0 ? <div className="text-center py-6 text-slate-400 font-bold text-xs mt-4">진행 중인 업무가 없습니다.</div> :
                  memos.map((m: any) => {
                    let typeColor = 'text-slate-600 bg-slate-100 border-slate-200'; 
                    if (m.memo_type === '긴급공지') typeColor = 'text-rose-600 bg-rose-100 border-rose-200';
                    else if (m.memo_type === '학생인계') typeColor = 'text-blue-600 bg-blue-100 border-blue-200';
                    else if (m.memo_type === '일반공지') typeColor = 'text-emerald-600 bg-emerald-100 border-emerald-200';
                    return (
                      <div key={m.memo_id} className="shrink-0 flex flex-col border-b border-slate-100 pb-2 mb-1 last:border-0 hover:bg-slate-50/50 p-1 rounded transition-colors group">
                        <div className="flex items-center justify-between mb-1">
                          <div className="flex items-center gap-1">
                            <span className={`text-xs font-bold ${typeColor} px-1.5 py-0.5 rounded border`}>{m.memo_type}</span>
                            {m.status === '진행중' && <span className="text-xs font-bold bg-amber-100 text-amber-600 px-1.5 py-0.5 rounded border border-amber-200">진행중</span>}
                          </div>
                          <div className="flex items-center">
                            <span className="text-xs font-bold text-slate-400">{m.author_name}</span>
                            {String(m.instructor_id) === currentUser.instId && <button onClick={(e) => { e.stopPropagation(); deleteMemo(m.memo_id); }} className="opacity-0 group-hover:opacity-100 text-slate-300 hover:text-rose-500 font-bold ml-2">×</button>}
                          </div>
                        </div>
                        <span className="text-xs font-bold text-slate-700 leading-snug whitespace-pre-wrap">{m.content}</span>
                      </div>
                    );
                  })
                }
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 mb-6">
            
            <div className="lg:col-span-1 bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col overflow-hidden h-[520px]">
              <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center bg-slate-50 shrink-0">
                <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">📝 단체 알림톡 / 문자 작성</h3>
                {bulkType === 'homework' && (
                  <button 
                    onClick={loadRecentLessonLogForBulk}
                    className="text-xs font-bold text-indigo-600 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-2.5 py-1.5 rounded-lg shadow-sm transition-colors flex items-center gap-1"
                  >
                    <span>📚</span> 최근 일지 불러오기
                  </button>
                )}
              </div>
              <div className="flex-1 overflow-y-auto custom-scroll p-5 flex flex-col gap-3">
                
                <div className="flex items-center gap-2">
                  <select
                    value={selectedBulkStudentIds.length > 0 ? "custom" : bulkTarget}
                    onChange={(e) => {
                      const val = e.target.value;
                      if (val === "custom") return;
                      setSelectedBulkStudentIds([]);
                      setBulkTarget(val);
                    }}
                    className="flex-1 min-w-0 border border-slate-300 rounded-lg p-2 text-xs font-bold text-slate-700 bg-slate-50/50 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                  >
                    <option value="all">전체 재원생 대상</option>
                    {classStats.map((c: any) => (
                      <option key={c.class_id} value={c.class_id}>
                        [특정 반] {c.name}
                      </option>
                    ))}
                    {selectedBulkStudentIds.length > 0 && (
                      <option value="custom">🎯 개별 학생 선택됨 ({selectedBulkStudentIds.length}명)</option>
                    )}
                  </select>
                  <button
                    type="button"
                    onClick={() => {
                      if (bulkTarget !== "all" && bulkTarget !== "custom" && selectedBulkStudentIds.length === 0) {
                        setBulkStudentClassFilter(bulkTarget);
                      }
                      setIsBulkStudentModalOpen(true);
                    }}
                    className={`shrink-0 px-3 py-2 rounded-lg text-xs font-bold border shadow-sm transition-colors flex items-center gap-1 ${
                      selectedBulkStudentIds.length > 0
                        ? "bg-indigo-600 text-white border-indigo-600 hover:bg-indigo-700"
                        : "bg-white text-indigo-600 border-indigo-200 hover:bg-indigo-50"
                    }`}
                  >
                    <span>🔍</span>
                    <span>
                      {selectedBulkStudentIds.length > 0
                        ? `학생 선택(${selectedBulkStudentIds.length}명)`
                        : "학생 검색/선택"}
                    </span>
                  </button>
                </div>

                {selectedBulkStudentIds.length > 0 && (
                  <div className="bg-indigo-50/70 border border-indigo-200 rounded-lg p-2 flex flex-wrap items-center gap-1.5 max-h-20 overflow-y-auto custom-scroll">
                    <span className="text-[11px] font-bold text-indigo-700 mr-1">발송 대상:</span>
                    {selectedBulkStudentIds.map((sid) => {
                      const stu = allStudentsData.find((s: any) => String(s.student_id) === String(sid));
                      if (!stu) return null;
                      return (
                        <span
                          key={sid}
                          className="inline-flex items-center gap-1 bg-white text-slate-700 border border-indigo-200 rounded-md px-2 py-0.5 text-[11px] font-bold shadow-sm"
                        >
                          {stu.name}
                          <button
                            type="button"
                            onClick={() =>
                              setSelectedBulkStudentIds((prev) => prev.filter((id) => id !== String(sid)))
                            }
                            className="text-slate-400 hover:text-rose-500 font-bold ml-0.5"
                          >
                            ×
                          </button>
                        </span>
                      );
                    })}
                    <button
                      type="button"
                      onClick={() => setSelectedBulkStudentIds([])}
                      className="ml-auto text-[11px] font-bold text-rose-500 hover:underline px-1"
                    >
                      전체해제
                    </button>
                  </div>
                )}

                <select value={bulkType} onChange={e => { setBulkType(e.target.value); setBulkForm({ scheduleName: '', applyDate: '', oldDate: '', newDate: '', homeworkTitle: '', dueDate: '', details: '' }); }} className="w-full border border-slate-300 rounded-lg p-2 text-xs font-bold text-slate-700 bg-white shadow-sm focus:border-indigo-500 focus:outline-none">
                  <option value="schedule">📅 학사일정 (개강/휴원) 안내</option>
                  <option value="makeup">⏰ 시간표 변경 및 보강 안내</option>
                  <option value="homework">📚 과제 및 학습 안내 (일반 문자)</option>
                  <option value="general">💬 자유 내용 (일반 SMS/LMS 발송)</option>
                </select>

                <div className="flex-1 flex flex-col gap-2 mt-2 h-full">
                  {bulkType === 'general' ? (
                    <textarea placeholder="학부모님들께 발송할 자유 내용을 입력하세요... (카카오톡 미가입자에게도 SMS로 발송됩니다)" value={bulkForm.details} onChange={e=>setBulkForm({...bulkForm, details: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 flex-1 resize-none min-h-[100px] h-full focus:border-indigo-500 focus:outline-none placeholder:font-normal leading-relaxed"></textarea>
                  ) : bulkType === 'homework' ? (
                    <>
                      <input type="text" placeholder="과제명 (예: 9월 2주차 주간지)" value={bulkForm.homeworkTitle} onChange={e=>setBulkForm({...bulkForm, homeworkTitle: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 focus:border-indigo-500 focus:outline-none placeholder:font-normal" />
                      <input type="text" placeholder="제출 기한 (예: 9/14(수) 22:00까지)" value={bulkForm.dueDate} onChange={e=>setBulkForm({...bulkForm, dueDate: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 focus:border-indigo-500 focus:outline-none placeholder:font-normal" />
                      <textarea placeholder="과제 상세 내용 및 제출 방법..." value={bulkForm.details} onChange={e=>setBulkForm({...bulkForm, details: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 flex-1 resize-none min-h-[60px] h-full focus:border-indigo-500 focus:outline-none placeholder:font-normal"></textarea>
                    </>
                  ) : bulkType === 'schedule' ? (
                    <>
                      <input type="text" placeholder="일정 구분 (예: 11월 대개강, 중간고사 휴원)" value={bulkForm.scheduleName} onChange={e=>setBulkForm({...bulkForm, scheduleName: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 focus:border-indigo-500 focus:outline-none placeholder:font-normal" />
                      <input type="text" placeholder="적용 일시 (예: 10월 3일 월요일)" value={bulkForm.applyDate} onChange={e=>setBulkForm({...bulkForm, applyDate: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 focus:border-indigo-500 focus:outline-none placeholder:font-normal" />
                      <textarea placeholder="상세 안내 내용..." value={bulkForm.details} onChange={e=>setBulkForm({...bulkForm, details: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 flex-1 resize-none min-h-[60px] h-full focus:border-indigo-500 focus:outline-none placeholder:font-normal"></textarea>
                    </>
                  ) : (
                    <>
                      <input type="text" placeholder="기존 일시 (예: 10/3 14:00)" value={bulkForm.oldDate} onChange={e=>setBulkForm({...bulkForm, oldDate: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 focus:border-indigo-500 focus:outline-none placeholder:font-normal" />
                      <input type="text" placeholder="변경 일시 (예: 10/4 16:00)" value={bulkForm.newDate} onChange={e=>setBulkForm({...bulkForm, newDate: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 focus:border-indigo-500 focus:outline-none placeholder:font-normal" />
                      <textarea placeholder="상세 안내 내용..." value={bulkForm.details} onChange={e=>setBulkForm({...bulkForm, details: e.target.value})} className="border border-slate-300 p-2 rounded-lg text-xs font-bold text-slate-800 flex-1 resize-none min-h-[60px] h-full focus:border-indigo-500 focus:outline-none placeholder:font-normal"></textarea>
                    </>
                  )}
                </div>
                <div className="grid grid-cols-2 gap-2 mt-2">
                  <button
                    type="button"
                    disabled={bulkSubmitMode !== null}
                    onClick={() => submitBulkMessages('queue')}
                    className="py-2.5 bg-slate-800 text-white font-bold text-xs rounded-xl shadow-sm hover:bg-slate-900 transition-colors disabled:opacity-50"
                  >
                    {bulkSubmitMode === 'queue'
                      ? "⏳ 대기열 등록 중..."
                      : isQueueAutoSend
                      ? "📥 대기열에 보류 담기"
                      : "📥 대기열에 담기"}
                  </button>
                  <button
                    type="button"
                    disabled={bulkSubmitMode !== null}
                    onClick={() => submitBulkMessages('send')}
                    className="py-2.5 bg-brand text-white font-bold text-xs rounded-xl shadow-sm hover:bg-blue-900 transition-colors disabled:opacity-50"
                  >
                    {bulkSubmitMode === 'send' ? "⏳ 즉시 발송 중..." : "🚀 바로 발송하기"}
                  </button>
                </div>
              </div>
            </div>

            <div className="lg:col-span-1 bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col overflow-hidden h-[520px]">
              <div className="px-4 pt-3.5 pb-2.5 border-b border-slate-200 flex flex-col gap-2 bg-slate-50 shrink-0">
                <div className="flex justify-between items-center gap-2">
                  <h3 className="text-sm font-bold text-slate-800 flex items-center gap-1.5 min-w-0">
                    <span className="whitespace-nowrap">💬 발송 대기열</span>
                    {isAutoFlushingQueue ? (
                      <span className="text-[10.5px] font-extrabold text-emerald-700 bg-emerald-100 border border-emerald-200 px-2 py-0.5 rounded-full whitespace-nowrap animate-pulse">
                        ⚡ 자동발송 중...
                      </span>
                    ) : (
                      visibleQueueMessages.length > 0 && (
                        <span className="text-[11px] font-bold text-[#3a2929] bg-[#fef01b] px-2 py-0.5 rounded-full shadow-sm whitespace-nowrap">
                          {selectedIdsInActiveTab.length}/{visibleQueueMessages.length}건
                        </span>
                      )
                    )}
                  </h3>

                  <div className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
                    {visibleQueueMessages.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setPreviewQueueIdx(0)}
                        className="text-[11px] text-indigo-600 bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 px-2 py-1 rounded-lg font-bold transition-colors shadow-sm whitespace-nowrap"
                      >
                        🔍 미리보기
                      </button>
                    )}

                    {/* 우상단 자동발송 / 수동발송 토글 */}
                    <div
                      role="group"
                      aria-label="발송 대기열 자동발송 수동발송 전환"
                      className="inline-flex items-center bg-slate-200/80 p-0.5 rounded-lg border border-slate-300/70 shadow-inner whitespace-nowrap"
                    >
                      <button
                        type="button"
                        disabled={isQueueModeSaving}
                        onClick={() => handleToggleQueueMode(false)}
                        title="메시지를 대기열에 모아두고 확인 후 직접 발송합니다"
                        className={`px-2 py-1 rounded-md text-[11px] font-extrabold transition-all whitespace-nowrap ${
                          !isQueueAutoSend
                            ? "bg-white text-slate-800 shadow-sm"
                            : "text-slate-500 hover:text-slate-700"
                        } disabled:opacity-60`}
                      >
                        수동발송
                      </button>
                      <button
                        type="button"
                        disabled={isQueueModeSaving}
                        onClick={() => handleToggleQueueMode(true)}
                        title="키오스크·패드·출결 패널 알림을 대기 없이 즉시 자동 발송합니다 (강사 개인 대기 제외)"
                        className={`px-2 py-1 rounded-md text-[11px] font-extrabold transition-all inline-flex items-center gap-1 whitespace-nowrap ${
                          isQueueAutoSend
                            ? "bg-emerald-600 text-white shadow-sm"
                            : "text-slate-500 hover:text-slate-700"
                        } disabled:opacity-60`}
                      >
                        {isQueueAutoSend && (
                          <span className="relative flex h-1.5 w-1.5">
                            <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-200 opacity-80"></span>
                            <span className="relative inline-flex rounded-full h-1.5 w-1.5 bg-white"></span>
                          </span>
                        )}
                        <span>자동발송</span>
                      </button>
                    </div>
                  </div>
                </div>

                {/* 3분할 탭: 출결 / 행정·공지 / 강사 대기 */}
                <div className="grid grid-cols-3 gap-1 bg-slate-200/70 p-1 rounded-xl">
                  {(
                    [
                      { key: "ATTENDANCE" as QueueCategory, label: "🏫 출결", count: queueByCategory.ATTENDANCE.length },
                      { key: "DESK" as QueueCategory, label: "📢 행정·공지", count: queueByCategory.DESK.length },
                      { key: "INSTRUCTOR" as QueueCategory, label: "👩‍🏫 강사 대기", count: queueByCategory.INSTRUCTOR.length },
                    ]
                  ).map((tab) => {
                    const isActive = activeQueueTab === tab.key;
                    return (
                      <button
                        key={tab.key}
                        type="button"
                        onClick={() => {
                          setActiveQueueTab(tab.key);
                          setPreviewQueueIdx(null);
                        }}
                        className={`py-1.5 px-1.5 rounded-lg text-[11px] font-bold transition-all flex items-center justify-center gap-1 ${
                          isActive
                            ? "bg-white text-slate-900 shadow-sm"
                            : "text-slate-500 hover:text-slate-800"
                        }`}
                      >
                        <span className="truncate">{tab.label}</span>
                        <span
                          className={`px-1.5 py-0.2 rounded-full text-[10px] font-extrabold ${
                            tab.count > 0
                              ? isActive
                                ? "bg-indigo-600 text-white"
                                : "bg-slate-300 text-slate-700"
                              : "bg-slate-100 text-slate-400"
                          }`}
                        >
                          {tab.count}
                        </span>
                      </button>
                    );
                  })}
                </div>

                {isQueueAutoSend && (
                  <div
                    className={`flex items-center justify-between gap-2 px-2.5 py-1.5 rounded-lg border text-[11px] font-bold ${
                      activeQueueTab === "INSTRUCTOR"
                        ? "bg-violet-50/80 border-violet-200 text-violet-700"
                        : "bg-emerald-50/90 border-emerald-200 text-emerald-800"
                    }`}
                  >
                    <span className="truncate">
                      {activeQueueTab === "INSTRUCTOR"
                        ? "👩‍🏫 강사 대기는 자동발송에서 제외되어 강사님이 직접 발송합니다."
                        : "⚡ 자동발송 ON — 키오스크·출결 알림이 대기 없이 즉시 발송됩니다."}
                    </span>
                    <span className="text-[10px] font-extrabold opacity-80 whitespace-nowrap shrink-0">
                      실시간 작동중
                    </span>
                  </div>
                )}

                {visibleQueueMessages.length > 0 && (
                  <div className="flex items-center justify-between text-[11px] pt-0.5 px-0.5">
                    <span className="text-slate-500 font-medium truncate">
                      {activeQueueTab === "INSTRUCTOR"
                        ? "💡 강사님 전용 대기열 (확인용 · 필요시만 체크 후 대리 발송)"
                        : isQueueAutoSend
                        ? "💡 보류된 항목입니다 · 체크 후 하단 버튼을 누르면 즉시 발송됩니다"
                        : "💡 보류할 항목은 삭제 대신 체크만 해제하세요"}
                    </span>
                    <div className="flex items-center gap-2 shrink-0 ml-2">
                      <button
                        type="button"
                        onClick={selectAllInActiveTab}
                        className="font-bold text-indigo-600 hover:underline"
                      >
                        전체선택
                      </button>
                      <button
                        type="button"
                        onClick={deselectAllInActiveTab}
                        className="font-bold text-slate-500 hover:underline"
                      >
                        해제
                      </button>
                      <button
                        type="button"
                        disabled={selectedIdsInActiveTab.length === 0}
                        onClick={handleDeleteSelectedInActiveTab}
                        className="font-bold text-rose-500 hover:text-rose-600 disabled:opacity-40"
                      >
                        선택삭제
                      </button>
                    </div>
                  </div>
                )}
              </div>
              
              <div className="flex-1 overflow-y-auto custom-scroll p-3 bg-slate-50/50">
                {visibleQueueMessages.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center text-slate-400 opacity-90">
                    <span className="text-5xl mb-3 drop-shadow-sm">
                      {isQueueAutoSend && activeQueueTab !== "INSTRUCTOR" ? "⚡" : "📬"}
                    </span>
                    <p
                      className={`font-bold text-sm ${
                        isQueueAutoSend && activeQueueTab !== "INSTRUCTOR"
                          ? "text-emerald-700"
                          : "text-slate-400"
                      }`}
                    >
                      {isQueueAutoSend && activeQueueTab !== "INSTRUCTOR"
                        ? `[${tabLabelMap[activeQueueTab]}] 자동발송 모드가 켜져 있습니다.`
                        : `[${tabLabelMap[activeQueueTab]}] 메시지가 없습니다.`}
                    </p>
                    <p className="text-xs mt-1.5 px-5 text-center leading-relaxed text-slate-400">
                      {activeQueueTab === "ATTENDANCE" &&
                        (isQueueAutoSend
                          ? "키오스크 등·하원, 패드 입실 및 출결 패널 알림이 대기열을 거치지 않고 즉시 발송되어 우측 [발송 완료 피드]에 기록됩니다."
                          : "키오스크 등·하원이나 하단 출결 패널에서 넘기면 이곳에 모입니다.")}
                      {activeQueueTab === "DESK" &&
                        (isQueueAutoSend
                          ? "좌측 폼에서 [대기열에 보류 담기]로 담아둔 메시지나 발송 실패 재시도 건만 이곳에 표시됩니다."
                          : "좌측 단체 알림톡/문자 작성 폼에서 담으면 이곳에 모입니다.")}
                      {activeQueueTab === "INSTRUCTOR" &&
                        "강사님들이 개인 대기열에 담아둔 미발송 과제·공지 문자가 표시됩니다."}
                    </p>
                  </div>
                ) : (
                  <div className="flex flex-col gap-1.5">
                    {visibleQueueMessages.map((msg: any, idx: number) => {
                      const qId = String(msg.queue_id || "");
                      const isChecked = isQueueItemChecked(msg);
                      const meta = msg.__meta || parseQueueMeta(msg);
                      return (
                        <div
                          key={qId || idx}
                          onClick={() => setPreviewQueueIdx(idx)}
                          className={`px-2.5 py-1.5 rounded-lg border shadow-sm flex flex-col group cursor-pointer transition-colors relative gap-0.5 ${
                            isChecked
                              ? "bg-white border-slate-200 hover:border-indigo-400 hover:bg-indigo-50/20"
                              : "bg-slate-100/80 border-slate-200 opacity-70 hover:opacity-95"
                          }`}
                          title="클릭하여 발송될 카톡/문자 전문 미리보기"
                        >
                          <div className="flex items-center justify-between">
                            <div className="flex items-center gap-1.5 min-w-0">
                              <input
                                type="checkbox"
                                checked={isChecked}
                                onChange={() => {}}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  toggleQueueItemChecked(qId);
                                }}
                                className="w-3.5 h-3.5 accent-indigo-600 rounded cursor-pointer shrink-0"
                              />
                              <span className={`text-xs font-bold px-1.5 py-0.5 rounded shadow-sm border truncate max-w-[70px] ${getBadgeColor(msg.preview_title)}`}>
                                {msg.preview_title}
                              </span>
                              {activeQueueTab === "INSTRUCTOR" && meta.createdByName && (
                                <span className="text-[10px] font-bold px-1.5 py-0.5 rounded bg-violet-50 text-violet-700 border border-violet-200 shrink-0">
                                  👩‍🏫 {meta.createdByName}
                                </span>
                              )}
                              <div className="flex items-baseline gap-1 truncate">
                                <span className="text-xs font-bold text-slate-700">{msg.student_name}</span>
                                <span className="text-xs text-indigo-500 font-bold">{msg.parent_name}</span>
                                <span className="text-xs text-slate-400 font-medium">{msg.parent_phone}</span>
                              </div>
                            </div>
                            <div className="flex items-center gap-1.5 pr-6 shrink-0">
                              <span className="text-[11px] font-bold text-indigo-500 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-100 opacity-0 group-hover:opacity-100 transition-opacity">
                                미리보기
                              </span>
                              <span className="text-xs font-bold text-slate-400 tabular-nums whitespace-nowrap">{formatQueueDateTime(msg)}</span>
                            </div>
                            <button
                              onClick={async (e) => {
                                e.stopPropagation();
                                if (
                                  activeQueueTab === "INSTRUCTOR" &&
                                  !confirm(`강사님(${meta.createdByName || "강사"})이 작성한 [${msg.student_name}] 문자를 삭제하시겠습니까?`)
                                ) {
                                  return;
                                }
                                const res = await deleteQueueItem(msg.queue_id);
                                if (!res.success) alert(`삭제 실패: ${res.message}`);
                                fetchQueue();
                              }}
                              className="w-5 h-5 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center hover:bg-rose-100 hover:text-rose-500 transition-colors opacity-0 group-hover:opacity-100 font-bold shrink-0 absolute right-1.5 top-1.5"
                            >
                              ×
                            </button>
                          </div>

                          {!isAttendanceQueueRow(msg) && msg.details && (
                            <div className="mt-0.5 bg-slate-50 px-2 py-1 rounded text-xs text-slate-600 border border-slate-100 line-clamp-1 leading-snug" title={msg.details}>
                              {msg.details}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
              
              <div className="p-3.5 bg-white border-t border-slate-200 flex justify-end shrink-0">
                {isQueueAutoSend &&
                activeQueueTab !== "INSTRUCTOR" &&
                selectedIdsInActiveTab.length === 0 &&
                !isSendingAlimtalk &&
                !isAutoFlushingQueue ? (
                  <div className="w-full py-2.5 bg-emerald-50 border border-emerald-200 text-emerald-700 text-xs font-extrabold rounded-xl flex items-center justify-center gap-2">
                    <span className="relative flex h-2 w-2">
                      <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span>
                      <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span>
                    </span>
                    <span>⚡ [{tabLabelMap[activeQueueTab]}] 자동발송 대기 중 (유입 즉시 전송)</span>
                  </div>
                ) : (
                  <button
                    onClick={handleSendQueuedMessages}
                    disabled={selectedIdsInActiveTab.length === 0 || isSendingAlimtalk || isAutoFlushingQueue}
                    className="w-full py-2.5 bg-[#fef01b] hover:bg-[#eade16] disabled:opacity-50 disabled:bg-slate-100 disabled:text-slate-400 text-[#3a2929] text-sm font-bold rounded-xl shadow-sm transition-colors flex items-center justify-center gap-2"
                  >
                    {isSendingAlimtalk || isAutoFlushingQueue ? (
                      <>
                        {isAutoFlushingQueue ? "자동 발송 중..." : "발송 중..."}{" "}
                        <span className="animate-spin">⏳</span>
                      </>
                    ) : (
                      <>
                        🚀 [{tabLabelMap[activeQueueTab]}] 선택한 {selectedIdsInActiveTab.length}건 발송
                      </>
                    )}
                  </button>
                )}
              </div>
            </div>

            <div className="lg:col-span-1 bg-white rounded-2xl border border-slate-200 shadow-sm flex flex-col overflow-hidden h-[520px]">
              <div className="px-6 py-4 border-b border-slate-200 flex justify-between items-center bg-slate-50 shrink-0">
                <h3 className="text-sm font-bold text-slate-800 flex items-center gap-2">🔔 발송 완료 피드 <span className="relative flex h-2 w-2 ml-1"><span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75"></span><span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500"></span></span></h3>
                {currentUser.isSuperAdmin && liveFeeds.length > 0 && (
                  <button onClick={clearNotificationLogs} className="text-xs text-slate-400 hover:text-rose-500 font-bold transition-colors">
                    전체 비우기
                  </button>
                )}
              </div>
              
              <div className="flex-1 overflow-y-auto custom-scroll bg-white relative">
                {liveFeeds.length === 0 ? (
                  <div className="text-center py-10 text-slate-400 font-bold text-sm">최근 발송 내역이 없습니다.</div>
                ) : (
                  <div className="flex flex-col">
                    {liveFeeds.map((feed: any, idx: number) => {
                      const dateObj = new Date(feed.created_at);
                      const days = ['일', '월', '화', '수', '목', '금', '토'];
                      const currentDateStr = `${dateObj.getFullYear()}-${String(dateObj.getMonth() + 1).padStart(2, '0')}-${String(dateObj.getDate()).padStart(2, '0')}`;
                      const displayDateStr = `${dateObj.getMonth() + 1}월 ${dateObj.getDate()}일 (${days[dateObj.getDay()]})`;
                      const timeStr = dateObj.toLocaleTimeString('ko-KR', { hour: '2-digit', minute: '2-digit' });
                      const rightSideDateTime = `${String(dateObj.getMonth() + 1).padStart(2, '0')}/${String(dateObj.getDate()).padStart(2, '0')}(${days[dateObj.getDay()]}) ${timeStr}`;

                      let showSeparator = false;
                      if (idx === 0) {
                        showSeparator = true;
                      } else {
                        const prevDateObj = new Date(liveFeeds[idx - 1].created_at);
                        const prevDateStr = `${prevDateObj.getFullYear()}-${String(prevDateObj.getMonth() + 1).padStart(2, '0')}-${String(prevDateObj.getDate()).padStart(2, '0')}`;
                        if (currentDateStr !== prevDateStr) {
                          showSeparator = true;
                        }
                      }

                      const fullMsg = feed.message_content || feed.content || ''; 
                      const match = fullMsg.match(/^\[(.*?)\]/);
                      const categoryName = match ? match[1] : '알림';
                      const descText = match ? fullMsg.replace(/^\[.*?\]\s*/, '') : fullMsg;
                      const badgeColorClass = getBadgeColor(fullMsg);
                      const isSuccess = feed.status === '성공';

                      return (
                        <React.Fragment key={feed.noti_log_id || idx}>
                          {showSeparator && (
                            <div className="bg-slate-100/50 px-3 py-1.5 border-y border-slate-200 flex items-center gap-1.5 sticky top-0 z-10 backdrop-blur-sm">
                               <span className="text-xs font-bold text-slate-500">📅 {displayDateStr}</span>
                            </div>
                          )}
                          <div className="px-3 py-1.5 border-b border-slate-100 last:border-0 hover:bg-slate-50 transition-colors flex items-center gap-1.5 text-xs w-full group relative">
                            <span className={`text-xs font-bold shrink-0 ${isSuccess ? 'text-emerald-500' : 'text-rose-500'}`} title={isSuccess ? '성공' : '실패'}>
                              {isSuccess ? '✓' : '✗'}
                            </span>
                            <span className={`text-xs font-bold px-1.5 py-0.5 rounded border ${badgeColorClass} shrink-0`}>
                              {categoryName}
                            </span>
                            <div className="flex gap-1.5 items-baseline shrink-0 w-[180px]">
                              <span className="font-bold text-slate-700 truncate" title={feed.target_name || feed.student_name || '학부모'}>{feed.target_name || feed.student_name || '학부모'}</span>
                              <span className="text-xs text-slate-400 font-medium truncate">{feed.target_phone || feed.phone || ''}</span>
                            </div>
                            <span className="text-xs text-slate-600 truncate flex-1 pr-6" title={descText}>{descText}</span>
                            <span className="text-xs font-bold text-slate-400 shrink-0 ml-1 whitespace-nowrap">{rightSideDateTime}</span>

                            {currentUser.isSuperAdmin && (
                              <button
                                onClick={() => deleteNotificationLog(feed.noti_log_id)}
                                className="absolute right-2 bg-white text-slate-300 hover:bg-rose-100 hover:text-rose-500 font-bold rounded-full w-4 h-4 flex items-center justify-center opacity-0 group-hover:opacity-100 transition-all shadow-sm border border-slate-200 hover:border-rose-300"
                                title="기록 삭제"
                              >
                                ×
                              </button>
                            )}
                          </div>
                        </React.Fragment>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>

          </div>

          <div className="grid grid-cols-1 xl:grid-cols-3 gap-6 mb-6">
            
            <div className="xl:col-span-2 flex flex-col">
              <AttendanceControlPanel 
                classStats={classStats} 
                todayIso={todayIso} 
                onQueueMessage={async (msgOrMsgs: any) => {
                  const validTenantId = tenantId === 'hq' ? '1ff4299c-d72b-4d99-97b0-45fee08e3b73' : tenantId;
                  const msgs = Array.isArray(msgOrMsgs) ? msgOrMsgs : [msgOrMsgs];
                  
                  const expandedMsgs: any[] = [];
                  msgs.forEach((m: any) => {
                    const stuId = m.id.split('_')[0];
                    const stuData = allStudentsData.find(s => s.student_id === stuId);
                    const pInfo = stuData ? unwrap(stuData.parent) : null;

                    if (pInfo) {
                      const pushAttTarget = (phone: string, name: string, rel: string) => {
                        if (!phone || phone.includes('unassigned')) return;
                        const finalName = formatParentDisplayName(name, rel, stuData.name);

                        expandedMsgs.push({
                          ...m,
                          id: `${m.id}_${phone}`,
                          parentName: finalName,
                          parentPhone: phone,
                          previewDesc: `${m.studentName} ${finalName}`
                        });
                      };
                      pushAttTarget(pInfo.phone, pInfo.name, pInfo.relationship);
                      pushAttTarget(pInfo.phone_2, pInfo.name_2, pInfo.relationship_2);
                    } else {
                      expandedMsgs.push(m);
                    }
                  });

                  const attMsgs = expandedMsgs.filter((m: any) => m.templateId === 'KA01TP260921034958500GAtQOl600yJ');
                  const replaceIds = attMsgs.length > 0
                    ? [...new Set(attMsgs.map((m: any) => m.id.split('_')[0]))] as string[]
                    : [];

                  const inserts = expandedMsgs.map((m: any) => ({
                      tenant_id: validTenantId,
                      student_id: m.id.split('_')[0],
                      student_name: m.studentName,
                      parent_name: m.parentName,
                      parent_phone: m.parentPhone,
                      template_id: m.templateId,
                      status_label: m.statusLabel,
                      time_string: m.timeString,
                      preview_title: m.previewTitle,
                      preview_desc: m.previewDesc,
                      status: '대기'
                  }));

                  const res = await addToQueue(inserts, {
                    replaceAttendanceFor: replaceIds,
                    origin: {
                      category: "DESK",
                      createdById: currentUser.instId || localStorage.getItem("logica_instructor_id") || "",
                      createdByName: currentUser.name || localStorage.getItem("logica_instructor_name") || "데스크",
                    },
                  });
                  if (!res.success) alert(`대기열 등록 실패: ${res.message}`);
                  if (attMsgs.length > 0 && !res.wasAutoSent) setActiveQueueTab("ATTENDANCE");
                  await fetchQueue();
                  if (res.wasAutoSent) {
                    await fetchLiveFeeds();
                  }
                }} 
              />
            </div>

            <div className="xl:col-span-1 flex flex-col gap-6">
              
              <RecentConsultPanel recentConsults={recentConsults} />

              <div className="bg-white rounded-2xl p-4 border border-rose-100 shadow-sm flex flex-col hover:border-rose-300 transition-colors flex-1 min-h-[130px] max-h-[150px]">
                <div className="flex justify-between items-center mb-2 shrink-0">
                  <span className="text-sm font-bold text-rose-600 flex items-center gap-1.5">🚨 이탈 위험군 경고등</span>
                </div>
                <div className="flex-1 overflow-y-auto custom-scroll pr-1 flex flex-col gap-1.5">
                  {riskStudents.length === 0 ? (
                    <div className="flex h-full items-center justify-center text-xs font-bold text-slate-400">주의 대상 학생이 없습니다. 🎉</div>
                  ) : (
                    riskStudents.map((st: any, i: number) => (
                      <div key={i} className="flex items-center justify-between gap-2 p-2 rounded-xl bg-rose-50 border border-rose-100 hover:bg-rose-100 transition-colors group">
                        <div className="flex items-center gap-2 overflow-hidden">
                          <div className="flex items-baseline gap-1 shrink-0">
                            <span className="text-xs font-bold text-slate-800">{st.name}</span>
                            <span className="text-xs text-slate-400 font-medium hidden sm:inline">{st.phone || ''}</span>
                          </div>
                          <div className="flex flex-wrap items-center gap-1 overflow-hidden h-[18px]">
                            {st.reasons.map((r: string, j: number) => (
                              <span key={j} className="text-xs font-bold bg-white text-rose-600 border border-rose-200 px-1.5 py-[1px] rounded shadow-sm whitespace-nowrap leading-none">{r}</span>
                            ))}
                          </div>
                        </div>
                        <button onClick={() => router.push(`/student/${st.id}?tab=consult`)} className="text-xs text-rose-500 font-bold opacity-0 group-hover:opacity-100 transition-opacity shrink-0 bg-white px-1.5 py-0.5 rounded border border-rose-200 shadow-sm">
                          상담기록 ➡️
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>

              <InstructorPerformance instructorsStats={instructorsStats} openClassModal={openClassModal} />
            </div>

          </div>

        </main>
      </div>

      <AgendaSidebar currentUser={{ instId: currentUser.instId, name: currentUser.name, isSuperLevel: true }} tenantId={tenantId} hasAccess={() => true} />

      <MemoCreateModal isOpen={isMemoModalOpen} onClose={() => setIsMemoModalOpen(false)} memoData={memoData} setMemoData={setMemoData} onSave={saveMemo} />

      <ClassDetailModal isOpen={isClassModalOpen} onClose={() => setIsClassModalOpen(false)} classModalData={classModalData} classSchedules={classSchedules} classStudents={classStudents} />

      {/* 개별 학생 검색 및 선택 모달 */}
      {isBulkStudentModalOpen && (() => {
        const activeStudents = allStudentsData.filter((s: any) => s.status === "재원");
        const filteredModalStudents = activeStudents.filter((s: any) => {
          const activeEnrolls = (s.enrollment || []).filter((e: any) => !isEndedEnrollment(e));
          if (bulkStudentClassFilter !== "all") {
            const inClass = activeEnrolls.some((e: any) => String(unwrap(e.class)?.class_id) === String(bulkStudentClassFilter));
            if (!inClass) return false;
          }
          const q = bulkStudentSearchQuery.trim().toLowerCase();
          if (!q) return true;
          const pInfo = unwrap(s.parent);
          const classNames = activeEnrolls.map((e: any) => unwrap(e.class)?.name || "").join(" ");
          const searchable = `${s.name || ""} ${s.school || ""} ${s.phone || ""} ${pInfo?.phone || ""} ${pInfo?.phone_2 || ""} ${classNames}`.toLowerCase();
          return searchable.includes(q);
        });

        const toggleStudent = (sid: string) => {
          setSelectedBulkStudentIds((prev) =>
            prev.includes(sid) ? prev.filter((id) => id !== sid) : [...prev, sid]
          );
        };

        return (
          <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-4">
            <div className="bg-white w-full max-w-lg rounded-2xl shadow-2xl flex flex-col overflow-hidden max-h-[85vh] animate-[fadeIn_0.2s_ease-out]">
              <div className="bg-brand px-5 py-4 text-white flex justify-between items-center shrink-0">
                <div>
                  <h3 className="font-bold text-base flex items-center gap-2">
                    <span>🔍</span> 알림톡 / 문자 발송 대상 학생 검색 및 선택
                  </h3>
                  <p className="text-xs text-blue-200 mt-0.5">
                    특정 학생만 개별로 선택하여 알림톡이나 문자를 발송할 수 있습니다.
                  </p>
                </div>
                <button
                  onClick={() => setIsBulkStudentModalOpen(false)}
                  className="text-white hover:text-rose-400 text-2xl font-bold leading-none"
                >
                  &times;
                </button>
              </div>

              <div className="p-4 bg-slate-50 border-b border-slate-200 space-y-2.5 shrink-0">
                <div className="flex gap-2">
                  <select
                    value={bulkStudentClassFilter}
                    onChange={(e) => setBulkStudentClassFilter(e.target.value)}
                    className="w-40 border border-slate-300 rounded-lg px-2.5 py-2 text-xs font-bold text-slate-700 bg-white focus:outline-none focus:border-indigo-500"
                  >
                    <option value="all">전체 반</option>
                    {classStats.map((c: any) => (
                      <option key={c.class_id} value={c.class_id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <input
                    type="text"
                    value={bulkStudentSearchQuery}
                    onChange={(e) => setBulkStudentSearchQuery(e.target.value)}
                    placeholder="학생 이름, 학교, 학부모 연락처 검색..."
                    className="flex-1 border border-slate-300 rounded-lg px-3 py-2 text-xs font-bold text-slate-800 bg-white focus:outline-none focus:border-indigo-500 placeholder:font-normal"
                  />
                </div>
                <div className="flex items-center justify-between text-xs font-bold text-slate-500">
                  <span>
                    검색 결과 <strong className="text-slate-800">{filteredModalStudents.length}</strong>명 / 선택됨{" "}
                    <strong className="text-indigo-600">{selectedBulkStudentIds.length}</strong>명
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        const idsToAdd = filteredModalStudents.map((s: any) => String(s.student_id));
                        setSelectedBulkStudentIds((prev) => Array.from(new Set([...prev, ...idsToAdd])));
                      }}
                      className="text-indigo-600 hover:underline"
                    >
                      검색결과 전체선택
                    </button>
                    <span className="text-slate-300">|</span>
                    <button
                      type="button"
                      onClick={() => setSelectedBulkStudentIds([])}
                      className="text-rose-500 hover:underline"
                    >
                      선택 초기화
                    </button>
                  </div>
                </div>
              </div>

              <div className="flex-1 overflow-y-auto custom-scroll p-3 divide-y divide-slate-100 bg-white min-h-[260px]">
                {filteredModalStudents.length === 0 ? (
                  <div className="py-16 text-center text-xs font-bold text-slate-400">
                    조건에 맞는 재원생이 없습니다.
                  </div>
                ) : (
                  filteredModalStudents.map((s: any) => {
                    const sid = String(s.student_id);
                    const isChecked = selectedBulkStudentIds.includes(sid);
                    const activeEnrolls = (s.enrollment || []).filter((e: any) => !isEndedEnrollment(e));
                    const classNames =
                      Array.from(
                        new Set(activeEnrolls.map((e: any) => unwrap(e.class)?.name).filter(Boolean))
                      ).join(", ") || "반 미배정";
                    const pInfo = unwrap(s.parent);
                    const phoneStr = pInfo?.phone || pInfo?.phone_2 || "연락처 미등록";

                    return (
                      <label
                        key={sid}
                        className={`flex items-center justify-between px-3 py-2.5 rounded-lg cursor-pointer transition-colors ${
                          isChecked ? "bg-indigo-50/70" : "hover:bg-slate-50"
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <input
                            type="checkbox"
                            checked={isChecked}
                            onChange={() => toggleStudent(sid)}
                            className="w-4 h-4 accent-indigo-600 rounded cursor-pointer"
                          />
                          <div className="flex flex-col min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-xs font-bold text-slate-800">{s.name}</span>
                              <span className="text-[11px] font-bold text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded border border-indigo-100 truncate max-w-[180px]">
                                {classNames}
                              </span>
                            </div>
                            <span className="text-[11px] text-slate-400 font-medium mt-0.5">
                              학부모 연락처: {phoneStr}
                            </span>
                          </div>
                        </div>
                        {isChecked && (
                          <span className="text-[11px] font-bold text-indigo-600 bg-white px-2 py-0.5 rounded border border-indigo-200 shrink-0">
                            선택됨 ✓
                          </span>
                        )}
                      </label>
                    );
                  })
                )}
              </div>

              <div className="p-4 bg-slate-50 border-t border-slate-200 flex justify-end gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setIsBulkStudentModalOpen(false)}
                  className="px-5 py-2 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-bold rounded-xl shadow-sm transition-colors"
                >
                  선택 완료 ({selectedBulkStudentIds.length}명)
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 발송 대기열 메시지 상세 미리보기 모달 */}
      {previewQueueIdx !== null && visibleQueueMessages[previewQueueIdx] && (() => {
        const msg = visibleQueueMessages[previewQueueIdx];
        const meta = msg.__meta || parseQueueMeta(msg);
        const safeAttLabel = getDisplayStatusLabel(msg);
        const isGeneralSms = msg.template_id === "GENERAL_SMS";
        const isAttendance = isAttendanceQueueRow(msg);
        const isSchedule = msg.template_id === "KA01TP260921035109788D7zIQYMgqvp";
        const isMakeup = msg.template_id === "KA01TP26092103514300371OMrxorSxG";
        const isTestResult = Boolean(msg.test_name || String(msg.preview_title || "").includes("학습결과"));

        const displayParentName = formatParentDisplayName(msg.parent_name, "학부모", msg.student_name);
        const rawDetails = String(msg.details || "").trim().replace(/\(\s*\)/g, "").replace(/\s*학부모\s*(\([^)]+\))\s*학부모님/g, "$1 학부모님");
        const isPreformattedSms =
          rawDetails.startsWith("[로지카대치본원학원] 보강 안내") ||
          rawDetails.includes("학부모님,");
        const cleanedDetails = rawDetails.replace(/^\[로지카대치본원학원\]\s*/, "");

        const fullSmsText = isPreformattedSms
          ? `${rawDetails}\n\n━━━━━━━━━━━━━━\n📱 [자녀 학습 현황 / 학부모 포탈]\n👉 https://www.logicaclass.com/p\n━━━━━━━━━━━━━━\n\n문의: 02-555-8875`
          : `[로지카대치본원학원]\n\n${displayParentName} 학부모님,\n\n${cleanedDetails}\n\n━━━━━━━━━━━━━━\n📱 [자녀 학습 현황 / 학부모 포탈]\n👉 https://www.logicaclass.com/p\n━━━━━━━━━━━━━━\n\n문의: 02-555-8875`;

        const scheduleAlimtalkText = `[로지카대치본원학원] 학사일정(휴원/개강) 안내\n\n${displayParentName} 학부모님,\n로지카 학원 대치 본원의 주요 학사일정을 안내해 드립니다.\n\n■ 일정 구분 : ${msg.schedule_name || "-"}\n■ 적용 일시 : ${msg.apply_date || "-"}\n■ 상세 안내 : ${msg.details || "-"}\n\n학원 이용에 참고 부탁드리며, 관련하여 궁금하신 점은 학원으로 문의해 주시기 바랍니다. 감사합니다.`;

        const makeupAlimtalkText = `[로지카대치본원학원] 시간표 변경 및 보강 안내\n\n${displayParentName} 학부모님,\n원생의 수업 시간 변경 및 보강 일정을 안내해 드립니다.\n\n■ 기존 일시 : ${msg.old_date || "-"}\n■ 변경 일시 : ${msg.new_date || "-"}\n■ 상세 안내 : ${msg.details || "-"}\n\n일정 확인 부탁드리며, 해당 일시에 등원이 어려운 경우 학원으로 미리 연락해 주시기 바랍니다. 감사합니다.`;

        const testResultAlimtalkText = `[로지카대치본원학원] 학습 결과 안내\n\n${displayParentName} 학부모님,\n${msg.student_name || ""} 학생의 ${msg.test_name || "-"} 결과를 안내해 드립니다.\n\n시험명 : ${msg.test_name || "-"}\n\n학생 점수 : ${msg.student_score || "-"}점\n\n반 평균 : ${msg.class_average || "-"}점\n\n선생님 코멘트 : ${msg.comment || msg.details || "-"}\n\n상세한 분석 리포트는 다음 등원 시 배부될 예정입니다. 감사합니다.`;

        return (
          <div
            className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-4"
            onClick={() => setPreviewQueueIdx(null)}
          >
            <div
              className="bg-white w-full max-w-md rounded-2xl shadow-2xl flex flex-col overflow-hidden animate-[fadeIn_0.2s_ease-out]"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="bg-slate-800 px-5 py-4 text-white flex justify-between items-center shrink-0">
                <div className="flex items-center gap-2">
                  <span className="text-lg">🔍</span>
                  <div>
                    <h3 className="font-bold text-sm">
                      [{tabLabelMap[activeQueueTab]}] 미리보기 ({previewQueueIdx + 1} / {visibleQueueMessages.length})
                    </h3>
                    <p className="text-[11px] text-slate-300 mt-0.5">
                      {isGeneralSms ? "일반 문자(SMS/LMS) 발송 예정" : "카카오 알림톡 템플릿 발송 예정"}
                      {meta.createdByName ? ` · 작성: ${meta.createdByName}` : ""}
                    </p>
                  </div>
                </div>
                <button
                  onClick={() => setPreviewQueueIdx(null)}
                  className="text-slate-300 hover:text-white text-2xl font-bold leading-none"
                >
                  &times;
                </button>
              </div>

              <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex items-center justify-between text-xs">
                <div className="flex items-center gap-1.5">
                  <span className={`font-bold px-2 py-0.5 rounded border ${getBadgeColor(msg.preview_title)}`}>
                    {msg.preview_title}
                  </span>
                  <span className="font-bold text-slate-800">{msg.student_name}</span>
                  <span className="font-bold text-indigo-600">{displayParentName}</span>
                </div>
                <span className="font-bold text-slate-500">{msg.parent_phone}</span>
              </div>

              <div className="p-5 bg-[#b2c7d9] max-h-[60vh] overflow-y-auto custom-scroll">
                {isGeneralSms ? (
                  <div className="bg-white rounded-2xl p-4 shadow-md border border-slate-200 text-xs text-slate-800 whitespace-pre-wrap leading-relaxed font-medium">
                    <div className="text-[11px] font-bold text-slate-400 border-b border-slate-100 pb-1.5 mb-2 flex justify-between">
                      <span>✉️ 문자 메시지 (LMS)</span>
                      <span>발신: 02-555-8875</span>
                    </div>
                    {fullSmsText}
                  </div>
                ) : (
                  <div className="bg-white rounded-2xl overflow-hidden shadow-md border border-slate-200">
                    <div className="bg-[#fef01b] px-4 py-2.5 flex items-center justify-between border-b border-amber-200">
                      <span className="text-xs font-extrabold text-[#3a2929]">알림톡 도착</span>
                      <span className="text-[11px] font-bold text-[#3a2929]/80">로지카대치본원학원</span>
                    </div>

                    <div className="p-4 text-xs text-slate-800 space-y-2.5 leading-relaxed font-medium whitespace-pre-wrap">
                      {isAttendance && (
                        `[로지카대치본원학원] 출결 안내\n\n${displayParentName} 학부모님,\n${msg.student_name || ""} 학생의 출결 상태를 안내해 드립니다.\n\n■ 학생명 : ${msg.student_name || "-"}\n■ 출결상태 : ${safeAttLabel || String(msg.preview_title || "").replace("[출결] ", "")}\n■ 일시 : ${formatQueueDateTime(msg) || msg.time_string || "-"}\n\n문의: 02-555-8875`
                      )}
                      {isSchedule && scheduleAlimtalkText}
                      {isMakeup && makeupAlimtalkText}
                      {isTestResult && testResultAlimtalkText}
                      {!isAttendance && !isSchedule && !isMakeup && !isTestResult && (
                        msg.details || msg.preview_desc || "-"
                      )}
                    </div>
                  </div>
                )}
              </div>

              <div className="p-4 bg-white border-t border-slate-200 flex items-center justify-between gap-2 shrink-0">
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={previewQueueIdx <= 0}
                    onClick={() => setPreviewQueueIdx((prev) => (prev !== null && prev > 0 ? prev - 1 : prev))}
                    className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 text-slate-700 text-xs font-bold rounded-lg transition-colors"
                  >
                    ◀ 이전
                  </button>
                  <button
                    type="button"
                    disabled={previewQueueIdx >= visibleQueueMessages.length - 1}
                    onClick={() =>
                      setPreviewQueueIdx((prev) =>
                        prev !== null && prev < visibleQueueMessages.length - 1 ? prev + 1 : prev
                      )
                    }
                    className="px-3 py-1.5 bg-slate-100 hover:bg-slate-200 disabled:opacity-40 text-slate-700 text-xs font-bold rounded-lg transition-colors"
                  >
                    다음 ▶
                  </button>
                </div>

                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={async () => {
                      if (
                        activeQueueTab === "INSTRUCTOR" &&
                        !confirm(`강사님(${meta.createdByName || "강사"})이 작성한 [${msg.student_name}] 문자를 삭제하시겠습니까?`)
                      ) {
                        return;
                      }
                      const res = await deleteQueueItem(msg.queue_id);
                      if (!res.success) {
                        alert(`삭제 실패: ${res.message}`);
                        return;
                      }
                      await fetchQueue();
                      if (visibleQueueMessages.length <= 1) {
                        setPreviewQueueIdx(null);
                      } else if (previewQueueIdx >= visibleQueueMessages.length - 1) {
                        setPreviewQueueIdx(Math.max(0, visibleQueueMessages.length - 2));
                      }
                    }}
                    className="px-3 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 border border-rose-200 text-xs font-bold rounded-lg transition-colors"
                  >
                    이 항목 삭제
                  </button>
                  <button
                    type="button"
                    onClick={() => setPreviewQueueIdx(null)}
                    className="px-4 py-1.5 bg-slate-800 hover:bg-slate-900 text-white text-xs font-bold rounded-lg transition-colors"
                  >
                    닫기
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
      
      {isInquiryOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-6 sm:p-10">
          <div className="bg-white w-full max-w-7xl h-[90vh] rounded-2xl flex flex-col overflow-hidden shadow-2xl animate-[fadeIn_0.2s_ease-out]">
            <div className="bg-brand p-4 flex justify-between items-center text-white shrink-0">
              <div className="flex items-center gap-2">
                <span className="text-2xl">📞</span>
                <h2 className="font-bold text-lg ml-1">실시간 유선 문의 대장</h2>
              </div>
              <div className="flex items-center gap-3 md:gap-5">
                <a 
                  href="https://docs.google.com/spreadsheets/d/1rD65o05on4Noavir4c1nqITAjeJnjSK_k7lj5hywAbI/edit?usp=sharing" 
                  target="_blank" 
                  rel="noopener noreferrer" 
                  className="text-xs font-bold bg-white text-brand hover:bg-slate-200 px-3 py-1.5 rounded-lg shadow-sm transition-colors flex items-center gap-1.5"
                >
                  <span>🔗</span> 새 창에서 열기 (로그인)
                </a>
                <span className="text-xs font-bold text-blue-200 bg-blue-900/50 px-2.5 py-1 rounded-md shadow-inner border border-blue-800/50 hidden md:inline-block">단축키: Alt + C 로 닫기</span>
                <button onClick={() => setIsInquiryOpen(false)} className="text-white hover:text-rose-400 text-3xl font-bold leading-none transition-colors">&times;</button>
              </div>
            </div>
            
            <iframe 
              src="https://docs.google.com/spreadsheets/d/1rD65o05on4Noavir4c1nqITAjeJnjSK_k7lj5hywAbI/edit?usp=sharing"
              className="flex-1 w-full border-none bg-slate-50"
              title="Logica 유선 문의 대장"
              sandbox="allow-scripts allow-same-origin allow-popups allow-forms"
              allowFullScreen
            />
          </div>
        </div>
      )}

    </div>
  );
}