// src/app/m/page.tsx
"use client";

import React, { useEffect, useRef, useState } from "react";
import ProfileModal from "@/components/ProfileModal";
import InternalMessengerWorkspaceView from "@/components/messenger/InternalMessengerWorkspaceView";
import ParentCounselingWorkspaceView from "@/components/messenger/ParentCounselingWorkspaceView";
import AiRecordModal from "@/components/minutes/AiRecordModal";
import {
  clearServerSessionCookies,
  syncServerSessionCookies,
} from "@/lib/clientSessionSync";
import {
  checkStaffMessengerPermission,
  useInternalMessengerEngine,
} from "@/lib/messenger/useInternalMessengerEngine";
import { useParentCounselingEngine } from "@/lib/messenger/useParentCounselingEngine";
import {
  purgeAllSharedRealtimeChannels,
  subscribePostgresChanges,
} from "@/lib/postgresRealtimeHub";
import {
  forceSignOutBlockedInstructor,
  isResignedInstructor,
} from "@/lib/session";
import { supabase } from "@/lib/supabase";

type MobileBottomTab = "schedule" | "staff_chat" | "parent_chat";

function foldDialogueSectionsInHtml(rawHtml: string): string {
  if (
    typeof DOMParser === "undefined" ||
    (!rawHtml.includes("상세 대화 기록") && !rawHtml.includes("화자 분리"))
  ) {
    return rawHtml;
  }
  const parser = new DOMParser();
  const doc = parser.parseFromString(rawHtml, "text/html");
  let mutated = false;
  doc.querySelectorAll("strong").forEach((strongEl) => {
    const label = (strongEl.textContent || "").trim();
    if (!/(상세\s*대화\s*기록|화자\s*분리\s*대화)/.test(label)) return;
    if (strongEl.closest("details")) return;
    const wrapper = strongEl.parentElement;
    const bodyDiv = strongEl.nextElementSibling;
    if (!wrapper || !bodyDiv) return;
    const details = doc.createElement("details");
    details.setAttribute(
      "style",
      "margin-top: 14px; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 10px 12px;"
    );
    const summary = doc.createElement("summary");
    summary.setAttribute(
      "style",
      "font-size: 12px; font-weight: 800; color: #334155; cursor: pointer; user-select: none;"
    );
    summary.textContent = `${label.replace(/:$/, "")} (클릭하여 펼치기)`;
    details.appendChild(summary);
    bodyDiv.setAttribute(
      "style",
      "background: #f8fafc; padding: 10px 12px; border-radius: 8px; border: 1px solid #f1f5f9; margin-top: 8px; max-height: 300px; overflow-y: auto;"
    );
    details.appendChild(bodyDiv.cloneNode(true));
    wrapper.replaceWith(details);
    mutated = true;
  });
  return mutated ? doc.body.innerHTML : rawHtml;
}

