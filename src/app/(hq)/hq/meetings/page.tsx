// src/app/hq/meetings/page.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useHqShell } from "@/components/hq/HqShellContext";
import HqFormattedSummaryNotesView from "@/components/hq/meetings/HqFormattedSummaryNotesView";
import HqMeetingAttendeePicker from "@/components/hq/meetings/HqMeetingAttendeePicker";
import HqPcAiRecorderModal from "@/components/hq/meetings/HqPcAiRecorderModal";
import HqPreMeetingBoardModal from "@/components/hq/meetings/HqPreMeetingBoardModal";
import HqSavedMinutesSpeakerAssigner from "@/components/hq/meetings/HqSavedMinutesSpeakerAssigner";
import HqMeetingSchedulePicker, {
  formatDurationKorean,
  formatMinutesToKoreanAmPm,
} from "@/components/hq/meetings/HqMeetingSchedulePicker";
import { hqFetch } from "@/lib/hq/clientApi";
import { notifyHqMeetingsMutated } from "@/lib/hq/meetingsRealtime";
import {
  buildDefaultPreMeetingColumns,
  getAvailablePreMeetingDeptOptions,
} from "@/lib/hq/preMeetingHelper";
import type {
  HqMeetingAttendee,
  HqMeetingItem,
  HqMeetingRsvpStatus,
  HqPreMeetingColLayout,
  HqPreMeetingDeptColumn,
} from "@/lib/hq/types";

type DateRangeMode = "14DAYS" | "THIS_MONTH" | "ALL";
type ViewMode = "LIST" | "CALENDAR";

const RSVP_META: Record<
  HqMeetingRsvpStatus,
  { label: string; badgeClass: string }
> = {
  ATTENDING: {
    label: "참석",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
  },
  MAYBE: {
    label: "미정",
    badgeClass: "bg-amber-50 text-amber-700 border-amber-200",
  },
  DECLINED: {
    label: "불참",
    badgeClass: "bg-rose-50 text-rose-700 border-rose-200",
  },
};

function formatMeetingDateTime(iso?: string | null, endIso?: string | null): string {
  if (!iso) return "일정 미정";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
  const datePart = `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()} (${
    weekdays[d.getDay()]
  })`;
  const startLabel = formatMinutesToKoreanAmPm(
    d.getHours() * 60 + d.getMinutes()
  );

  if (!endIso) return `${datePart} ${startLabel}`;
  const ed = new Date(endIso);
  if (Number.isNaN(ed.getTime())) return `${datePart} ${startLabel}`;
  const endLabel = formatMinutesToKoreanAmPm(
    ed.getHours() * 60 + ed.getMinutes()
  );
  const diffMin = Math.round((ed.getTime() - d.getTime()) / 60000);
  const durStr = diffMin > 0 ? ` (${formatDurationKorean(diffMin)})` : "";
  return `${datePart} ${startLabel} – ${endLabel}${durStr}`;
}