export default function MobileInstructorPortalPage() {
  const [isExitModalOpen, setIsExitModalOpen] = useState(false);
  const [authState, setAuthState] = useState<"login" | "dashboard">("login");
  const [loginBusy, setLoginBusy] = useState(false);

  const [phoneInput, setPhoneInput] = useState("");
  const [pwInput, setPwInput] = useState("");

  const [currentUser, setCurrentUser] = useState<{
    instId: string;
    name: string;
    dept: string;
    position: string;
    role: string;
    tenantId: string | null;
    isSuperLevel: boolean;
    profileImageUrl: string | null;
  }>({
    instId: "",
    name: "",
    dept: "",
    position: "",
    role: "",
    tenantId: null,
    isSuperLevel: false,
    profileImageUrl: null,
  });

  const [canUseInternalChat, setCanUseInternalChat] = useState(false);
  const [canUseParentChat, setCanUseParentChat] = useState(false);
  const [bottomTab, setBottomTab] = useState<MobileBottomTab>("schedule");
  const [isChatRoomOpen, setIsChatRoomOpen] = useState(false);

  const [isAiModalOpen, setIsAiModalOpen] = useState(false);
  const [isProfileModalOpen, setIsProfileModalOpen] = useState(false);

  const [viewNote, setViewNote] = useState<any>(null);
  const [displayHtml, setDisplayHtml] = useState("");

  const [agendas, setAgendas] = useState<any[]>([]);
  const [externalEvents, setExternalEvents] = useState<any[]>([]);
  const [calendarMonth, setCalendarMonth] = useState<Date>(new Date());
  const [selectedDate, setSelectedDate] = useState<Date | null>(null);

  const isExitModalOpenRef = useRef(isExitModalOpen);
  isExitModalOpenRef.current = isExitModalOpen;
  const authStateRef = useRef(authState);
  authStateRef.current = authState;

  const internalEngine = useInternalMessengerEngine({
    instId: currentUser.instId,
    instName: currentUser.name,
    myTenantId: currentUser.tenantId,
    isSurfaceOpen: authState === "dashboard" && bottomTab === "staff_chat",
    enabled: Boolean(
      authState === "dashboard" && currentUser.instId && canUseInternalChat
    ),
    defaultView: "list",
    enableAndroidNotificationDismiss: true,
  });

  const parentEngine = useParentCounselingEngine({
    actor: "instructor",
    actorId: currentUser.instId,
    actorName: currentUser.name,
    tenantId: currentUser.tenantId,
    isSurfaceOpen: authState === "dashboard" && bottomTab === "parent_chat",
    enabled: Boolean(
      authState === "dashboard" && currentUser.instId && canUseParentChat
    ),
  });

  useEffect(() => {
    const handlePopState = () => {
      if (isExitModalOpenRef.current) {
        setIsExitModalOpen(false);
        window.history.pushState(
          { app_state: "trap" },
          "",
          window.location.href
        );
      } else if (authStateRef.current === "dashboard") {
        setIsExitModalOpen(true);
        window.history.pushState(
          { app_state: "modal" },
          "",
          window.location.href
        );
      } else {
        window.history.pushState(
          { app_state: "trap" },
          "",
          window.location.href
        );
      }
    };
    window.history.replaceState(
      { app_state: "main" },
      "",
      window.location.href
    );
    window.history.pushState({ app_state: "trap" }, "", window.location.href);
    window.addEventListener("popstate", handlePopState);
    return () => window.removeEventListener("popstate", handlePopState);
  }, []);

  const loadDashboard = async (id: string) => {
    const { data } = await supabase
      .from("instructor")
      .select("*")
      .eq("instructor_id", id)
      .maybeSingle();

    if (!data) return;
    if (isResignedInstructor(data)) {
      setAuthState("login");
      await forceSignOutBlockedInstructor();
      alert("퇴사 처리된 계정은 접속할 수 없습니다.");
      return;
    }
    if (String(data.status || "").trim() === "가입대기") {
      setAuthState("login");
      await forceSignOutBlockedInstructor();
      alert("가입 승인 대기 중인 계정입니다.");
      return;
    }

    const isSuperLevel =
      data.role === "SUPER_ADMIN" ||
      data.role === "ADMIN" ||
      String(data.position || "").includes("최고관리자") ||
      String(data.position || "").includes("원장") ||
      String(data.position || "").includes("실장");

    const tid = data.tenant_id ? String(data.tenant_id) : null;
    sessionStorage.setItem("logica_instructor_id", id);
    localStorage.setItem("logica_instructor_id", id);
    localStorage.setItem("logica_instructor_name", data.name || "선생님");
    localStorage.setItem("logica_instructor_role", data.role || "");
    localStorage.setItem("logica_instructor_position", data.position || "");
    if (tid) localStorage.setItem("logica_tenant_id", tid);

    const perm = await checkStaffMessengerPermission({
      instId: id,
      role: data.role,
      position: data.position,
      tenantId: tid,
    });
    setCanUseInternalChat(perm.canUseInternalChat);
    setCanUseParentChat(perm.canUseParentChat);

    setCurrentUser({
      instId: id,
      name: data.name || "선생님",
      dept: data.department || "강사",
      position: data.chat_position || data.position || "강사",
      role: data.role || "",
      tenantId: perm.effectiveTenantId || tid,
      isSuperLevel,
      profileImageUrl: data.profile_image_url || null,
    });
    setAuthState("dashboard");
  };

  useEffect(() => {
    const checkExistingSession = async () => {
      const {
        data: { session },
      } = await supabase.auth.getSession();
      const savedInstId =
        session?.user?.id ||
        sessionStorage.getItem("logica_instructor_id") ||
        localStorage.getItem("logica_instructor_id");
      if (session?.user?.id && savedInstId) {
        await loadDashboard(session.user.id);
      }
    };
    void checkExistingSession();
  }, []);

  useEffect(() => {
    if (authState === "dashboard" && currentUser.instId) {
      void fetchAgendas();
      void fetchGoogleEvents();

      const unsubAgenda = subscribePostgresChanges({ table: "agenda" }, () => {
        void fetchAgendas();
      });
      return () => unsubAgenda();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authState, currentUser.instId]);

  useEffect(() => {
    if (!viewNote) return;
    const loadHtml = async () => {
      if (!viewNote.content) {
        setDisplayHtml("");
        return;
      }
      let html = viewNote.content;
      if (html.includes("secret-agenda-placeholder")) {
        const parser = new DOMParser();
        const doc = parser.parseFromString(html, "text/html");
        const blocks = doc.querySelectorAll(".secret-agenda-placeholder");
        const ids: string[] = [];
        blocks.forEach((b) => {
          const id = b.getAttribute("data-agenda-id");
          if (id) ids.push(id);
        });
        if (ids.length > 0) {
          const { data } = await supabase
            .from("agenda")
            .select("id, content")
            .in("id", ids);
          if (data) {
            blocks.forEach((b) => {
              const id = b.getAttribute("data-agenda-id");
              const agenda = data.find((a: any) => a.id === id);
              if (agenda) {
                b.innerHTML = agenda.content;
                b.setAttribute(
                  "style",
                  "margin:0; color:#334155; line-height:1.4; font-size:12px;"
                );
                b.classList.remove("secret-agenda-placeholder");
              }
            });
            html = doc.body.innerHTML;
          }
        }
      }
      setDisplayHtml(foldDialogueSectionsInHtml(html));
    };
    void loadHtml();
  }, [viewNote]);

  const fetchAgendas = async () => {
    const { data } = await supabase
      .from("agenda")
      .select("*")
      .order("created_at", { ascending: false });
    if (data) {
      const safeData = data.filter((a: any) => {
        if (!a.is_secret) return true;
        if (currentUser.isSuperLevel) return true;
        const isCreator = a.created_by === currentUser.instId;
        const isAttendee =
          a.attendees &&
          a.attendees
            .split(",")
            .map((n: string) => n.trim())
            .includes(currentUser.name);
        return isCreator || isAttendee;
      });
      setAgendas(safeData);
    }
  };

  const fetchGoogleEvents = async () => {
    try {
      const res = await fetch("/api/calendar", { cache: "no-store" });
      const data = await res.json();
      if (data.success && data.events) {
        const external = data.events
          .filter((ev: any) => !ev.summary?.startsWith("[Logica]"))
          .map((ev: any) => {
            const startStr = ev.start?.dateTime || ev.start?.date;
            let endStr = ev.end?.dateTime || ev.end?.date;
            let isMultiDay = false;

            if (ev.end?.date) {
              const eDate = new Date(ev.end.date);
              eDate.setDate(eDate.getDate() - 1);
              endStr = eDate.toISOString().split("T")[0];
            }

            if (startStr && endStr) {
              const s = new Date(startStr);
              s.setHours(0, 0, 0, 0);
              const e = new Date(endStr);
              e.setHours(0, 0, 0, 0);
              if (e.getTime() > s.getTime()) isMultiDay = true;
            }

            return {
              id: ev.id,
              title: ev.summary || "(제목 없음)",
              content: ev.description || "<p>상세 내용 없음</p>",
              type: "외부 일정",
              source: "Meeting",
              status: "대기중",
              meeting_date: startStr,
              end_date: endStr,
              isMultiDay,
              created_at: ev.created || new Date().toISOString(),
              attendees: "구글 캘린더",
              isExternal: true,
            };
          });
        setExternalEvents(external);
      }
    } catch {
      // ignore
    }
  };

  const handlePhoneInput = (val: string) => {
    const digits = val.replace(/[^0-9]/g, "").slice(0, 11);
    if (digits.length < 4) setPhoneInput(digits);
    else if (digits.length < 8)
      setPhoneInput(`${digits.slice(0, 3)}-${digits.slice(3)}`);
    else
      setPhoneInput(
        `${digits.slice(0, 3)}-${digits.slice(3, 7)}-${digits.slice(7, 11)}`
      );
  };

  // RLS 강화 이후 anon 직접 조회 없이 서버 기반 인증으로 안전하게 로그인
  const loginInstructor = async () => {
    if (!phoneInput.trim() || !pwInput) {
      alert("연락처(또는 아이디)와 비밀번호를 모두 입력해주세요.");
      return;
    }
    setLoginBusy(true);
    try {
      const res = await fetch("/api/hq/auth/password-login", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          login_id: phoneInput.trim(),
          password: pwInput,
          portal: "ACADEMY",
          device: "강사 모바일 웹(/m)",
        }),
      });
      const json = await res
        .json()
        .catch(() => ({ success: false, error: "서버 응답 오류" }));

      if (!res.ok || !json?.success || !json?.data?.session) {
        alert(json?.error || "연락처 또는 비밀번호가 일치하지 않습니다.");
        return;
      }

      const { session, instructor } = json.data;
      await supabase.auth.setSession({
        access_token: session.access_token,
        refresh_token: session.refresh_token,
      });

      if (session.access_token) {
        await syncServerSessionCookies(
          session.access_token,
          instructor.tenant_id
        );
      }

      await loadDashboard(instructor.instructor_id);
    } catch {
      alert("로그인 중 오류가 발생했습니다.");
    } finally {
      setLoginBusy(false);
    }
  };

  const logout = async () => {
    if (confirm("로그아웃 하시겠습니까?")) {
      setAuthState("login");
      setCanUseInternalChat(false);
      setCanUseParentChat(false);
      purgeAllSharedRealtimeChannels({ defaultClientOnly: true });
      sessionStorage.clear();
      localStorage.removeItem("logica_instructor_id");
      localStorage.removeItem("logica_instructor_name");
      localStorage.removeItem("logica_instructor_role");
      localStorage.removeItem("logica_instructor_position");
      localStorage.removeItem("logica_tenant_id");
      await supabase.auth.signOut({ scope: "local" }).catch(() => {});
      await clearServerSessionCookies();
      window.location.reload();
    }
  };

  const getProfileImageUrl = (path: string | null | undefined) => {
    if (!path || path.trim() === "") return null;
    if (path.startsWith("http")) return path;
    const { data } = supabase.storage.from("system_images").getPublicUrl(path);
    return data.publicUrl;
  };

  const stripHtml = (html: string) =>
    html ? html.replace(/<[^>]+>/g, " ").trim() : "";

  const getMeetingTypeTheme = (type: string) => {
    if (type === "주간 회의") return { dot: "bg-blue-500" };
    if (type === "임시 회의") return { dot: "bg-amber-500" };
    if (type === "상담/면담") return { dot: "bg-emerald-500" };
    if (type === "외부 일정") return { dot: "bg-purple-500" };
    return { dot: "bg-slate-500" };
  };

  const getThemeColor = (type: string, title: string) => {
    if (type === "긴급" || (title && title.includes("긴급")) || type === "CS") {
      return {
        bg: "bg-rose-100",
        text: "text-rose-600",
        icon: "🚨",
        border: "border-rose-200",
      };
    }
    if (type === "일반" || type === "비품") {
      return {
        bg: "bg-blue-100",
        text: "text-blue-600",
        icon: "📝",
        border: "border-blue-200",
      };
    }
    if (type === "기타") {
      return {
        bg: "bg-emerald-100",
        text: "text-emerald-600",
        icon: "📌",
        border: "border-emerald-200",
      };
    }
    return {
      bg: "bg-slate-100",
      text: "text-slate-600",
      icon: "📄",
      border: "border-slate-200",
    };
  };

  const allCombinedAgendas = [...agendas, ...externalEvents];

  const renderCalendarDays = () => {
    const year = calendarMonth.getFullYear();
    const month = calendarMonth.getMonth();
    const firstDay = new Date(year, month, 1).getDay();
    const daysInMonth = new Date(year, month + 1, 0).getDate();

    const days = [];
    for (let i = 0; i < firstDay; i++) {
      days.push(<div key={`empty-${i}`} className="text-center py-0.5" />);
    }

    for (let i = 1; i <= daysInMonth; i++) {
      const currentDate = new Date(year, month, i);
      const isToday =
        new Date().getDate() === i &&
        new Date().getMonth() === month &&
        new Date().getFullYear() === year;
      const isSelected =
        selectedDate &&
        selectedDate.getDate() === i &&
        selectedDate.getMonth() === month &&
        selectedDate.getFullYear() === year;

      const dayEvents = allCombinedAgendas.filter((a) => {
        if (a.isMultiDay) {
          const s = new Date(a.meeting_date);
          s.setHours(0, 0, 0, 0);
          const e = new Date(a.end_date);
          e.setHours(0, 0, 0, 0);
          return (
            currentDate.getTime() >= s.getTime() &&
            currentDate.getTime() <= e.getTime()
          );
        }
        const d = a.meeting_date
          ? new Date(a.meeting_date)
          : new Date(a.created_at);
        return (
          d.getFullYear() === year &&
          d.getMonth() === month &&
          d.getDate() === i
        );
      });

      const dotEvents = dayEvents.filter((a) => {
        if (a.isMultiDay) return false;
        if (a.isExternal) return true;
        return (
          a.source === "Meeting" &&
          ["주간 회의", "임시 회의", "상담/면담"].includes(a.type)
        );
      });
      const dayTypes = Array.from(new Set(dotEvents.map((a) => a.type)));

      const multiDayEvents = dayEvents.filter((a) => a.isMultiDay);
      let multiDayBg = null;
      if (multiDayEvents.length > 0) {
        const ev = multiDayEvents[0];
        const s = new Date(ev.meeting_date);
        s.setHours(0, 0, 0, 0);
        const e = new Date(ev.end_date);
        e.setHours(0, 0, 0, 0);
        let positionClasses = "left-[-8px] right-[-8px]";
        if (
          currentDate.getTime() === s.getTime() &&
          currentDate.getTime() === e.getTime()
        ) {
          positionClasses = "left-1 right-1 rounded-lg";
        } else if (currentDate.getTime() === s.getTime()) {
          positionClasses = "left-1 right-[-8px] rounded-l-full";
        } else if (currentDate.getTime() === e.getTime()) {
          positionClasses = "left-[-8px] right-1 rounded-r-full";
        }
        multiDayBg = (
          <div
            className={`absolute top-1/2 -translate-y-1/2 h-6 bg-purple-100 -z-10 ${positionClasses}`}
          />
        );
      }

      days.push(
        <div
          key={i}
          onClick={() =>
            setSelectedDate(isSelected ? null : new Date(year, month, i))
          }
          className="text-center py-1.5 flex flex-col items-center justify-center relative cursor-pointer hover:bg-slate-100 rounded-lg transition-colors z-0"
        >
          {multiDayBg}
          <span
            className={`text-[12px] w-6 h-6 flex items-center justify-center rounded-full transition-colors relative z-10 ${
              isSelected
                ? "bg-rose-500 text-white font-bold shadow-md"
                : isToday
                  ? "bg-brand text-white font-bold shadow-sm"
                  : "text-slate-700 font-medium"
            }`}
          >
            {i}
          </span>
          {dayTypes.length > 0 && (
            <div className="absolute bottom-0 flex gap-[2px] z-10">
              {dayTypes.map((type, idx) => (
                <span
                  key={idx}
                  className={`w-1 h-1 rounded-full ${
                    isSelected
                      ? "bg-white"
                      : getMeetingTypeTheme(type as string).dot
                  }`}
                />
              ))}
            </div>
          )}
        </div>
      );
    }
    return days;
  };

  let displayItems = selectedDate
    ? allCombinedAgendas.filter((a) => {
        if (a.isMultiDay) {
          const s = new Date(a.meeting_date);
          s.setHours(0, 0, 0, 0);
          const e = new Date(a.end_date);
          e.setHours(0, 0, 0, 0);
          const curr = new Date(selectedDate);
          curr.setHours(0, 0, 0, 0);
          return curr.getTime() >= s.getTime() && curr.getTime() <= e.getTime();
        }
        const d = a.meeting_date
          ? new Date(a.meeting_date)
          : new Date(a.created_at);
        return d.toDateString() === selectedDate.toDateString();
      })
    : allCombinedAgendas.filter((a) => {
        const d = a.isMultiDay
          ? new Date(a.end_date)
          : a.meeting_date
            ? new Date(a.meeting_date)
            : new Date(a.created_at);
        const today = new Date();
        today.setHours(0, 0, 0, 0);
        return d.getTime() >= today.getTime();
      });

  displayItems.sort((a, b) => {
    const d1 = a.meeting_date
      ? new Date(a.meeting_date).getTime()
      : new Date(a.created_at).getTime();
    const d2 = b.meeting_date
      ? new Date(b.meeting_date).getTime()
      : new Date(b.created_at).getTime();
    return d1 - d2;
  });

  if (!selectedDate) displayItems = displayItems.slice(0, 15);

  const checkAccessAndOpen = (note: any) => {
    if (note.is_secret && !currentUser.isSuperLevel) {
      const isCreator = note.created_by === currentUser.instId;
      const isAttendee =
        note.attendees &&
        note.attendees
          .split(",")
          .map((n: string) => n.trim())
          .includes(currentUser.name);
      if (!isCreator && !isAttendee) {
        alert("🔒 비밀 회의록입니다. 회의 참석자만 열람할 수 있습니다.");
        return;
      }
    }
    setViewNote(note);
  };

  if (authState !== "dashboard") {
    return (
      <div className="flex items-center justify-center p-4 h-[100dvh] bg-slate-50 font-pretendard">
        <div className="bg-white p-8 rounded-2xl shadow-xl w-full max-w-md border border-slate-100">
          <div className="text-center mb-6 flex flex-col items-center justify-center">
            <img
              src="https://kfwlmbwornivkrvoeqdh.supabase.co/storage/v1/object/public/system_images/logica_logo.png"
              className="h-10 object-contain mb-2"
              alt="Logica"
            />
            <span className="text-xs font-extrabold text-brand bg-blue-50 px-3 py-1 rounded-full">
              강사 모바일 포털 · 메신저
            </span>
          </div>

          <input
            type="text"
            value={phoneInput}
            onChange={(e) => {
              const v = e.target.value;
              if (/^[0-9-]+$/.test(v)) handlePhoneInput(v);
              else setPhoneInput(v);
            }}
            className="w-full px-4 py-3 mb-3 rounded-xl border border-slate-300 text-center font-bold outline-none focus:border-brand"
            placeholder="연락처 (010-XXXX-XXXX) 또는 아이디"
          />
          <input
            type="password"
            value={pwInput}
            onChange={(e) => setPwInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && void loginInstructor()}
            className="w-full px-4 py-3 mb-5 rounded-xl border border-slate-300 text-center font-bold outline-none focus:border-brand"
            placeholder="비밀번호"
          />
          <button
            type="button"
            disabled={loginBusy}
            onClick={() => void loginInstructor()}
            className="w-full bg-brand text-white font-bold py-3.5 rounded-xl hover:bg-blue-900 transition-colors shadow-md disabled:opacity-50"
          >
            {loginBusy ? "인증 확인 중..." : "로그인"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="text-slate-800 relative h-[100dvh] w-full overflow-hidden flex flex-col font-pretendard bg-slate-50 overscroll-none">
      {isExitModalOpen && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center p-4">
          <div className="bg-white w-full max-w-[280px] rounded-2xl flex flex-col overflow-hidden">
            <div className="p-6 text-center space-y-2">
              <div className="text-4xl mb-3">👋</div>
              <h2 className="font-bold text-lg text-slate-800">
                앱을 종료하시겠습니까?
              </h2>
            </div>
            <div className="flex border-t border-slate-200">
              <button
                type="button"
                onClick={() => {
                  setIsExitModalOpen(false);
                  window.history.replaceState(
                    { app_state: "trap" },
                    "",
                    window.location.href
                  );
                }}
                className="flex-1 py-3.5 text-slate-500 font-bold border-r border-slate-200"
              >
                취소
              </button>
              <button
                type="button"
                onClick={() => window.history.go(-2)}
                className="flex-1 py-3.5 text-rose-500 font-bold"
              >
                종료하기
              </button>
            </div>
          </div>
        </div>
      )}

      {isAiModalOpen && (
        <AiRecordModal
          onClose={() => setIsAiModalOpen(false)}
          onSuccess={() => {
            alert("회의록 저장이 완료되었습니다!");
            setIsAiModalOpen(false);
            void fetchAgendas();
          }}
        />
      )}

      <ProfileModal
        isOpen={isProfileModalOpen}
        onClose={() => setIsProfileModalOpen(false)}
        instId={currentUser.instId}
        instructorName={currentUser.name}
      />

      {viewNote && (
        <div className="fixed inset-0 bg-slate-900/60 backdrop-blur-sm z-[9999] flex items-center justify-center sm:p-4">
          <div className="bg-white w-full h-[100dvh] sm:h-auto sm:max-h-[85vh] sm:rounded-2xl shadow-2xl flex flex-col overflow-hidden">
            <div className="bg-brand p-4 text-white flex justify-between items-center shrink-0">
              <h2 className="font-bold text-[15px] flex items-center gap-2">
                📄 상세 기록 조회{" "}
                {viewNote.is_secret && (
                  <span className="text-amber-300 ml-1 text-xs">
                    🔒 비밀 회의록
                  </span>
                )}
              </h2>
              <button
                type="button"
                onClick={() => setViewNote(null)}
                className="text-white hover:text-rose-400 text-2xl font-bold leading-none"
              >
                &times;
              </button>
            </div>

            <div className="p-5 bg-slate-50 flex-1 overflow-y-auto custom-scroll flex flex-col">
              <div className="bg-white p-5 rounded-xl border border-slate-200 shadow-sm flex-1 flex flex-col relative">
                <div className="mb-4 pb-3 border-b border-slate-200">
                  <div className="flex justify-between items-start mb-2">
                    <span className="px-2 py-0.5 bg-slate-100 text-brand border-slate-200 text-xs font-bold rounded border">
                      {viewNote.type}
                    </span>
                    <span className="text-xs font-bold text-slate-400">
                      {viewNote.meeting_date
                        ? `일정: ${new Date(viewNote.meeting_date).toLocaleString("ko-KR")}`
                        : `등록일: ${new Date(viewNote.created_at).toLocaleString("ko-KR")}`}
                    </span>
                  </div>
                  <h1 className="text-lg font-bold text-slate-800 leading-snug mb-2">
                    {viewNote.title}
                  </h1>
                  {viewNote.attendees && (
                    <div className="bg-blue-50/50 p-2.5 rounded-lg border border-blue-100 text-[12px] font-bold text-brand mb-2">
                      👥 참석자: {viewNote.attendees}
                    </div>
                  )}
                </div>
                <div
                  className="prose prose-sm max-w-none text-slate-700 font-medium text-[13px] leading-relaxed"
                  dangerouslySetInnerHTML={{ __html: displayHtml }}
                />
              </div>
            </div>

            <div className="p-4 bg-white border-t border-slate-200 flex justify-between items-center shrink-0">
              <button
                type="button"
                onClick={() => {
                  setViewNote(null);
                  setIsAiModalOpen(true);
                }}
                className="px-4 py-2.5 bg-rose-50 text-rose-600 font-bold text-[13px] rounded-xl border border-rose-200 flex items-center gap-1.5"
              >
                <span>🎙️</span> 실시간 녹음
              </button>
              <button
                type="button"
                onClick={() => setViewNote(null)}
                className="px-6 py-2.5 bg-slate-800 text-white font-bold text-[13px] rounded-xl"
              >
                닫기
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 상단 고정 헤더 */}
      <header className="bg-brand px-4 py-3 flex justify-between items-center shadow-md shrink-0 z-20">
        <div className="flex items-center gap-2">
          <img
            src="https://kfwlmbwornivkrvoeqdh.supabase.co/storage/v1/object/public/system_images/logica_logo.png"
            className="h-4 object-contain brightness-0 invert"
            alt="Logica"
          />
          <span className="text-white font-bold text-xs opacity-90 border-l border-white/30 pl-2">
            {currentUser.name} {currentUser.position}
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setIsAiModalOpen(true)}
            className="text-xs font-bold text-white bg-rose-500 hover:bg-rose-600 px-2.5 py-1.5 rounded-lg shadow-xs"
            title="AI 음성 녹음"
          >
            🎙️ 녹음
          </button>
          <button
            type="button"
            onClick={() => setIsProfileModalOpen(true)}
            className="text-xs font-bold text-white bg-blue-800 hover:bg-blue-700 px-2.5 py-1.5 rounded-lg border border-blue-600"
          >
            내정보
          </button>
          <button
            type="button"
            onClick={() => void logout()}
            className="text-xs font-bold text-white/90 hover:text-white px-2 py-1.5"
          >
            로그아웃
          </button>
        </div>
      </header>

      {/* 탭별 본문 */}
      {bottomTab === "schedule" ? (
        <main className="flex-1 overflow-y-auto custom-scroll w-full mx-auto p-4 pb-24 overscroll-contain bg-slate-50">
          <div className="w-full max-w-lg mx-auto space-y-4">
            <div className="bg-white p-4 rounded-2xl shadow-xs border border-slate-200 flex items-center justify-between">
              <div>
                <div className="text-xs font-bold text-blue-600 mb-0.5">
                  {currentUser.dept}
                </div>
                <h1 className="text-base font-extrabold text-slate-800">
                  <span className="text-brand">{currentUser.name}</span> 선생님, 환영합니다!
                </h1>
              </div>
              <div className="w-11 h-11 bg-blue-50 rounded-full flex justify-center items-center text-blue-500 font-bold text-lg shrink-0 overflow-hidden border border-slate-100">
                {currentUser.profileImageUrl ? (
                  <img
                    src={getProfileImageUrl(currentUser.profileImageUrl) || ""}
                    alt="profile"
                    className="w-full h-full object-cover"
                  />
                ) : (
                  currentUser.name.charAt(0)
                )}
              </div>
            </div>

            <div className="bg-white rounded-2xl shadow-xs border border-slate-200 p-4">
              <div className="flex justify-between items-center mb-3">
                <h2 className="text-[13px] font-bold text-brand">
                  {calendarMonth.getFullYear()}년 {calendarMonth.getMonth() + 1}월
                </h2>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => void fetchGoogleEvents()}
                    className="w-6 h-6 flex items-center justify-center bg-blue-50 rounded text-blue-600 font-bold border border-blue-200"
                  >
                    🔄
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setCalendarMonth(
                        new Date(
                          calendarMonth.getFullYear(),
                          calendarMonth.getMonth() - 1,
                          1
                        )
                      )
                    }
                    className="w-6 h-6 flex items-center justify-center bg-slate-50 rounded text-slate-500 font-bold border border-slate-200"
                  >
                    ◀
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setCalendarMonth(new Date());
                      setSelectedDate(null);
                    }}
                    className="px-2 py-0.5 border border-slate-300 rounded text-xs font-bold text-slate-600 bg-white"
                  >
                    오늘
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      setCalendarMonth(
                        new Date(
                          calendarMonth.getFullYear(),
                          calendarMonth.getMonth() + 1,
                          1
                        )
                      )
                    }
                    className="w-6 h-6 flex items-center justify-center bg-slate-50 rounded text-slate-500 font-bold border border-slate-200"
                  >
                    ▶
                  </button>
                </div>
              </div>
              <div className="grid grid-cols-7 gap-y-1 bg-slate-50 p-2 rounded-xl border border-slate-100">
                {["일", "월", "화", "수", "목", "금", "토"].map((d, i) => (
                  <div
                    key={d}
                    className={`text-center text-xs font-bold mb-1 ${
                      i === 0 ? "text-rose-500" : "text-slate-400"
                    }`}
                  >
                    {d}
                  </div>
                ))}
                {renderCalendarDays()}
              </div>
            </div>

            <div className="space-y-2.5">
              <div className="flex items-center justify-between ml-1 mb-1">
                <h3 className="font-bold text-[13px] text-slate-700">
                  {selectedDate ? "선택한 날짜의 일정" : "다가오는 전체 일정"}
                </h3>
                <span className="text-xs font-bold text-slate-400">
                  {displayItems.length}건
                </span>
              </div>

              {displayItems.length === 0 ? (
                <div className="bg-white p-8 rounded-2xl border border-slate-200 text-center">
                  <span className="text-xs font-bold text-slate-400">
                    등록된 안건이나 일정이 없습니다.
                  </span>
                </div>
              ) : (
                displayItems.map((item) => {
                  const isGoogleEvent = item.isExternal;
                  const isMeetingNote =
                    item.source === "Meeting" && !isGoogleEvent;
                  const theme = isGoogleEvent
                    ? {
                        bg: "bg-purple-50",
                        text: "text-purple-600",
                        icon: "📆",
                        border: "border-purple-200",
                      }
                    : isMeetingNote
                      ? {
                          bg: "bg-brand",
                          text: "text-white",
                          icon: "📁",
                          border: "border-blue-900",
                        }
                      : getThemeColor(item.type, item.title);
                  const itemDate = item.meeting_date
                    ? new Date(item.meeting_date)
                    : new Date(item.created_at);
                  const dateDisplay =
                    item.isMultiDay && item.end_date
                      ? `${itemDate.getMonth() + 1}/${itemDate.getDate()} ~ ${
                          new Date(item.end_date).getMonth() + 1
                        }/${new Date(item.end_date).getDate()}`
                      : `${itemDate.getMonth() + 1}/${itemDate.getDate()} ${itemDate.getHours()}:${String(
                          itemDate.getMinutes()
                        ).padStart(2, "0")}`;

                  return (
                    <div
                      key={item.id}
                      onClick={() => checkAccessAndOpen(item)}
                      className="bg-white p-3.5 rounded-2xl border border-slate-200 shadow-2xs flex items-start gap-3 cursor-pointer active:scale-[0.99]"
                    >
                      <div
                        className={`w-9 h-9 rounded-full flex items-center justify-center shrink-0 text-base ${theme.bg} ${theme.text} ${theme.border}`}
                      >
                        {theme.icon}
                      </div>
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-1.5 mb-0.5">
                          {item.is_secret && <span className="text-xs">🔒</span>}
                          <h4 className="text-[13px] font-bold text-slate-800 truncate">
                            {item.title}
                          </h4>
                        </div>
                        <p className="text-xs text-slate-500 truncate mb-1">
                          {item.is_secret
                            ? "비밀 안건으로 보호됨"
                            : stripHtml(item.content)}
                        </p>
                        <div className="text-[11px] font-bold text-slate-400">
                          {dateDisplay}
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </main>
      ) : bottomTab === "staff_chat" ? (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-white">
          <InternalMessengerWorkspaceView
            engine={internalEngine}
            myInstId={currentUser.instId}
            myName={currentUser.name}
            layout="mobile"
            onMobileRoomOpenChange={setIsChatRoomOpen}
          />
        </div>
      ) : (
        <div className="flex-1 flex flex-col min-h-0 overflow-hidden bg-white">
          <ParentCounselingWorkspaceView
            engine={parentEngine}
            actor="instructor"
            layout="mobile"
            onMobileRoomOpenChange={setIsChatRoomOpen}
          />
        </div>
      )}

      {/* 하단 모바일 네비게이션 탭바 (대화방 내부 진입 시 키보드 공간 확보를 위해 자동 숨김) */}
      {!isChatRoomOpen && (
        <nav className="shrink-0 bg-white border-t border-slate-200 px-2 py-1.5 grid grid-cols-3 gap-1 z-20">
          <button
            type="button"
            onClick={() => setBottomTab("schedule")}
            className={`py-2 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-extrabold transition-colors ${
              bottomTab === "schedule"
                ? "bg-blue-50 text-brand"
                : "text-slate-500"
            }`}
          >
            <span className="text-base leading-none">📅</span>
            <span>일정·회의록</span>
          </button>

          <button
            type="button"
            disabled={!canUseInternalChat}
            onClick={() => setBottomTab("staff_chat")}
            className={`py-2 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-extrabold relative transition-colors disabled:opacity-40 ${
              bottomTab === "staff_chat"
                ? "bg-blue-50 text-brand"
                : "text-slate-500"
            }`}
          >
            <span className="text-base leading-none">💬</span>
            <span>사내 메신저</span>
            {internalEngine.unreadCount > 0 && (
              <span className="absolute top-1 right-4 px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
                {internalEngine.unreadCount > 99
                  ? "99+"
                  : internalEngine.unreadCount}
              </span>
            )}
          </button>

          <button
            type="button"
            disabled={!canUseParentChat}
            onClick={() => setBottomTab("parent_chat")}
            className={`py-2 rounded-xl flex flex-col items-center justify-center gap-0.5 text-[11px] font-extrabold relative transition-colors disabled:opacity-40 ${
              bottomTab === "parent_chat"
                ? "bg-blue-50 text-brand"
                : "text-slate-500"
            }`}
          >
            <span className="text-base leading-none">👨‍👩‍👧</span>
            <span>학부모 상담</span>
            {parentEngine.unreadCount > 0 && (
              <span className="absolute top-1 right-4 px-1.5 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold leading-none">
                {parentEngine.unreadCount > 99
                  ? "99+"
                  : parentEngine.unreadCount}
              </span>
            )}
          </button>
        </nav>
      )}
    </div>
  );
}