function getLocalTodayYmd(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
    2,
    "0"
  )}-${String(d.getDate()).padStart(2, "0")}`;
}

function getMeetingTimeState(
  m: HqMeetingItem,
  nowMs: number
): "ENDED" | "LIVE" | "UPCOMING" | "UNSCHEDULED" {
  if (!m.has_schedule || !m.start_at) return "UNSCHEDULED";
  const startMs = new Date(m.start_at).getTime();
  if (Number.isNaN(startMs)) return "UNSCHEDULED";
  const rawEndMs = m.end_at ? new Date(m.end_at).getTime() : NaN;
  const endMs =
    !Number.isNaN(rawEndMs) && rawEndMs >= startMs
      ? rawEndMs
      : startMs + 60 * 60 * 1000;
  if (nowMs >= endMs) return "ENDED";
  if (nowMs >= startMs) return "LIVE";
  return "UPCOMING";
}

export default function HqMeetingsPage() {
  const { me, members, isHrManager, isHqAdmin, companySettings } = useHqShell();

  const [meetings, setMeetings] = useState<HqMeetingItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  // 상단 툴바 & 필터 상태 (스크린샷 1:1 재현)
  const [scheduleTab, setScheduleTab] = useState<"SCHEDULED" | "UNSCHEDULED">(
    "SCHEDULED"
  );
  const [dateRangeMode, setDateRangeMode] = useState<DateRangeMode>("14DAYS");
  const [onlyHostedByMe, setOnlyHostedByMe] = useState(false);
  const [onlyToday, setOnlyToday] = useState(false);
  const [onlyMyAttendee, setOnlyMyAttendee] = useState(false);
  const [deptFilter, setDeptFilter] = useState<string>("ALL");
  const [extraFilterOpen, setExtraFilterOpen] = useState(false);

  const [searchOpen, setSearchOpen] = useState(false);
  const [keyword, setKeyword] = useState("");
  const [sortAsc, setSortAsc] = useState(false);
  const [viewMode, setViewMode] = useState<ViewMode>("LIST");
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  // 미팅 추가/수정 모달
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState<string>("");
  const [formTitle, setFormTitle] = useState("");
  const [formHasSchedule, setFormHasSchedule] = useState(true);
  const [formStartDate, setFormStartDate] = useState(getLocalTodayYmd);
  const [formStartTime, setFormStartTime] = useState("10:00");
  const [formEndTime, setFormEndTime] = useState("11:00");
  const [formScheduleDirty, setFormScheduleDirty] = useState(false);
  const [formLocation, setFormLocation] = useState("본사 회의실");
  const [formAttendees, setFormAttendees] = useState<HqMeetingAttendee[]>([]);
  const [formAgenda, setFormAgenda] = useState("");
  const [formSummary, setFormSummary] = useState("");
  const [editingSummaryRaw, setEditingSummaryRaw] = useState(false);
  const [formUsePreDoc, setFormUsePreDoc] = useState(false);
  const [formPreColLayout, setFormPreColLayout] =
    useState<HqPreMeetingColLayout>(0);
  const [formPreColumns, setFormPreColumns] = useState<
    HqPreMeetingDeptColumn[]
  >([]);

  // 다단 사전 회의록 보드 모달 상태
  const [preBoardMeetingId, setPreBoardMeetingId] = useState<string | null>(
    null
  );

  // PC 실시간 AI 녹음 스튜디오 모달 상태
  const [recorderOpen, setRecorderOpen] = useState(false);
  const [recorderTargetMeeting, setRecorderTargetMeeting] =
    useState<HqMeetingItem | null>(null);
  const [recorderApplyToForm, setRecorderApplyToForm] = useState(false);

  const openStandaloneRecorder = (target?: HqMeetingItem | null) => {
    setRecorderTargetMeeting(target || null);
    setRecorderApplyToForm(false);
    setRecorderOpen(true);
  };

  const openFormRecorder = () => {
    setRecorderTargetMeeting(editingMeeting);
    setRecorderApplyToForm(true);
    setRecorderOpen(true);
  };

  const activeMembers = useMemo(
    () => members.filter((m) => m.work_status === "재직"),
    [members]
  );

  const departments = useMemo(() => {
    const set = new Set<string>();
    activeMembers.forEach((m) => {
      if (m.department) set.add(m.department);
    });
    meetings.forEach((mtg) => {
      mtg.attendees.forEach((a) => {
        if (a.department) set.add(a.department);
      });
    });
    return Array.from(set);
  }, [activeMembers, meetings]);

  const loadMeetings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings");
      setMeetings(res.data?.meetings || []);
    } catch {
      setMeetings([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadMeetings();
    const onRemoteSync = (ev: Event) => {
      const custom = ev as CustomEvent<{ meetings?: HqMeetingItem[] }>;
      if (Array.isArray(custom.detail?.meetings)) {
        setMeetings(custom.detail.meetings);
      } else {
        loadMeetings();
      }
    };
    window.addEventListener("hq:meetings-remote-sync", onRemoteSync);
    return () => {
      window.removeEventListener("hq:meetings-remote-sync", onRemoteSync);
    };
  }, [loadMeetings]);

  const resetFilters = () => {
    setScheduleTab("SCHEDULED");
    setDateRangeMode("14DAYS");
    setOnlyHostedByMe(false);
    setOnlyToday(false);
    setOnlyMyAttendee(false);
    setDeptFilter("ALL");
    setKeyword("");
    setSortAsc(false);
  };

  const filteredMeetings = useMemo(() => {
    const todayYmd = getLocalTodayYmd();
    const now = new Date();
    const min14 = new Date(now);
    min14.setDate(now.getDate() - 14);
    min14.setHours(0, 0, 0, 0);
    const max14 = new Date(now);
    max14.setDate(now.getDate() + 14);
    max14.setHours(23, 59, 59, 999);

    const ymPrefix = todayYmd.slice(0, 7);

    const list = meetings.filter((m) => {
      if (scheduleTab === "SCHEDULED" && !m.has_schedule) return false;
      if (scheduleTab === "UNSCHEDULED" && m.has_schedule) return false;

      if (onlyHostedByMe && me) {
        if (m.organizer_id !== me.instructor_id && m.organizer_name !== me.name) {
          return false;
        }
      }

      if (onlyMyAttendee && me) {
        const hit = m.attendees.some(
          (a) => a.member_id === me.instructor_id || a.name === me.name
        );
        if (!hit) return false;
      }

      if (deptFilter !== "ALL") {
        const deptHit =
          m.organizer_dept === deptFilter ||
          m.attendees.some((a) => a.department === deptFilter);
        if (!deptHit) return false;
      }

      if (m.has_schedule && m.start_at) {
        const startDateStr = m.start_at.slice(0, 10);
        if (onlyToday && startDateStr !== todayYmd) return false;

        if (dateRangeMode === "14DAYS") {
          const dt = new Date(m.start_at);
          if (!Number.isNaN(dt.getTime()) && (dt < min14 || dt > max14)) {
            return false;
          }
        } else if (dateRangeMode === "THIS_MONTH") {
          if (!startDateStr.startsWith(ymPrefix)) return false;
        }
      } else if (onlyToday) {
        return false;
      }

      if (keyword.trim()) {
        const q = keyword.trim().toLowerCase();
        const hay = [
          m.title,
          m.organizer_name,
          m.location_or_url,
          m.agenda,
          m.summary_notes,
          ...(m.pre_meeting_columns || []).map(
            (c) => `${c.dept_name} ${c.content || ""}`
          ),
          ...m.attendees.map((a) => a.name),
        ]
          .join(" ")
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }

      return true;
    });

    list.sort((a, b) => {
      const ta = a.start_at ? new Date(a.start_at).getTime() : new Date(a.created_at).getTime();
      const tb = b.start_at ? new Date(b.start_at).getTime() : new Date(b.created_at).getTime();
      return sortAsc ? ta - tb : tb - ta;
    });

    return list;
  }, [
    meetings,
    scheduleTab,
    onlyHostedByMe,
    onlyMyAttendee,
    deptFilter,
    onlyToday,
    dateRangeMode,
    keyword,
    sortAsc,
    me,
  ]);

  const openCreateModal = () => {
    setEditingId("");
    setFormTitle("");
    setFormHasSchedule(scheduleTab === "SCHEDULED");
    setFormStartDate(getLocalTodayYmd());
    setFormStartTime("10:00");
    setFormEndTime("11:00");
    setFormScheduleDirty(true);
    setFormLocation("본사 회의실");
    setFormAttendees(
      me
        ? [
            {
              member_id: me.instructor_id,
              name: me.name,
              department: me.department,
              rsvp: "ATTENDING",
            },
          ]
        : []
    );
    setFormAgenda("");
    setFormSummary("");
    setEditingSummaryRaw(true);
    setFormUsePreDoc(false);
    setFormPreColLayout(0);
    setFormPreColumns([]);
    setModalOpen(true);
  };

  const openEditModal = (item: HqMeetingItem) => {
    setEditingId(item.id);
    setFormTitle(item.title);
    setFormHasSchedule(item.has_schedule);
    setFormScheduleDirty(false);
    if (item.start_at) {
      const d = new Date(item.start_at);
      if (!Number.isNaN(d.getTime())) {
        setFormStartDate(
          `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(
            2,
            "0"
          )}-${String(d.getDate()).padStart(2, "0")}`
        );
        setFormStartTime(
          `${String(d.getHours()).padStart(2, "0")}:${String(
            d.getMinutes()
          ).padStart(2, "0")}`
        );
        if (!item.end_at) {
          const fallbackEndMin = Math.min(
            23 * 60 + 50,
            d.getHours() * 60 + d.getMinutes() + 60
          );
          setFormEndTime(
            `${String(Math.floor(fallbackEndMin / 60)).padStart(
              2,
              "0"
            )}:${String(fallbackEndMin % 60).padStart(2, "0")}`
          );
        }
      }
    }
    if (item.end_at) {
      const ed = new Date(item.end_at);
      if (!Number.isNaN(ed.getTime())) {
        setFormEndTime(
          `${String(ed.getHours()).padStart(2, "0")}:${String(
            ed.getMinutes()
          ).padStart(2, "0")}`
        );
      }
    }
    setFormLocation(item.location_or_url || "");
    setFormAttendees(item.attendees || []);
    setFormAgenda(item.agenda || "");
    setFormSummary(item.summary_notes || "");
    setEditingSummaryRaw(!item.summary_notes?.trim());
    setFormUsePreDoc(Boolean(item.use_pre_meeting_doc));
    setFormPreColLayout(item.pre_meeting_col_layout ?? 0);
    setFormPreColumns(item.pre_meeting_columns || []);
    setModalOpen(true);
  };

  const activePreBoardMeeting = useMemo(
    () =>
      preBoardMeetingId
        ? meetings.find((m) => m.id === preBoardMeetingId) || null
        : null,
    [preBoardMeetingId, meetings]
  );

  const preMeetingDeptOptions = useMemo(
    () =>
      getAvailablePreMeetingDeptOptions(
        companySettings?.extra_settings?.org_chart_nodes,
        members
      ),
    [companySettings?.extra_settings?.org_chart_nodes, members]
  );

  const editingMeeting = useMemo(
    () => (editingId ? meetings.find((m) => m.id === editingId) || null : null),
    [editingId, meetings]
  );

  const canEditSelectedMeeting = useMemo(() => {
    if (!editingId || !editingMeeting) return true;
    if (editingMeeting.minutes_restricted) return false;
    if (isHqAdmin || (me?.rank_level ?? 0) >= 5) return true;
    if (!me) return false;
    return (
      editingMeeting.organizer_id === me.instructor_id ||
      editingMeeting.organizer_name === me.name
    );
  }, [editingId, editingMeeting, isHqAdmin, me]);

  const isSelectedMeetingRestricted = Boolean(
    editingId && editingMeeting?.minutes_restricted
  );

  const handleSaveMeeting = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!formTitle.trim()) {
      alert("미팅 제목을 입력해 주세요.");
      return;
    }
    if (formHasSchedule && !/^\d{4}-\d{2}-\d{2}$/.test(formStartDate)) {
      alert("미팅 일자를 선택해 주세요.");
      return;
    }
    setSubmitting(true);
    try {
      const keepOriginalSchedule = Boolean(
        editingId && editingMeeting && !formScheduleDirty
      );
      const normStartHm = (formStartTime || "10:00").slice(0, 5);
      const normEndHm = (formEndTime || "11:00").slice(0, 5);
      const effectiveHasSchedule = keepOriginalSchedule
        ? editingMeeting!.has_schedule
        : formHasSchedule;
      const startIso = keepOriginalSchedule
        ? editingMeeting!.start_at ?? null
        : formHasSchedule
          ? `${formStartDate}T${normStartHm}:00+09:00`
          : null;
      const endIso = keepOriginalSchedule
        ? editingMeeting!.end_at ?? null
        : formHasSchedule
          ? `${formStartDate}T${normEndHm}:00+09:00`
          : null;

      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: {
          action: "SAVE",
          id: editingId || undefined,
          title: formTitle.trim(),
          has_schedule: effectiveHasSchedule,
          start_at: startIso,
          end_at: endIso,
          location_or_url: formLocation.trim(),
          attendees: formAttendees,
          agenda: formAgenda.trim(),
          summary_notes: formSummary.trim(),
          use_pre_meeting_doc: formUsePreDoc,
          pre_meeting_col_layout: formPreColLayout,
          pre_meeting_columns: formUsePreDoc ? formPreColumns : undefined,
        },
      });
      setMeetings(res.data?.meetings || []);
      notifyHqMeetingsMutated();
      setScheduleTab(formHasSchedule ? "SCHEDULED" : "UNSCHEDULED");
      if (formHasSchedule && startIso && dateRangeMode === "14DAYS") {
        const dt = new Date(startIso);
        const now = new Date();
        const min14 = new Date(now);
        min14.setDate(now.getDate() - 14);
        min14.setHours(0, 0, 0, 0);
        const max14 = new Date(now);
        max14.setDate(now.getDate() + 14);
        max14.setHours(23, 59, 59, 999);
        if (!Number.isNaN(dt.getTime()) && (dt < min14 || dt > max14)) {
          setDateRangeMode("ALL");
        }
      }
      setModalOpen(false);
    } catch (err: any) {
      alert(err?.message || "미팅 저장 중 오류가 발생했습니다.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRsvpChange = async (
    meetingId: string,
    rsvp: HqMeetingRsvpStatus
  ) => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: { action: "RSVP", id: meetingId, rsvp },
      });
      const updatedList = res.data?.meetings || [];
      setMeetings(updatedList);
      if (editingId === meetingId) {
        const latest = updatedList.find((x) => x.id === meetingId);
        if (latest) setFormAttendees(latest.attendees);
      }
      notifyHqMeetingsMutated();
    } catch (err: any) {
      alert(err?.message || "참석 상태 변경 실패");
    }
  };

  const handleDeleteMeeting = async () => {
    if (!editingId) return;
    if (!confirm("이 미팅 일정을 삭제하시겠습니까?")) return;
    setSubmitting(true);
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: { action: "DELETE", id: editingId },
      });
      setMeetings(res.data?.meetings || []);
      notifyHqMeetingsMutated();
      setModalOpen(false);
    } catch (err: any) {
      alert(err?.message || "삭제 실패");
    } finally {
      setSubmitting(false);
    }
  };

  const cycleDateRangeMode = () => {
    if (dateRangeMode === "14DAYS") setDateRangeMode("THIS_MONTH");
    else if (dateRangeMode === "THIS_MONTH") setDateRangeMode("ALL");
    else setDateRangeMode("14DAYS");
  };

  return (
    <div className="w-full min-h-full flex-1 shrink-0 bg-white flex flex-col">
      {/* 상단 타이틀 & 액션 바 */}
      <div className="px-7 py-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <span className="text-lg">💬</span>
          <h1 className="text-[17px] font-extrabold text-slate-900">
            미팅 · 회의
          </h1>
        </div>

        <div className="flex items-center gap-2">
          {searchOpen ? (
            <div className="flex items-center gap-1.5 bg-slate-100 rounded-lg px-2.5 py-1.5">
              <span className="text-xs text-slate-400">🔍</span>
              <input
                autoFocus
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="제목, 참석자, 회의록 검색..."
                className="bg-transparent text-xs font-semibold text-slate-800 outline-none w-48"
              />
              <button
                type="button"
                onClick={() => {
                  setKeyword("");
                  setSearchOpen(false);
                }}
                className="text-xs text-slate-400 hover:text-slate-700"
              >
                ✕
              </button>
            </div>
          ) : (
            <button
              type="button"
              onClick={() => setSearchOpen(true)}
              title="검색"
              className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-500 flex items-center justify-center text-sm transition-colors"
            >
              🔍
            </button>
          )}

          <button
            type="button"
            onClick={() => setSortAsc((prev) => !prev)}
            title={
              sortAsc
                ? "과거순(오름차순) 정렬 중 — 클릭 시 최신순"
                : "최신순(내림차순) 정렬 중 — 클릭 시 과거순"
            }
            className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-500 flex items-center justify-center text-sm font-bold transition-colors"
          >
            {sortAsc ? "↑↓" : "↓↑"}
          </button>

          <button
            type="button"
            onClick={() =>
              setViewMode((prev) => (prev === "LIST" ? "CALENDAR" : "LIST"))
            }
            title={viewMode === "LIST" ? "보드/일정 카드로 보기" : "목록으로 보기"}
            className={`w-8 h-8 rounded-lg border flex items-center justify-center text-sm transition-colors ${
              viewMode === "CALENDAR"
                ? "border-slate-800 bg-slate-900 text-white"
                : "border-slate-200 bg-slate-50 text-slate-600 hover:bg-slate-100"
            }`}
          >
            {viewMode === "LIST" ? "📅" : "☰"}
          </button>

          <button
            type="button"
            onClick={() => openStandaloneRecorder(null)}
            className="px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold shadow-xs transition-colors flex items-center gap-1.5"
          >
            <span>🎙️</span>
            <span>AI 회의 녹음</span>
          </button>

          <button
            type="button"
            onClick={openCreateModal}
            className="px-3.5 py-2 rounded-lg bg-[#16a34a] hover:bg-[#15803d] text-white text-xs font-extrabold shadow-xs transition-colors flex items-center gap-1"
          >
            <span>+</span>
            <span>미팅 · 회의 추가</span>
          </button>
        </div>
      </div>

      {/* 필터 바 */}
      <div className="px-7 py-3.5 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          {/* 일정 있음 / 일정 없음 세그먼트 */}
          <div className="inline-flex rounded-lg bg-slate-100 p-0.5 border border-slate-200">
            <button
              type="button"
              onClick={() => setScheduleTab("SCHEDULED")}
              className={`px-3 py-1 rounded-md text-xs font-bold transition-all ${
                scheduleTab === "SCHEDULED"
                  ? "bg-white text-blue-600 shadow-xs ring-1 ring-blue-500/40"
                  : "text-slate-500 hover:text-slate-700"
              }`}
            >
              일정 있음
            </button>
            <button
              type="button"
              onClick={() => setScheduleTab("UNSCHEDULED")}
              className={`px-3 py-1 rounded-md text-xs font-bold transition-all ${
                scheduleTab === "UNSCHEDULED"
                  ? "bg-white text-blue-600 shadow-xs ring-1 ring-blue-500/40"
                  : "text-slate-500 hover:text-slate-700"
              }`}
            >
              일정 없음
            </button>
          </div>

          {/* 미팅 일시 필터 칩 */}
          {scheduleTab === "SCHEDULED" && (
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-xs">
              <button
                type="button"
                onClick={cycleDateRangeMode}
                className="flex items-center gap-1.5 text-slate-600 hover:text-slate-900"
              >
                <span>📅</span>
                <span className="text-slate-500 font-semibold">미팅 일시</span>
                <span className="font-extrabold text-slate-800">
                  {dateRangeMode === "14DAYS"
                    ? "오늘 ± 14일"
                    : dateRangeMode === "THIS_MONTH"
                    ? "이번 달"
                    : "전체 기간"}
                </span>
              </button>
              {dateRangeMode !== "ALL" && (
                <button
                  type="button"
                  onClick={() => setDateRangeMode("ALL")}
                  className="text-slate-400 hover:text-slate-700 ml-0.5"
                  title="기간 제한 해제"
                >
                  ✕
                </button>
              )}
            </div>
          )}

          {/* 내가 주최한 미팅 */}
          <button
            type="button"
            onClick={() => setOnlyHostedByMe((v) => !v)}
            className={`px-2.5 py-1 rounded-lg border text-xs font-semibold flex items-center gap-1.5 transition-colors ${
              onlyHostedByMe
                ? "bg-blue-50 border-blue-300 text-blue-700 font-bold"
                : "bg-slate-50 border-slate-200 text-slate-500 hover:bg-slate-100"
            }`}
          >
            <span>👤</span>
            <span>내가 주최한 미팅</span>
          </button>

          {/* 오늘 미팅 */}
          <button
            type="button"
            onClick={() => setOnlyToday((v) => !v)}
            className={`px-2.5 py-1 rounded-lg border text-xs font-semibold flex items-center gap-1.5 transition-colors ${
              onlyToday
                ? "bg-blue-50 border-blue-300 text-blue-700 font-bold"
                : "bg-slate-50 border-slate-200 text-slate-500 hover:bg-slate-100"
            }`}
          >
            <span>🕒</span>
            <span>오늘 미팅</span>
          </button>

          {onlyMyAttendee && (
            <button
              type="button"
              onClick={() => setOnlyMyAttendee(false)}
              className="px-2.5 py-1 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-700 text-xs font-bold flex items-center gap-1"
            >
              <span>🙋 내가 참석하는 미팅</span>
              <span>✕</span>
            </button>
          )}

          {deptFilter !== "ALL" && (
            <button
              type="button"
              onClick={() => setDeptFilter("ALL")}
              className="px-2.5 py-1 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-700 text-xs font-bold flex items-center gap-1"
            >
              <span>🏢 {deptFilter}</span>
              <span>✕</span>
            </button>
          )}

          {/* + 필터 추가 */}
          <div className="relative">
            <button
              type="button"
              onClick={() => setExtraFilterOpen((v) => !v)}
              className="px-2.5 py-1 rounded-lg bg-slate-50 hover:bg-slate-100 border border-slate-200 text-xs font-bold text-slate-700"
            >
              + 필터 추가
            </button>
            {extraFilterOpen && (
              <div className="absolute left-0 top-full mt-1.5 w-52 rounded-xl bg-white border border-slate-200 shadow-lg p-2 z-30 space-y-1">
                <button
                  type="button"
                  onClick={() => {
                    setOnlyMyAttendee((v) => !v);
                    setExtraFilterOpen(false);
                  }}
                  className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center justify-between"
                >
                  <span>🙋 내가 참석자인 미팅</span>
                  {onlyMyAttendee && <span className="text-emerald-600">✓</span>}
                </button>
                <div className="pt-1 border-t border-slate-100 px-3 py-1 text-[11px] font-bold text-slate-400">
                  조직별 필터
                </div>
                {departments.map((d) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => {
                      setDeptFilter(d);
                      setExtraFilterOpen(false);
                    }}
                    className="w-full text-left px-3 py-1.5 rounded-lg hover:bg-slate-50 text-xs font-semibold text-slate-700 flex items-center justify-between"
                  >
                    <span>{d}</span>
                    {deptFilter === d && (
                      <span className="text-emerald-600">✓</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={resetFilters}
          className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200/80 text-xs font-bold text-slate-600 transition-colors"
        >
          초기화
        </button>
      </div>

      {/* 본문 영역 */}
      <div className="flex-1">
        {viewMode === "LIST" ? (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-200 text-xs font-semibold text-slate-500">
                  <th className="py-3 pl-8 pr-4 w-[34%]">제목</th>
                  <th className="py-3 px-4 w-[19%]">시작 일시</th>
                  <th className="py-3 px-4 w-[14%]">참석자</th>
                  <th className="py-3 px-4 w-[21%]">사전 회의록 · AI 요약</th>
                  <th className="py-3 pl-4 pr-8 w-[12%]">참석 상태</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs">
                {loading ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="py-28 text-center text-slate-400 font-semibold"
                    >
                      미팅 목록을 불러오는 중입니다...
                    </td>
                  </tr>
                ) : filteredMeetings.length === 0 ? (
                  <tr>
                    <td
                      colSpan={5}
                      className="py-28 text-center text-[13px] font-bold text-slate-700"
                    >
                      {scheduleTab === "SCHEDULED"
                        ? "예정된 미팅이 없어요."
                        : "등록된 일정 없는 미팅이 없어요."}
                    </td>
                  </tr>
                ) : (
                  filteredMeetings.map((m) => {
                    const myAtt = me
                      ? m.attendees.find(
                          (a) =>
                            a.member_id === me.instructor_id ||
                            a.name === me.name
                        )
                      : undefined;
                    const myRsvp = myAtt?.rsvp || "ATTENDING";
                    const isUnresponded = Boolean(
                      myAtt && myAtt.responded === false
                    );
                    const timeState = getMeetingTimeState(m, nowMs);
                    const isEnded = timeState === "ENDED";
                    const isLive = timeState === "LIVE";
                    const hasStarted = isEnded || isLive;
                    const isRestricted = Boolean(m.minutes_restricted);

                    return (
                      <tr
                        key={m.id}
                        onClick={() =>
                          !isRestricted &&
                          (m.use_pre_meeting_doc ||
                            (m.pre_meeting_columns?.length ?? 0) > 0)
                            ? setPreBoardMeetingId(m.id)
                            : openEditModal(m)
                        }
                        className={`hover:bg-slate-50/80 cursor-pointer transition-colors ${
                          isEnded ? "bg-slate-50/35" : ""
                        }`}
                      >
                        <td className="py-3.5 pl-8 pr-4">
                          <div className="font-bold text-[13px] flex items-center gap-1.5 flex-wrap">
                            {isEnded && (
                              <span className="px-1.5 py-0.5 rounded bg-slate-200/80 text-slate-600 border border-slate-300/80 text-[10.5px] font-extrabold shrink-0">
                                종료됨
                              </span>
                            )}
                            {isLive && (
                              <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10.5px] font-extrabold shrink-0">
                                <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                진행중
                              </span>
                            )}
                            <span
                              className={
                                isEnded ? "text-slate-500" : "text-slate-900"
                              }
                            >
                              {m.title}
                            </span>
                            {(m.schedule_version || 1) > 1 && (
                              <span className="px-1.5 py-0.5 rounded bg-amber-50 text-amber-700 border border-amber-200 text-[10px] font-extrabold shrink-0">
                                일시변경
                              </span>
                            )}
                          </div>
                          {m.location_or_url && (
                            <div className="text-[11px] text-slate-400 mt-0.5 truncate max-w-md">
                              📍 {m.location_or_url} · 주최 {m.organizer_name}
                            </div>
                          )}
                        </td>
                        <td
                          className={`py-3.5 px-4 font-semibold whitespace-nowrap ${
                            isEnded ? "text-slate-400" : "text-slate-700"
                          }`}
                        >
                          {m.has_schedule
                            ? formatMeetingDateTime(m.start_at, m.end_at)
                            : "일정 없음"}
                        </td>
                        <td className="py-3.5 px-4">
                          <div className="flex items-center -space-x-1.5">
                            {m.attendees.slice(0, 4).map((att, idx) => (
                              <span
                                key={`${att.name}-${idx}`}
                                title={`${att.name} (${
                                  att.responded === false
                                    ? "미응답"
                                    : RSVP_META[att.rsvp].label
                                })`}
                                className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-slate-200 border-2 border-white text-[10px] font-extrabold text-slate-700"
                              >
                                {att.name.slice(-2)}
                              </span>
                            ))}
                            {m.attendees.length > 4 && (
                              <span className="inline-flex items-center justify-center w-6 h-6 rounded-full bg-slate-800 border-2 border-white text-[10px] font-bold text-white">
                                +{m.attendees.length - 4}
                              </span>
                            )}
                            <span className="ml-2.5 text-[11px] text-slate-500 font-semibold">
                              {m.attendees.length}명
                            </span>
                          </div>
                        </td>
                        <td
                          className="py-3.5 px-4"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {isRestricted ? (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              <span
                                onClick={() => openEditModal(m)}
                                className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md bg-slate-100 text-slate-600 border border-slate-200 font-bold text-[11px] cursor-pointer"
                              >
                                🔒{" "}
                                {m.has_summary_notes ||
                                m.use_pre_meeting_doc ||
                                (m.pre_meeting_col_count ?? 0) > 0
                                  ? "회의록 (참석자 전용)"
                                  : "참석자 전용"}
                              </span>
                            </div>
                          ) : (
                            <div className="flex items-center gap-1.5 flex-wrap">
                              {m.use_pre_meeting_doc ||
                              (m.pre_meeting_columns?.length ?? 0) > 0 ? (
                                <button
                                  type="button"
                                  onClick={() => setPreBoardMeetingId(m.id)}
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-sky-50 hover:bg-sky-100 text-sky-800 border border-sky-200 font-extrabold text-[11px] transition-colors"
                                >
                                  📊 사전회의록 (
                                  {
                                    (m.pre_meeting_columns || []).filter((c) =>
                                      Boolean((c.content || "").trim())
                                    ).length
                                  }
                                  /{(m.pre_meeting_columns || []).length})
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setPreBoardMeetingId(m.id)}
                                  title="부서별 다단 사전 회의록 보드 열기"
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 hover:bg-slate-200 text-slate-600 font-bold text-[11px] transition-colors"
                                >
                                  📊 사전회의록
                                </button>
                              )}
                              {m.summary_notes && (
                                <span
                                  onClick={() =>
                                    m.use_pre_meeting_doc
                                      ? setPreBoardMeetingId(m.id)
                                      : openEditModal(m)
                                  }
                                  className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-blue-50 text-blue-700 border border-blue-200 font-bold text-[11px] cursor-pointer"
                                >
                                  📝 AI·요약됨
                                </span>
                              )}
                              <button
                                type="button"
                                onClick={() => openStandaloneRecorder(m)}
                                title="이 회의를 PC 마이크·스피커폰으로 녹음 및 AI 요약"
                                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 font-extrabold text-[11px] transition-colors"
                              >
                                🎙️ 녹음
                              </button>
                            </div>
                          )}
                        </td>
                        <td
                          className="py-3.5 pl-4 pr-8"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {!myAtt ? (
                            <span className="text-[11px] text-slate-400 font-medium">
                              참석 대상 아님
                            </span>
                          ) : hasStarted ? (
                            <span
                              title="회의 시작 이후에는 참석 여부를 변경할 수 없습니다."
                              className={`inline-block px-2.5 py-1 rounded-lg border text-[11px] font-extrabold ${
                                isUnresponded
                                  ? "bg-slate-100 text-slate-500 border-slate-200"
                                  : RSVP_META[myRsvp].badgeClass
                              }`}
                            >
                              {isUnresponded
                                ? `미응답 (${isEnded ? "종료" : "마감"})`
                                : `${RSVP_META[myRsvp].label} (${
                                    isEnded ? "종료" : "마감"
                                  })`}
                            </span>
                          ) : (
                            <select
                              value={isUnresponded ? "__PENDING__" : myRsvp}
                              onChange={(e) => {
                                if (e.target.value === "__PENDING__") return;
                                handleRsvpChange(
                                  m.id,
                                  e.target.value as HqMeetingRsvpStatus
                                );
                              }}
                              className={`px-2.5 py-1 rounded-lg border text-[11px] font-extrabold outline-none cursor-pointer ${
                                isUnresponded
                                  ? "bg-slate-100 text-slate-600 border-slate-300"
                                  : RSVP_META[myRsvp].badgeClass
                              }`}
                            >
                              {isUnresponded && (
                                <option value="__PENDING__">미응답 · 선택</option>
                              )}
                              <option value="ATTENDING">참석</option>
                              <option value="MAYBE">미정</option>
                              <option value="DECLINED">불참</option>
                            </select>
                          )}
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        ) : (
          /* 카드/보드형 뷰 */
          <div className="p-7">
            {filteredMeetings.length === 0 ? (
              <div className="py-24 text-center text-[13px] font-bold text-slate-700">
                예정된 미팅이 없어요.
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
                {filteredMeetings.map((m) => {
                  const timeState = getMeetingTimeState(m, nowMs);
                  const isEnded = timeState === "ENDED";
                  const isLive = timeState === "LIVE";
                  const isRestricted = Boolean(m.minutes_restricted);
                  return (
                  <div
                    key={m.id}
                    onClick={() =>
                      !isRestricted &&
                      (m.use_pre_meeting_doc ||
                        (m.pre_meeting_columns?.length ?? 0) > 0)
                        ? setPreBoardMeetingId(m.id)
                        : openEditModal(m)
                    }
                    className={`p-4 rounded-2xl border hover:border-brand/50 hover:shadow-sm transition-all cursor-pointer space-y-2.5 ${
                      isEnded
                        ? "border-slate-200/80 bg-slate-50/50"
                        : "border-slate-200 bg-white"
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-1.5 flex-wrap min-w-0">
                        {isEnded && (
                          <span className="px-1.5 py-0.5 rounded bg-slate-200/80 text-slate-600 border border-slate-300/80 text-[10.5px] font-extrabold shrink-0">
                            종료됨
                          </span>
                        )}
                        {isLive && (
                          <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[10.5px] font-extrabold shrink-0">
                            <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                            진행중
                          </span>
                        )}
                        <h3
                          className={`text-sm font-extrabold ${
                            isEnded ? "text-slate-500" : "text-slate-900"
                          }`}
                        >
                          {m.title}
                        </h3>
                      </div>
                      <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-600 text-[11px] font-bold shrink-0">
                        {m.attendees.length}명
                      </span>
                    </div>
                    <div
                      className={`text-xs font-semibold ${
                        isEnded ? "text-slate-400" : "text-blue-600"
                      }`}
                    >
                      {m.has_schedule
                        ? formatMeetingDateTime(m.start_at, m.end_at)
                        : "일정 없음 (상시 회의록)"}
                    </div>
                    {m.location_or_url && (
                      <div className="text-xs text-slate-500 truncate">
                        📍 {m.location_or_url}
                      </div>
                    )}
                    {isRestricted ? (
                      <div className="text-xs text-slate-500 bg-slate-100/80 rounded-xl px-3 py-2 border border-slate-200 font-semibold">
                        🔒 회의록 본문은 참석 구성원만 열람할 수 있습니다.
                      </div>
                    ) : (
                      <>
                        {m.summary_notes && (
                          <p className="text-xs text-slate-600 line-clamp-2 bg-slate-50 rounded-xl p-2.5 border border-slate-100">
                            {m.summary_notes}
                          </p>
                        )}
                        <div
                          className="pt-1 flex items-center justify-end gap-1.5"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <button
                            type="button"
                            onClick={() => setPreBoardMeetingId(m.id)}
                            className="px-2.5 py-1 rounded-lg bg-sky-50 hover:bg-sky-100 border border-sky-200 text-sky-800 text-[11px] font-extrabold"
                          >
                            📊 사전회의록 보드
                          </button>
                          <button
                            type="button"
                            onClick={() => openStandaloneRecorder(m)}
                            className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-[11px] font-extrabold"
                          >
                            🎙️ PC 녹음 · AI 요약
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* 미팅 추가 / 상세 회의록 모달 */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-2xl max-h-[90vh] flex flex-col overflow-hidden">
            <div className="px-6 py-4 border-b border-slate-200 flex items-center justify-between">
              <h2 className="text-base font-extrabold text-slate-900">
                {editingId ? "미팅 상세 · 회의록 요약" : "새 미팅 추가"}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="w-8 h-8 rounded-lg hover:bg-slate-100 text-slate-500 font-bold"
              >
                ✕
              </button>
            </div>

            <form
              onSubmit={handleSaveMeeting}
              className="flex-1 overflow-y-auto p-6 space-y-4"
            >
              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  미팅 제목 *
                </label>
                <input
                  required
                  readOnly={isSelectedMeetingRestricted}
                  value={formTitle}
                  onChange={(e) => setFormTitle(e.target.value)}
                  placeholder="예: 2027 상반기 신간 기획 회의 / 주간 편집회의"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm font-semibold text-slate-900 focus:border-brand outline-none read-only:bg-slate-50"
                />
              </div>

              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={!canEditSelectedMeeting}
                    checked={formHasSchedule}
                    onChange={(e) => {
                      setFormHasSchedule(e.target.checked);
                      setFormScheduleDirty(true);
                    }}
                    className="rounded border-slate-300"
                  />
                  <span>미팅 일시 지정하기 (해제 시 &apos;일정 없음&apos; 회의록으로 보관)</span>
                </label>
              </div>

              {formHasSchedule && (
                <HqMeetingSchedulePicker
                  dateYmd={formStartDate}
                  startHm={formStartTime}
                  endHm={formEndTime}
                  disabled={!canEditSelectedMeeting}
                  onChange={({ dateYmd, startHm, endHm }) => {
                    setFormStartDate(dateYmd);
                    setFormStartTime(startHm);
                    setFormEndTime(endHm);
                    setFormScheduleDirty(true);
                  }}
                />
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  회의 장소 또는 화상 링크
                </label>
                <input
                  readOnly={isSelectedMeetingRestricted}
                  value={formLocation}
                  onChange={(e) => setFormLocation(e.target.value)}
                  placeholder="예: 본사 대회의실 / Google Meet 링크"
                  className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-xs font-semibold text-slate-800 read-only:bg-slate-50"
                />
              </div>

              {editingId &&
                editingMeeting &&
                me &&
                (() => {
                  const myAtt = editingMeeting.attendees.find(
                    (a) =>
                      a.member_id === me.instructor_id || a.name === me.name
                  );
                  if (!myAtt) return null;
                  const started = Boolean(
                    editingMeeting.has_schedule &&
                      editingMeeting.start_at &&
                      new Date(editingMeeting.start_at).getTime() <= Date.now()
                  );
                  const isUnresponded = myAtt.responded === false;

                  return (
                    <div className="rounded-xl border border-blue-200/80 bg-blue-50/50 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2">
                      <div className="text-xs font-bold text-slate-800 flex items-center gap-1.5">
                        <span>🙋 내 참석 상태</span>
                        {started && (
                          <span className="text-[11px] font-semibold text-slate-500">
                            (회의 시작됨 · 변경 마감)
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5">
                        {(
                          [
                            { code: "ATTENDING", label: "✓ 참석", activeCls: "bg-emerald-600 text-white border-emerald-600" },
                            { code: "MAYBE", label: "? 미정", activeCls: "bg-amber-500 text-white border-amber-500" },
                            { code: "DECLINED", label: "✕ 불참", activeCls: "bg-rose-600 text-white border-rose-600" },
                          ] as const
                        ).map((opt) => {
                          const active =
                            !isUnresponded && myAtt.rsvp === opt.code;
                          return (
                            <button
                              key={opt.code}
                              type="button"
                              disabled={started}
                              onClick={() =>
                                handleRsvpChange(editingMeeting.id, opt.code)
                              }
                              className={`px-2.5 py-1 rounded-lg border text-[11px] font-extrabold transition-colors disabled:opacity-50 disabled:cursor-not-allowed ${
                                active
                                  ? opt.activeCls
                                  : "bg-white text-slate-600 border-slate-200 hover:border-slate-300"
                              }`}
                            >
                              {opt.label}
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  );
                })()}

              <HqMeetingAttendeePicker
                members={members}
                orgNodes={companySettings?.extra_settings?.org_chart_nodes}
                attendees={formAttendees}
                onChange={setFormAttendees}
                showRsvpStatus={Boolean(editingId)}
                readOnly={!canEditSelectedMeeting}
              />

              {isSelectedMeetingRestricted ? (
                <div className="rounded-2xl border border-slate-200 bg-slate-50 p-6 text-center space-y-2">
                  <div className="text-2xl">🔒</div>
                  <div className="text-sm font-extrabold text-slate-800">
                    회의록 본문은 참석 구성원만 열람할 수 있습니다
                  </div>
                  <p className="text-xs text-slate-500 leading-relaxed">
                    미팅 일정과 참석 대상은 공유되지만, 사전 안건·부서별 사전 회의록·AI 음성 회의록 본문은 회의 주최자 및 참석자에게만 공개됩니다.
                  </p>
                </div>
              ) : (
                <>
                  <div>
                    <label className="block text-xs font-bold text-slate-700 mb-1">
                      사전 안건 (Agenda)
                    </label>
                    <textarea
                      rows={2}
                      value={formAgenda}
                      onChange={(e) => setFormAgenda(e.target.value)}
                      placeholder="논의할 주요 안건을 입력해 주세요."
                      className="w-full px-3.5 py-2 rounded-xl border border-slate-300 text-xs font-medium text-slate-800"
                    />
                  </div>

                  {/* 부서별 다단 사전 회의록 시트 설정 카드 */}
                  <div className="rounded-2xl border border-sky-200 bg-sky-50/45 p-4 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="inline-flex items-center gap-2 text-xs font-extrabold text-slate-900 cursor-pointer">
                        <input
                          type="checkbox"
                          disabled={!canEditSelectedMeeting}
                          checked={formUsePreDoc}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            setFormUsePreDoc(checked);
                            if (checked && formPreColumns.length === 0) {
                              setFormPreColumns(
                                buildDefaultPreMeetingColumns(
                                  companySettings?.extra_settings
                                    ?.org_chart_nodes,
                                  members
                                )
                              );
                            }
                          }}
                          className="rounded border-slate-300"
                        />
                        <span>
                          📊 부서별 다단 사전 회의록 시트 사용 (팀장·조직장 파트별 사전 작성 보드)
                        </span>
                      </label>

                      {editingId && editingMeeting && (
                        <button
                          type="button"
                          onClick={() => {
                            setModalOpen(false);
                            setPreBoardMeetingId(editingMeeting.id);
                          }}
                          className="px-2.5 py-1 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-[11px] font-extrabold"
                        >
                          📊 다단 사전 회의록 보드 열기 →
                        </button>
                      )}
                    </div>

                    {formUsePreDoc && (
                      <div className="space-y-2.5 pt-1 border-t border-sky-200/70">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-[11px]">
                          <span className="font-bold text-slate-600">
                            참여 부서 단 선택 (각 부서 조직장에게 작성 권한 자동 부여)
                          </span>
                          <div className="inline-flex items-center gap-1">
                            <span className="text-slate-500 font-semibold mr-1">
                              기본 단 배치:
                            </span>
                            {(
                              [
                                { v: 0 as HqPreMeetingColLayout, l: "시트형" },
                                { v: 2 as HqPreMeetingColLayout, l: "2단" },
                                { v: 3 as HqPreMeetingColLayout, l: "3단" },
                                { v: 4 as HqPreMeetingColLayout, l: "4단" },
                              ] as const
                            ).map((opt) => (
                              <button
                                key={opt.v}
                                type="button"
                                onClick={() => setFormPreColLayout(opt.v)}
                                className={`px-2 py-0.5 rounded border font-bold ${
                                  formPreColLayout === opt.v
                                    ? "bg-slate-900 text-white border-slate-900"
                                    : "bg-white text-slate-600 border-slate-200"
                                }`}
                              >
                                {opt.l}
                              </button>
                            ))}
                          </div>
                        </div>

                        <div className="flex flex-wrap gap-1.5">
                          {preMeetingDeptOptions.map((opt) => {
                            const active = formPreColumns.some(
                              (c) =>
                                c.dept_id === opt.deptId ||
                                c.dept_name === opt.deptName
                            );
                            return (
                              <button
                                key={opt.deptId}
                                type="button"
                                disabled={!canEditSelectedMeeting}
                                onClick={() => {
                                  setFormPreColumns((prev) => {
                                    if (active) {
                                      return prev
                                        .filter(
                                          (c) =>
                                            c.dept_id !== opt.deptId &&
                                            c.dept_name !== opt.deptName
                                        )
                                        .map((c, idx) => ({ ...c, order: idx }));
                                    }
                                    return [
                                      ...prev,
                                      {
                                        dept_id: opt.deptId,
                                        dept_name: opt.deptName,
                                        order: prev.length,
                                        writer_member_id: null,
                                        writer_member_name: null,
                                        content: "",
                                        updated_by_name: null,
                                        updated_at: null,
                                      },
                                    ];
                                  });
                                }}
                                className={`px-2.5 py-1 rounded-full border text-xs font-bold transition-colors ${
                                  active
                                    ? "bg-sky-600 text-white border-sky-600"
                                    : "bg-white text-slate-600 border-slate-200 hover:bg-slate-50"
                                }`}
                              >
                                {active ? "✓ " : "+ "}
                                {opt.deptName}
                                {opt.leaderName ? ` (${opt.leaderName})` : ""}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <label className="block text-xs font-bold text-slate-700">
                        대화 기록 · 요약 (회의록 / 결정 사항)
                      </label>
                      <div className="flex items-center gap-1.5">
                        {formSummary.trim() && (
                          <button
                            type="button"
                            onClick={() => setEditingSummaryRaw((v) => !v)}
                            className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 border border-slate-200 text-slate-700 text-[11.5px] font-bold transition-colors"
                          >
                            {editingSummaryRaw ? "📖 요약 보기" : "✏️ 직접 편집"}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={openFormRecorder}
                          className="px-3 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 border border-rose-200 text-rose-700 text-[11.5px] font-extrabold flex items-center gap-1 transition-colors"
                        >
                          <span>🎙️</span>
                          <span>실시간 녹음 · 음성파일 AI 요약 채우기</span>
                        </button>
                      </div>
                    </div>

                    <HqSavedMinutesSpeakerAssigner
                      summaryNotes={formSummary}
                      attendees={formAttendees}
                      onApplyLocal={({ nextSummaryNotes, mergedAttendees }) => {
                        setFormSummary(nextSummaryNotes);
                        if (canEditSelectedMeeting) {
                          setFormAttendees(mergedAttendees);
                        }
                      }}
                      compact
                    />

                    {!editingSummaryRaw && formSummary.trim() ? (
                      <HqFormattedSummaryNotesView
                        summaryNotes={formSummary}
                        meetingKey={editingId || "draft"}
                      />
                    ) : (
                      <textarea
                        rows={6}
                        value={formSummary}
                        onChange={(e) => setFormSummary(e.target.value)}
                        placeholder="미팅 후 주요 논의 결과와 Action Item을 기록하거나 우측 상단 [실시간 녹음 · 음성파일 AI 요약 채우기] 버튼으로 자동 작성하세요."
                        className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 text-xs font-medium text-slate-800"
                      />
                    )}
                  </div>
                </>
              )}

              <div className="pt-3 border-t border-slate-100 flex items-center justify-between">
                <div>
                  {editingId &&
                    canEditSelectedMeeting &&
                    !isSelectedMeetingRestricted && (
                      <button
                        type="button"
                        disabled={submitting}
                        onClick={handleDeleteMeeting}
                        className="px-3.5 py-2 rounded-xl border border-rose-200 text-rose-600 hover:bg-rose-50 text-xs font-bold"
                      >
                        미팅 삭제
                      </button>
                    )}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setModalOpen(false)}
                    className="px-4 py-2 rounded-xl border border-slate-300 text-slate-700 hover:bg-slate-50 text-xs font-bold"
                  >
                    닫기
                  </button>
                  {!isSelectedMeetingRestricted && (
                    <button
                      type="submit"
                      disabled={submitting}
                      className="px-5 py-2 rounded-xl bg-[#16a34a] hover:bg-[#15803d] text-white text-xs font-extrabold shadow-xs disabled:opacity-50"
                    >
                      {submitting
                        ? "저장 중..."
                        : editingId
                          ? "변경사항 저장"
                          : "미팅 등록"}
                    </button>
                  )}
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* 부서별 다단 사전 회의록 · AI 회의록 통합 보드 모달 */}
      {activePreBoardMeeting && (
        <HqPreMeetingBoardModal
          meeting={activePreBoardMeeting}
          onUpdatedMeetings={(updatedList) => {
            setMeetings(updatedList);
          }}
          onOpenAiRecorder={(mtg) => {
            openStandaloneRecorder(mtg);
          }}
          onOpenScheduleEdit={(mtg) => {
            setPreBoardMeetingId(null);
            openEditModal(mtg);
          }}
          onClose={() => setPreBoardMeetingId(null)}
        />
      )}

      {/* PC 실시간 AI 회의 녹음 · 스피커/마이크 연동 모달 */}
      {recorderOpen && (
        <HqPcAiRecorderModal
          initialTargetMeeting={recorderTargetMeeting}
          availableMeetings={meetings}
          onApplyToForm={
            recorderApplyToForm
              ? ({ formattedNotes, shortSummary, extraAttendees }) => {
                  setFormSummary((prev) =>
                    [prev.trim(), formattedNotes]
                      .filter(Boolean)
                      .join("\n\n────────────────────\n\n")
                  );
                  setEditingSummaryRaw(false);
                  setFormAgenda((prev) => prev.trim() || shortSummary);
                  if (extraAttendees && extraAttendees.length > 0 && canEditSelectedMeeting) {
                    setFormAttendees((prev) => {
                      const next = [...prev];
                      for (const att of extraAttendees) {
                        const exists = next.some(
                          (p) =>
                            (att.member_id && p.member_id === att.member_id) ||
                            p.name.trim() === att.name.trim()
                        );
                        if (!exists) next.push(att);
                      }
                      return next;
                    });
                  }
                }
              : undefined
          }
          onSaved={(updatedList) => {
            setMeetings(updatedList);
          }}
          onClose={() => setRecorderOpen(false)}
        />
      )}
    </div>
  );
}
