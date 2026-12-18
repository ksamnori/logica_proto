// src/components/hq/mobile/HqMobileCalendarTab.tsx
"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type {
  HqCalendarCategory,
  HqCalendarEventItem,
} from "@/app/api/hq/calendar/route";
import { useHqShell } from "@/components/hq/HqShellContext";
import HqFormattedSummaryNotesView from "@/components/hq/meetings/HqFormattedSummaryNotesView";
import HqMeetingAttendeePicker from "@/components/hq/meetings/HqMeetingAttendeePicker";
import HqMeetingSchedulePicker from "@/components/hq/meetings/HqMeetingSchedulePicker";
import HqPreMeetingBoardModal from "@/components/hq/meetings/HqPreMeetingBoardModal";
import HqSavedMinutesSpeakerAssigner from "@/components/hq/meetings/HqSavedMinutesSpeakerAssigner";
import { hqFetch } from "@/lib/hq/clientApi";
import {
  dismissDeliveredMeetingNotifications,
  isHqAppActivelyVisible,
} from "@/lib/hq/hqAndroidBridge";
import { notifyHqMeetingsMutated } from "@/lib/hq/meetingsRealtime";
import type {
  HqMeetingAttendee,
  HqMeetingItem,
  HqMeetingRsvpStatus,
} from "@/lib/hq/types";
import HqMobileAiRecorderSheet from "./HqMobileAiRecorderSheet";

export type CalendarSubView = "CALENDAR" | "MEETINGS";

interface Props {
  defaultSubView?: CalendarSubView;
  defaultOpenAiRecorder?: boolean;
  onJumpToLeaveRequest?: () => void;
}

type FilterTab =
  | "ALL"
  | "GOOGLE"
  | "LEAVE_WORK"
  | "PUB_MEETING"
  | "HOLIDAY_BDAY";
type GoogleSubType =
  | "MEETING"
  | "LECTURE"
  | "LEAVE"
  | "GROUP_BUY"
  | "GENERAL";

interface EventVisualMeta {
  label: string;
  icon: string;
  dotClass: string;
  badgeClass: string;
  multiBarClass: string;
  barClass: string;
}

interface GoogleStatusInfo {
  configured: boolean;
  connected: boolean;
  usingCustomHqCalendar: boolean;
  calendarTitle: string;
  error: string | null;
}

// PC 본부 홈(HqCalendarSidebar)과 동일한 달력 크기 프리셋 (기본 6줄 막대 / 압축 1줄)
const CALENDAR_SIZE = {
  normal: {
    maxLanes: 6,
    lanePx: 20,
    dayNumPx: 28,
    overflowPx: 16,
    minRowPx: 70,
  },
  compact: {
    maxLanes: 1,
    lanePx: 18,
    dayNumPx: 24,
    overflowPx: 15,
    minRowPx: 45,
  },
} as const;

const AGENDA_STEP_COUNT = 8;

const GOOGLE_SUBTYPE_META: Record<
  GoogleSubType,
  EventVisualMeta & { shortLabel: string }
> = {
  MEETING: {
    label: "구글 · 미팅/회의",
    shortLabel: "미팅·회의",
    icon: "💬",
    dotClass: "bg-blue-200 ring-1 ring-inset ring-blue-400",
    badgeClass: "bg-blue-50 text-blue-700 border-blue-200",
    multiBarClass: "bg-blue-100/80",
    barClass:
      "bg-blue-100/95 text-slate-900 ring-1 ring-inset ring-blue-200/95",
  },
  LECTURE: {
    label: "구글 · 특강",
    shortLabel: "특강",
    icon: "🎤",
    dotClass: "bg-orange-200 ring-1 ring-inset ring-orange-400",
    badgeClass: "bg-orange-50 text-orange-700 border-orange-200",
    multiBarClass: "bg-orange-100/80",
    barClass:
      "bg-orange-100/95 text-slate-900 ring-1 ring-inset ring-orange-200/95",
  },
  LEAVE: {
    label: "구글 · 연차/반차",
    shortLabel: "연차·반차",
    icon: "🌴",
    dotClass: "bg-emerald-200 ring-1 ring-inset ring-emerald-400",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
    multiBarClass: "bg-emerald-100/80",
    barClass:
      "bg-emerald-100/95 text-slate-900 ring-1 ring-inset ring-emerald-200/95",
  },
  GROUP_BUY: {
    label: "구글 · 공구",
    shortLabel: "공구",
    icon: "🛍️",
    dotClass: "bg-violet-200 ring-1 ring-inset ring-violet-400",
    badgeClass: "bg-violet-50 text-violet-700 border-violet-200",
    multiBarClass: "bg-violet-100/80",
    barClass:
      "bg-violet-100/95 text-slate-900 ring-1 ring-inset ring-violet-200/95",
  },
  GENERAL: {
    label: "구글 일정",
    shortLabel: "기타 구글",
    icon: "📆",
    dotClass: "bg-slate-200 ring-1 ring-inset ring-slate-400",
    badgeClass: "bg-slate-100 text-slate-700 border-slate-200",
    multiBarClass: "bg-slate-200/80",
    barClass:
      "bg-slate-200/85 text-slate-900 ring-1 ring-inset ring-slate-300/95",
  },
};

const CATEGORY_META: Record<HqCalendarCategory, EventVisualMeta> = {
  GOOGLE: GOOGLE_SUBTYPE_META.GENERAL,
  LEAVE: {
    label: "연차·휴가",
    icon: "🌴",
    dotClass: "bg-emerald-200 ring-1 ring-inset ring-emerald-400",
    badgeClass: "bg-emerald-50 text-emerald-700 border-emerald-200",
    multiBarClass: "bg-emerald-100/80",
    barClass:
      "bg-emerald-100/95 text-slate-900 ring-1 ring-inset ring-emerald-200/95",
  },
  REMOTE: {
    label: "유연·외근",
    icon: "🏠",
    dotClass: "bg-sky-200 ring-1 ring-inset ring-sky-400",
    badgeClass: "bg-sky-50 text-sky-700 border-sky-200",
    multiBarClass: "bg-sky-100/80",
    barClass:
      "bg-sky-100/95 text-slate-900 ring-1 ring-inset ring-sky-200/95",
  },
  MEETING: {
    label: "사내 미팅",
    icon: "💬",
    dotClass: "bg-blue-200 ring-1 ring-inset ring-blue-400",
    badgeClass: "bg-blue-50 text-blue-700 border-blue-200",
    multiBarClass: "bg-blue-100/80",
    barClass:
      "bg-blue-100/95 text-slate-900 ring-1 ring-inset ring-blue-200/95",
  },
  PUBLISHING: {
    label: "하판 마감",
    icon: "📚",
    dotClass: "bg-rose-200 ring-1 ring-inset ring-rose-400",
    badgeClass: "bg-rose-50 text-rose-700 border-rose-200",
    multiBarClass: "bg-rose-100/80",
    barClass:
      "bg-rose-100/95 text-slate-900 ring-1 ring-inset ring-rose-200/95",
  },
  HOLIDAY: {
    label: "휴무·공휴일",
    icon: "🎌",
    dotClass: "bg-red-200 ring-1 ring-inset ring-red-400",
    badgeClass: "bg-red-50 text-red-700 border-red-200",
    multiBarClass: "bg-red-100/70",
    barClass: "bg-red-100/95 text-slate-900 ring-1 ring-inset ring-red-200/95",
  },
  BIRTHDAY: {
    label: "생일",
    icon: "🎂",
    dotClass: "bg-pink-200 ring-1 ring-inset ring-pink-400",
    badgeClass: "bg-pink-50 text-pink-700 border-pink-200",
    multiBarClass: "bg-pink-100/70",
    barClass:
      "bg-pink-100/95 text-slate-900 ring-1 ring-inset ring-pink-200/95",
  },
};

function classifyGoogleEvent(ev: HqCalendarEventItem): GoogleSubType {
  const t = ev.title || "";
  if (/(연차|반반차|반차)/.test(t)) return "LEAVE";
  if (/특강/.test(t)) return "LECTURE";
  if (ev.isMultiDay && /(공구|공동구매)/.test(t)) return "GROUP_BUY";
  if (/(미팅|회의)/.test(t)) return "MEETING";
  if (/(공구|공동구매)/.test(t)) return "GROUP_BUY";
  return "GENERAL";
}

function getEventVisualMeta(ev: HqCalendarEventItem): EventVisualMeta {
  if (ev.category === "GOOGLE") {
    return GOOGLE_SUBTYPE_META[classifyGoogleEvent(ev)];
  }
  return CATEGORY_META[ev.category];
}

function toLocalYmd(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function addDaysStr(ymd: string, days: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, (d || 1) + days);
  return toLocalYmd(dt);
}

function formatKoreanDateLabel(ymd: string): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  const dow = ["일", "월", "화", "수", "목", "금", "토"][dt.getDay()];
  return `${m}월 ${d}일 (${dow})`;
}

function getWeekStartYmd(anchorYmd: string): string {
  const [y, m, d] = anchorYmd.split("-").map(Number);
  const dt = new Date(y, (m || 1) - 1, d || 1);
  return addDaysStr(anchorYmd, -dt.getDay());
}

function formatShortMonthDay(ymd: string): string {
  const [, m, d] = ymd.split("-").map(Number);
  return `${m}.${d}`;
}

function getWeekOfMonthLabel(anchorYmd: string): string {
  const [y, m, d] = anchorYmd.split("-").map(Number);
  const firstDow = new Date(y, (m || 1) - 1, 1).getDay();
  const weekIdx = Math.ceil(((d || 1) + firstDow) / 7);
  return `${y}년 ${m}월 ${weekIdx}주차`;
}

const RSVP_BUTTONS: {
  key: HqMeetingRsvpStatus;
  label: string;
  activeClass: string;
}[] = [
  {
    key: "ATTENDING",
    label: "✓ 참석",
    activeClass: "bg-emerald-600 text-white border-emerald-600",
  },
  {
    key: "MAYBE",
    label: "미정",
    activeClass: "bg-amber-500 text-white border-amber-500",
  },
  {
    key: "DECLINED",
    label: "불참",
    activeClass: "bg-rose-600 text-white border-rose-600",
  },
];

function getErrMsg(err: unknown, fallback: string): string {
  return err instanceof Error && err.message ? err.message : fallback;
}

function formatMeetingWhen(startIso?: string | null, endIso?: string | null) {
  if (!startIso) return "일정 미정";
  const d = new Date(startIso);
  if (Number.isNaN(d.getTime())) return startIso;
  const dow = ["일", "월", "화", "수", "목", "금", "토"][d.getDay()];
  const datePart = `${d.getMonth() + 1}.${d.getDate()}(${dow})`;
  const sh = `${String(d.getHours()).padStart(2, "0")}:${String(
    d.getMinutes()
  ).padStart(2, "0")}`;
  if (!endIso) return `${datePart} ${sh}`;
  const ed = new Date(endIso);
  if (Number.isNaN(ed.getTime())) return `${datePart} ${sh}`;
  const eh = `${String(ed.getHours()).padStart(2, "0")}:${String(
    ed.getMinutes()
  ).padStart(2, "0")}`;
  return `${datePart} ${sh}~${eh}`;
}

function getMobileMeetingTimeState(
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

export default function HqMobileCalendarTab({
  defaultSubView = "CALENDAR",
  defaultOpenAiRecorder = false,
  onJumpToLeaveRequest,
}: Props) {
  const { me, members, companySettings, isExternalHq, canAccessMenu } =
    useHqShell();

  const [subView, setSubView] = useState<CalendarSubView>(
    defaultOpenAiRecorder ? "MEETINGS" : defaultSubView
  );

  // PC 본부 홈과 동일한 캘린더 상태 (기본: 월간 보기, 세로형 주간 보기 전환 지원)
  const todayYmd = useMemo(() => toLocalYmd(new Date()), []);
  const [calendarViewMode, setCalendarViewMode] = useState<"WEEK" | "MONTH">(
    "MONTH"
  );
  const [weekAnchorYmd, setWeekAnchorYmd] = useState<string>(() =>
    toLocalYmd(new Date())
  );
  const [calendarMonth, setCalendarMonth] = useState<Date>(() => new Date());
  const [selectedYmd, setSelectedYmd] = useState<string | null>(null);
  const [filterTab, setFilterTab] = useState<FilterTab>("ALL");
  const [googleSubFilter, setGoogleSubFilter] = useState<GoogleSubType | null>(
    null
  );
  const [visibleCount, setVisibleCount] = useState<number>(AGENDA_STEP_COUNT);
  const [calendarCollapsed, setCalendarCollapsed] = useState(false);

  const size = calendarCollapsed ? CALENDAR_SIZE.compact : CALENDAR_SIZE.normal;
  const viewedYear = calendarMonth.getFullYear();
  const viewedMonth = calendarMonth.getMonth() + 1;

  const weekStartYmd = useMemo(
    () => getWeekStartYmd(weekAnchorYmd),
    [weekAnchorYmd]
  );
  const weekDays = useMemo(
    () => Array.from({ length: 7 }, (_, i) => addDaysStr(weekStartYmd, i)),
    [weekStartYmd]
  );
  const weekEndYmd = weekDays[6];

  const [events, setEvents] = useState<HqCalendarEventItem[]>([]);
  const [googleStatus, setGoogleStatus] = useState<GoogleStatusInfo>({
    configured: false,
    connected: false,
    usingCustomHqCalendar: false,
    calendarTitle: "Google 캘린더",
    error: null,
  });
  const [loadingCal, setLoadingCal] = useState(true);

  // 빠른 Google 캘린더 일정 추가 모달
  const [addOpen, setAddOpen] = useState(false);
  const [savingEvent, setSavingEvent] = useState(false);
  const [draft, setDraft] = useState({
    title: "",
    startDate: todayYmd,
    endDate: todayYmd,
    allDay: true,
    startTime: "10:00",
    endTime: "11:00",
    location: "",
    description: "",
  });

  // 미팅 · RSVP · AI 녹음 상태
  const [meetings, setMeetings] = useState<HqMeetingItem[]>([]);
  const [loadingMeetings, setLoadingMeetings] = useState(true);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  const [viewingMeeting, setViewingMeeting] = useState<HqMeetingItem | null>(
    null
  );
  const [mtgCreateOpen, setMtgCreateOpen] = useState(false);
  const [mTitle, setMTitle] = useState("");
  const [mDate, setMDate] = useState(todayYmd);
  const [mStart, setMStart] = useState("10:00");
  const [mEnd, setMEnd] = useState("11:00");
  const [mLoc, setMLoc] = useState("본사 회의실");
  const [mAgenda, setMAgenda] = useState("");
  const [mAttendees, setMAttendees] = useState<HqMeetingAttendee[]>([]);
  const [savingMtg, setSavingMtg] = useState(false);

  const [aiRecorderOpen, setAiRecorderOpen] = useState<boolean>(
    defaultOpenAiRecorder
  );
  const [aiTargetMeeting, setAiTargetMeeting] =
    useState<HqMeetingItem | null>(null);
  const [preMeetingTargetId, setPreMeetingTargetId] = useState<string | null>(
    null
  );
  const preMeetingTarget = useMemo(
    () => meetings.find((m) => m.id === preMeetingTargetId) || null,
    [meetings, preMeetingTargetId]
  );

  const fetchCalendar = useCallback(
    async (yr: number, mo: number, extraYm?: { yr: number; mo: number }) => {
      try {
        const requests = [
          hqFetch<{
            success: boolean;
            data: {
              googleStatus: GoogleStatusInfo;
              events: HqCalendarEventItem[];
            };
          }>(`/api/hq/calendar?year=${yr}&month=${mo}`),
        ];
        if (extraYm && (extraYm.yr !== yr || extraYm.mo !== mo)) {
          requests.push(
            hqFetch<{
              success: boolean;
              data: {
                googleStatus: GoogleStatusInfo;
                events: HqCalendarEventItem[];
              };
            }>(`/api/hq/calendar?year=${extraYm.yr}&month=${extraYm.mo}`)
          );
        }
        const results = await Promise.all(requests);
        const mergedMap = new Map<string, HqCalendarEventItem>();
        let latestStatus: GoogleStatusInfo | null = null;
        for (const res of results) {
          if (res.success && res.data) {
            if (res.data.googleStatus) latestStatus = res.data.googleStatus;
            for (const ev of res.data.events || []) {
              mergedMap.set(ev.id, ev);
            }
          }
        }
        setEvents(Array.from(mergedMap.values()));
        if (latestStatus) {
          setGoogleStatus(latestStatus);
        }
      } catch {
        // ignore transient error
      } finally {
        setLoadingCal(false);
      }
    },
    []
  );

  const fetchActiveCalendarRange = useCallback(() => {
    if (calendarViewMode === "WEEK") {
      const [sy, sm] = weekStartYmd.split("-").map(Number);
      const [ey, em] = weekEndYmd.split("-").map(Number);
      return fetchCalendar(
        sy,
        sm,
        sy !== ey || sm !== em ? { yr: ey, mo: em } : undefined
      );
    }
    return fetchCalendar(viewedYear, viewedMonth);
  }, [
    calendarViewMode,
    fetchCalendar,
    viewedMonth,
    viewedYear,
    weekEndYmd,
    weekStartYmd,
  ]);

  const fetchMeetings = useCallback(async () => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings");
      const list = res.data?.meetings || [];
      setMeetings(list);
      setViewingMeeting((prev) =>
        prev ? list.find((x) => x.id === prev.id) || prev : null
      );
    } catch {
      setMeetings([]);
    } finally {
      setLoadingMeetings(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchActiveCalendarRange();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [fetchActiveCalendarRange]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchMeetings();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [fetchMeetings]);

  useEffect(() => {
    const onRefresh = () => {
      void fetchActiveCalendarRange();
    };
    window.addEventListener("hq:approval-updated", onRefresh);
    window.addEventListener("hq:attendance-updated", onRefresh);
    return () => {
      window.removeEventListener("hq:approval-updated", onRefresh);
      window.removeEventListener("hq:attendance-updated", onRefresh);
    };
  }, [fetchCalendar, viewedMonth, viewedYear]);

  const holidayDateSet = useMemo(() => {
    const set = new Set<string>();
    for (const ev of events) {
      if (ev.category !== "HOLIDAY") continue;
      let cur = ev.startDate;
      let guard = 0;
      while (cur <= ev.endDate && guard < 30) {
        set.add(cur);
        cur = addDaysStr(cur, 1);
        guard++;
      }
    }
    return set;
  }, [events]);

  const filteredEvents = useMemo(() => {
    let base = events;
    if (filterTab === "GOOGLE") {
      base = events.filter((e) => e.category === "GOOGLE");
    } else if (filterTab === "LEAVE_WORK") {
      base = events.filter(
        (e) =>
          e.category === "LEAVE" ||
          e.category === "REMOTE" ||
          (e.category === "GOOGLE" && classifyGoogleEvent(e) === "LEAVE")
      );
    } else if (filterTab === "PUB_MEETING") {
      base = events.filter(
        (e) =>
          e.category === "PUBLISHING" ||
          e.category === "MEETING" ||
          (e.category === "GOOGLE" && classifyGoogleEvent(e) === "MEETING")
      );
    } else if (filterTab === "HOLIDAY_BDAY") {
      base = events.filter(
        (e) => e.category === "HOLIDAY" || e.category === "BIRTHDAY"
      );
    }

    if (googleSubFilter && (filterTab === "ALL" || filterTab === "GOOGLE")) {
      return base.filter(
        (e) =>
          e.category === "GOOGLE" && classifyGoogleEvent(e) === googleSubFilter
      );
    }
    return base;
  }, [events, filterTab, googleSubFilter]);

  const agendaList = useMemo(() => {
    if (selectedYmd) {
      return filteredEvents.filter(
        (ev) => ev.startDate <= selectedYmd && ev.endDate >= selectedYmd
      );
    }
    const maxFutureYmd = addDaysStr(todayYmd, 35);
    return filteredEvents.filter(
      (ev) => ev.endDate >= todayYmd && ev.startDate <= maxFutureYmd
    );
  }, [filteredEvents, selectedYmd, todayYmd]);

  const visibleAgendaList = useMemo(
    () => agendaList.slice(0, visibleCount),
    [agendaList, visibleCount]
  );
  const remainingAgendaCount = Math.max(0, agendaList.length - visibleCount);

  const openQuickAdd = (targetDate?: string) => {
    const baseDate = targetDate || selectedYmd || todayYmd;
    setDraft({
      title: "",
      startDate: baseDate,
      endDate: baseDate,
      allDay: true,
      startTime: "10:00",
      endTime: "11:00",
      location: "",
      description: "",
    });
    setAddOpen(true);
  };

  const handleCreateGoogleEvent = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!draft.title.trim()) {
      alert("일정 제목을 입력해 주세요.");
      return;
    }
    setSavingEvent(true);
    try {
      await hqFetch("/api/hq/calendar", {
        method: "POST",
        body: {
          title: draft.title.trim(),
          startDate: draft.startDate,
          endDate: draft.endDate || draft.startDate,
          startTime: draft.allDay ? "" : draft.startTime,
          endTime: draft.allDay ? "" : draft.endTime,
          location: draft.location.trim(),
          description: draft.description.trim(),
        },
      });
      setAddOpen(false);
      setLoadingCal(true);
      await fetchActiveCalendarRange();
    } catch (err: unknown) {
      alert(getErrMsg(err, "일정 등록 중 오류가 발생했습니다."));
    } finally {
      setSavingEvent(false);
    }
  };

  const handleAgendaItemClick = (ev: HqCalendarEventItem) => {
    if (ev.externalUrl) {
      window.open(ev.externalUrl, "_blank", "noopener,noreferrer");
      return;
    }
    if (ev.category === "MEETING") {
      const rawId = ev.id.replace(/^mtg-/, "");
      const mtg = meetings.find((m) => m.id === rawId);
      if (mtg) {
        setViewingMeeting(mtg);
      } else {
        setSubView("MEETINGS");
      }
      return;
    }
    if (ev.category === "LEAVE" && onJumpToLeaveRequest) {
      onJumpToLeaveRequest();
    }
  };

  const handleRsvp = async (meetingId: string, rsvp: HqMeetingRsvpStatus) => {
    try {
      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: { action: "RSVP", id: meetingId, rsvp },
      });
      const updated = res.data?.meetings || [];
      setMeetings(updated);
      notifyHqMeetingsMutated();
      setViewingMeeting((prev) =>
        prev ? updated.find((x) => x.id === prev.id) || prev : null
      );
    } catch (err: unknown) {
      alert(getErrMsg(err, "참석 상태 변경 실패"));
    }
  };

  const activeMembers = useMemo(
    () => members.filter((m) => m.work_status === "재직" && !m.is_ghost),
    [members]
  );

  const openCreateMeeting = () => {
    setMTitle("");
    setMDate(selectedYmd || todayYmd);
    setMStart("10:00");
    setMEnd("11:00");
    setMLoc("본사 회의실");
    setMAgenda("");
    setMAttendees(
      me
        ? [
            {
              member_id: me.instructor_id,
              name: me.name,
              department: me.department,
              rsvp: "ATTENDING",
              responded: true,
            },
          ]
        : []
    );
    setMtgCreateOpen(true);
  };

  const handleSaveMeeting = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!mTitle.trim()) {
      alert("미팅 제목을 입력해 주세요.");
      return;
    }
    setSavingMtg(true);
    try {
      const attendees: HqMeetingAttendee[] = mAttendees;

      const res = await hqFetch<{
        success: boolean;
        data: { meetings: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: {
          action: "SAVE",
          title: mTitle.trim(),
          has_schedule: true,
          start_at: `${mDate}T${mStart}:00+09:00`,
          end_at: `${mDate}T${mEnd}:00+09:00`,
          location_or_url: mLoc.trim(),
          attendees,
          agenda: mAgenda.trim(),
          summary_notes: "",
        },
      });
      setMeetings(res.data?.meetings || []);
      notifyHqMeetingsMutated();
      setMtgCreateOpen(false);
      void fetchCalendar(viewedYear, viewedMonth);
    } catch (err: unknown) {
      alert(getErrMsg(err, "미팅 생성 실패"));
    } finally {
      setSavingMtg(false);
    }
  };

  // 미팅 상세를 열거나 '미팅 · AI 회의록' 탭을 확인하면 상단바 미팅 푸시 알림 자동 제거
  useEffect(() => {
    const syncMeetingTray = () => {
      if (!isHqAppActivelyVisible()) return;
      if (viewingMeeting) {
        void dismissDeliveredMeetingNotifications({
          meetingId: viewingMeeting.id,
          meetingTitle: viewingMeeting.title,
        });
      }
      if (subView === "MEETINGS" && !loadingMeetings) {
        void dismissDeliveredMeetingNotifications({
          clearAllMeetings: true,
        });
      }
    };
    syncMeetingTray();
    document.addEventListener("visibilitychange", syncMeetingTray);
    window.addEventListener("focus", syncMeetingTray);
    window.addEventListener("hq:app-visibility-change", syncMeetingTray);
    return () => {
      document.removeEventListener("visibilitychange", syncMeetingTray);
      window.removeEventListener("focus", syncMeetingTray);
      window.removeEventListener("hq:app-visibility-change", syncMeetingTray);
    };
  }, [loadingMeetings, subView, viewingMeeting]);

  const sortedMeetings = useMemo(() => {
    return [...meetings].sort((a, b) => {
      const ta = a.start_at
        ? new Date(a.start_at).getTime()
        : new Date(a.created_at).getTime();
      const tb = b.start_at
        ? new Date(b.start_at).getTime()
        : new Date(b.created_at).getTime();
      return tb - ta;
    });
  }, [meetings]);

  return (
    <div className="flex-1 flex flex-col min-h-0 overflow-hidden">
      {/* 상단 뷰 스위치 */}
      <div className="bg-white border-b border-slate-200 px-4 py-2.5 shrink-0">
        <div className="grid grid-cols-2 rounded-xl bg-slate-100 p-1">
          <button
            type="button"
            onClick={() => setSubView("CALENDAR")}
            className={`py-2 rounded-lg text-[13.5px] font-extrabold transition-all ${
              subView === "CALENDAR"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-500"
            }`}
          >
            📆 통합 캘린더
          </button>
          <button
            type="button"
            onClick={() => setSubView("MEETINGS")}
            className={`py-2 rounded-lg text-[13.5px] font-extrabold transition-all ${
              subView === "MEETINGS"
                ? "bg-white text-slate-900 shadow-xs"
                : "text-slate-500"
            }`}
          >
            🤝 미팅 · 회의 ({meetings.length})
          </button>
        </div>
      </div>

      {/* =================================================================== */}
      {/* 뷰 A: PC 본부 홈(HqCalendarSidebar)과 동일한 형태의 막대형 통합 캘린더 */}
      {/* =================================================================== */}
      {subView === "CALENDAR" ? (
        <div className="flex-1 overflow-y-auto px-3 py-3 pb-8">
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden flex flex-col">
            {/* 1) 상단 타이틀 & Google 연동 배지 */}
            {!calendarCollapsed && (
              <div className="px-3.5 py-2.5 border-b border-slate-200 bg-slate-50/70 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[15px] font-extrabold text-slate-900 whitespace-nowrap">
                    📅 {isExternalHq ? "사내 통합 캘린더" : "본부 통합 캘린더"}
                  </span>
                  {googleStatus.connected && (
                    <span
                      title={googleStatus.calendarTitle}
                      className="px-1.5 py-0.5 rounded-full bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11.5px] leading-4 font-extrabold whitespace-nowrap"
                    >
                      Google 연동
                    </span>
                  )}
                </div>

                <button
                  type="button"
                  onClick={() => openQuickAdd()}
                  className="px-2.5 py-1 rounded-lg bg-slate-900 active:bg-slate-800 text-white text-[12.5px] font-extrabold shrink-0 transition-colors"
                >
                  + 일정
                </button>
              </div>
            )}

            {/* 2) 주간/월간 전환 + 날짜 이동 네비게이션 */}
            <div className="px-3.5 py-2 border-b border-slate-100 flex flex-wrap items-center justify-between gap-2 bg-white">
              <div className="min-w-0">
                <h3 className="text-[14.5px] font-extrabold text-slate-800 tracking-tight whitespace-nowrap">
                  {calendarViewMode === "WEEK"
                    ? `${formatShortMonthDay(weekStartYmd)}(일) ~ ${formatShortMonthDay(weekEndYmd)}(토)`
                    : `${viewedYear}년 ${viewedMonth}월`}
                </h3>
                {calendarViewMode === "WEEK" && (
                  <div className="text-[11px] font-bold text-slate-400 leading-tight">
                    {getWeekOfMonthLabel(weekAnchorYmd)}
                  </div>
                )}
              </div>
              <div className="flex items-center gap-1">
                <div className="inline-flex rounded-lg bg-slate-100 p-0.5 border border-slate-200/80 mr-0.5">
                  <button
                    type="button"
                    onClick={() => {
                      const [wy, wm] = weekAnchorYmd.split("-").map(Number);
                      setCalendarMonth(new Date(wy, (wm || 1) - 1, 1));
                      setCalendarViewMode("MONTH");
                    }}
                    className={`px-2 h-6 rounded-md text-[11.5px] font-extrabold transition-all ${
                      calendarViewMode === "MONTH"
                        ? "bg-slate-900 text-white shadow-2xs"
                        : "text-slate-500"
                    }`}
                  >
                    월간
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      const target = selectedYmd || todayYmd;
                      setWeekAnchorYmd(target);
                      setCalendarViewMode("WEEK");
                      setCalendarCollapsed(false);
                    }}
                    className={`px-2 h-6 rounded-md text-[11.5px] font-extrabold transition-all ${
                      calendarViewMode === "WEEK"
                        ? "bg-slate-900 text-white shadow-2xs"
                        : "text-slate-500"
                    }`}
                  >
                    주간
                  </button>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setLoadingCal(true);
                    void fetchActiveCalendarRange();
                  }}
                  title="일정 동기화 새로고침"
                  className="w-7 h-7 flex items-center justify-center rounded-md border border-blue-200 bg-blue-50 text-blue-600 text-[12px] font-bold"
                >
                  <span className={loadingCal ? "animate-spin inline-block" : ""}>
                    🔄
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLoadingCal(true);
                    setVisibleCount(AGENDA_STEP_COUNT);
                    if (calendarViewMode === "WEEK") {
                      const prevWeek = addDaysStr(weekAnchorYmd, -7);
                      setWeekAnchorYmd(prevWeek);
                      const [py, pm] = prevWeek.split("-").map(Number);
                      setCalendarMonth(new Date(py, (pm || 1) - 1, 1));
                    } else {
                      setCalendarMonth(new Date(viewedYear, viewedMonth - 2, 1));
                    }
                  }}
                  className="w-7 h-7 flex items-center justify-center rounded-md border border-slate-200 bg-slate-50 text-slate-600 text-[11px] font-bold"
                >
                  ◀
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const now = new Date();
                    const nowYmd = toLocalYmd(now);
                    if (
                      now.getFullYear() !== viewedYear ||
                      now.getMonth() + 1 !== viewedMonth ||
                      weekAnchorYmd !== nowYmd
                    ) {
                      setLoadingCal(true);
                    }
                    setWeekAnchorYmd(nowYmd);
                    setCalendarMonth(now);
                    setSelectedYmd(null);
                    setVisibleCount(AGENDA_STEP_COUNT);
                  }}
                  className="px-2 h-7 rounded-md border border-slate-300 bg-white text-[12px] font-bold text-slate-700"
                >
                  오늘
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setLoadingCal(true);
                    setVisibleCount(AGENDA_STEP_COUNT);
                    if (calendarViewMode === "WEEK") {
                      const nextWeek = addDaysStr(weekAnchorYmd, 7);
                      setWeekAnchorYmd(nextWeek);
                      const [ny, nm] = nextWeek.split("-").map(Number);
                      setCalendarMonth(new Date(ny, (nm || 1) - 1, 1));
                    } else {
                      setCalendarMonth(new Date(viewedYear, viewedMonth, 1));
                    }
                  }}
                  className="w-7 h-7 flex items-center justify-center rounded-md border border-slate-200 bg-slate-50 text-slate-600 text-[11px] font-bold"
                >
                  ▶
                </button>
                {calendarViewMode === "MONTH" && calendarCollapsed && (
                  <button
                    type="button"
                    onClick={() => openQuickAdd()}
                    className="w-7 h-7 flex items-center justify-center rounded-md bg-slate-900 text-white text-[13.5px] font-extrabold"
                  >
                    +
                  </button>
                )}
                {calendarViewMode === "MONTH" && (
                  <button
                    type="button"
                    onClick={() => setCalendarCollapsed((prev) => !prev)}
                    className="px-2 h-7 rounded-md border border-slate-200 bg-white text-[11.5px] font-bold text-slate-500 whitespace-nowrap"
                  >
                    {calendarCollapsed ? "펼치기 ▼" : "접기 ▲"}
                  </button>
                )}
              </div>
            </div>

            {/* 3) 카테고리 빠른 필터 + 구글 세부 범례 (PC 본부 홈과 동일) */}
            {!calendarCollapsed && (
              <div className="px-3 py-1.5 border-b border-slate-100 flex flex-wrap items-center gap-1 bg-white">
                {(
                  [
                    { id: "ALL", label: "전체" },
                    ...(googleStatus.connected
                      ? ([{ id: "GOOGLE", label: "📆 구글" }] as {
                          id: FilterTab;
                          label: string;
                        }[])
                      : []),
                    { id: "LEAVE_WORK", label: "🌴 휴가·외근" },
                    {
                      id: "PUB_MEETING",
                      label: canAccessMenu("/hq/publishing")
                        ? "📚 하판·미팅"
                        : "💬 사내 미팅",
                    },
                    { id: "HOLIDAY_BDAY", label: "🎌 공휴·생일" },
                  ] as { id: FilterTab; label: string }[]
                ).map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      setFilterTab(t.id);
                      setVisibleCount(AGENDA_STEP_COUNT);
                      if (t.id !== "ALL" && t.id !== "GOOGLE") {
                        setGoogleSubFilter(null);
                      }
                    }}
                    className={`px-2 py-0.5 rounded-md text-[12.5px] leading-5 font-bold whitespace-nowrap transition-colors ${
                      filterTab === t.id
                        ? "bg-slate-900 text-white shadow-2xs"
                        : "bg-slate-100 text-slate-600"
                    }`}
                  >
                    {t.label}
                  </button>
                ))}

                {googleStatus.connected &&
                  (filterTab === "ALL" || filterTab === "GOOGLE") &&
                  (
                    [
                      "MEETING",
                      "LECTURE",
                      "LEAVE",
                      "GROUP_BUY",
                      "GENERAL",
                    ] as GoogleSubType[]
                  ).map((sub) => {
                    const sm = GOOGLE_SUBTYPE_META[sub];
                    const active = googleSubFilter === sub;
                    return (
                      <button
                        key={sub}
                        type="button"
                        onClick={() => {
                          setGoogleSubFilter((prev) =>
                            prev === sub ? null : sub
                          );
                          setVisibleCount(AGENDA_STEP_COUNT);
                        }}
                        className={`inline-flex items-center gap-1 px-1.5 py-0.5 rounded-md border text-[11.5px] leading-5 font-bold transition-all ${
                          active
                            ? `${sm.badgeClass} ring-1 ring-slate-900/20 shadow-2xs`
                            : "bg-slate-50/80 border-slate-200/80 text-slate-600"
                        }`}
                      >
                        <span
                          className={`w-2 h-2 rounded-[2px] shrink-0 ${sm.dotClass}`}
                        />
                        <span>{sm.shortLabel}</span>
                      </button>
                    );
                  })}
              </div>
            )}

            {/* 4) 주간 세로 배열 보기 (기본) 또는 월간 멀티 레인 막대 달력 그리드 */}
            {calendarViewMode === "WEEK" ? (
              <div className="divide-y divide-slate-200 bg-white">
                {weekDays.map((ymd, idx) => {
                  const [, mNum, dNum] = ymd.split("-").map(Number);
                  const dowLabel = ["일", "월", "화", "수", "목", "금", "토"][
                    idx
                  ];
                  const isToday = ymd === todayYmd;
                  const isHoliday = holidayDateSet.has(ymd);
                  const isSun = idx === 0;
                  const isSat = idx === 6;
                  const showMonthTag = idx === 0 || dNum === 1;

                  const dayEvents = filteredEvents
                    .filter((ev) => ev.startDate <= ymd && ev.endDate >= ymd)
                    .sort((a, b) => {
                      const aAll = !a.timeLabel || a.timeLabel === "종일";
                      const bAll = !b.timeLabel || b.timeLabel === "종일";
                      if (aAll !== bAll) return aAll ? -1 : 1;
                      return (a.timeLabel || "").localeCompare(
                        b.timeLabel || ""
                      );
                    });

                  return (
                    <div
                      key={ymd}
                      className={`flex items-stretch min-h-[64px] transition-colors ${
                        isToday ? "bg-blue-50/45" : "bg-white"
                      }`}
                    >
                      {/* 좌측 세로 날짜 셀 */}
                      <button
                        type="button"
                        onClick={() => openQuickAdd(ymd)}
                        title={`${mNum}월 ${dNum}일 일정 추가`}
                        className={`w-[60px] shrink-0 py-2.5 px-1.5 border-r border-slate-200/80 flex flex-col items-center justify-start gap-0.5 active:bg-slate-100 ${
                          isToday ? "bg-blue-50/80" : "bg-slate-50/50"
                        }`}
                      >
                        {showMonthTag && (
                          <span className="text-[10px] font-extrabold text-slate-400 leading-none mb-0.5">
                            {mNum}월
                          </span>
                        )}
                        <span
                          className={`text-[11px] font-extrabold leading-none ${
                            isToday
                              ? "text-brand"
                              : isHoliday || isSun
                                ? "text-rose-500"
                                : isSat
                                  ? "text-blue-600"
                                  : "text-slate-500"
                          }`}
                        >
                          {dowLabel}
                        </span>
                        <span
                          className={`w-7 h-7 rounded-full flex items-center justify-center text-[13.5px] font-extrabold mt-0.5 ${
                            isToday
                              ? "bg-brand text-white shadow-xs"
                              : isHoliday || isSun
                                ? "text-rose-600"
                                : isSat
                                  ? "text-blue-700"
                                  : "text-slate-800"
                          }`}
                        >
                          {dNum}
                        </span>
                        {isToday && (
                          <span className="text-[9.5px] font-extrabold text-brand leading-none">
                            오늘
                          </span>
                        )}
                      </button>

                      {/* 우측 해당 날짜 일정 목록 */}
                      <div className="flex-1 min-w-0 py-2 px-2.5 flex flex-col justify-center gap-1.5">
                        {loadingCal && events.length === 0 ? (
                          <span className="text-[12px] text-slate-400 font-medium">
                            불러오는 중...
                          </span>
                        ) : dayEvents.length === 0 ? (
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[12px] text-slate-300 font-medium">
                              일정 없음
                            </span>
                            <button
                              type="button"
                              onClick={() => openQuickAdd(ymd)}
                              className="px-2 py-0.5 rounded-md border border-slate-200 bg-slate-50 text-slate-500 text-[11px] font-bold active:bg-slate-100"
                            >
                              + 추가
                            </button>
                          </div>
                        ) : (
                          dayEvents.map((ev) => {
                            const meta = getEventVisualMeta(ev);
                            const clickable = Boolean(
                              ev.externalUrl ||
                                ev.category === "MEETING" ||
                                (ev.category === "LEAVE" &&
                                  onJumpToLeaveRequest)
                            );
                            return (
                              <div
                                key={`${ymd}-${ev.id}`}
                                onClick={() =>
                                  clickable && handleAgendaItemClick(ev)
                                }
                                className={`rounded-xl border px-2.5 py-1.5 flex items-start gap-2 transition-colors ${meta.badgeClass} ${
                                  clickable
                                    ? "cursor-pointer active:opacity-80"
                                    : ""
                                }`}
                              >
                                <span className="text-[13px] leading-snug shrink-0 mt-0.5">
                                  {meta.icon}
                                </span>
                                <div className="min-w-0 flex-1">
                                  <div className="flex items-center justify-between gap-1.5">
                                    <span className="text-[13px] font-extrabold text-slate-900 leading-snug break-words">
                                      {ev.title}
                                    </span>
                                    <span className="text-[11px] font-bold text-slate-500 shrink-0 whitespace-nowrap">
                                      {ev.timeLabel ||
                                        (ev.isMultiDay ? "연속" : "종일")}
                                    </span>
                                  </div>
                                  {ev.subtitle && (
                                    <div className="text-[11.5px] text-slate-600 truncate mt-0.5">
                                      {ev.subtitle}
                                    </div>
                                  )}
                                </div>
                              </div>
                            );
                          })
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            ) : (
            <div className="border-b border-slate-300 bg-white select-none">
              <div className="grid grid-cols-7 border-b border-slate-300 bg-slate-50/60">
                {["일", "월", "화", "수", "목", "금", "토"].map((dow, idx) => (
                  <div
                    key={dow}
                    className={`py-1 text-center text-[12.5px] font-extrabold border-r border-slate-300/80 last:border-r-0 ${
                      idx === 0
                        ? "text-rose-500"
                        : idx === 6
                          ? "text-blue-600"
                          : "text-slate-500"
                    }`}
                  >
                    {dow}
                  </div>
                ))}
              </div>

              {(() => {
                const firstYmd = `${viewedYear}-${String(viewedMonth).padStart(
                  2,
                  "0"
                )}-01`;
                const firstDow = new Date(
                  viewedYear,
                  viewedMonth - 1,
                  1
                ).getDay();
                const daysInMonth = new Date(
                  viewedYear,
                  viewedMonth,
                  0
                ).getDate();
                const totalCells = Math.ceil((firstDow + daysInMonth) / 7) * 7;
                const gridStart = addDaysStr(firstYmd, -firstDow);
                const monthPrefix = firstYmd.slice(0, 7);

                const weeks: string[][] = [];
                for (let i = 0; i < totalCells; i += 7) {
                  weeks.push(
                    Array.from({ length: 7 }, (_, j) =>
                      addDaysStr(gridStart, i + j)
                    )
                  );
                }

                return (
                  <div className="divide-y divide-slate-400/80">
                    {weeks.map((wd) => {
                      const weekStart = wd[0];
                      const weekEnd = wd[6];

                      const weekItems = filteredEvents
                        .filter(
                          (ev) =>
                            ev.endDate >= weekStart && ev.startDate <= weekEnd
                        )
                        .filter(
                          (ev) =>
                            !calendarCollapsed ||
                            ev.category !== "GOOGLE" ||
                            classifyGoogleEvent(ev) !== "GROUP_BUY"
                        )
                        .map((ev) => {
                          const colStart =
                            ev.startDate < weekStart
                              ? 0
                              : wd.indexOf(ev.startDate);
                          const colEnd =
                            ev.endDate > weekEnd ? 6 : wd.indexOf(ev.endDate);
                          return {
                            ev,
                            colStart: Math.max(0, colStart),
                            colEnd: Math.max(0, colEnd),
                          };
                        })
                        .sort((a, b) => {
                          const aMulti = a.ev.isMultiDay ? 1 : 0;
                          const bMulti = b.ev.isMultiDay ? 1 : 0;
                          if (aMulti !== bMulti) return bMulti - aMulti;
                          const aSpan = a.colEnd - a.colStart;
                          const bSpan = b.colEnd - b.colStart;
                          if (aSpan !== bSpan) return bSpan - aSpan;
                          if (a.colStart !== b.colStart)
                            return a.colStart - b.colStart;
                          const aHol = a.ev.category === "HOLIDAY" ? 0 : 1;
                          const bHol = b.ev.category === "HOLIDAY" ? 0 : 1;
                          return aHol - bHol;
                        });

                      const lanes: boolean[][] = [];
                      const placed: {
                        ev: HqCalendarEventItem;
                        colStart: number;
                        colEnd: number;
                        lane: number;
                      }[] = [];
                      const overflowByCol = [0, 0, 0, 0, 0, 0, 0];

                      for (const item of weekItems) {
                        let laneIdx = -1;
                        for (let l = 0; l < lanes.length; l++) {
                          let free = true;
                          for (let c = item.colStart; c <= item.colEnd; c++) {
                            if (lanes[l][c]) {
                              free = false;
                              break;
                            }
                          }
                          if (free) {
                            laneIdx = l;
                            break;
                          }
                        }
                        if (laneIdx === -1) {
                          lanes.push([
                            false,
                            false,
                            false,
                            false,
                            false,
                            false,
                            false,
                          ]);
                          laneIdx = lanes.length - 1;
                        }
                        for (let c = item.colStart; c <= item.colEnd; c++) {
                          lanes[laneIdx][c] = true;
                        }
                        if (laneIdx < size.maxLanes) {
                          placed.push({ ...item, lane: laneIdx });
                        } else {
                          for (let c = item.colStart; c <= item.colEnd; c++) {
                            overflowByCol[c] += 1;
                          }
                        }
                      }

                      const usedLanes = Math.min(size.maxLanes, lanes.length);
                      const hasOverflow = overflowByCol.some((n) => n > 0);
                      const laneAreaPx = usedLanes * size.lanePx;
                      const rowHeightPx = Math.max(
                        size.minRowPx,
                        size.dayNumPx +
                          laneAreaPx +
                          (hasOverflow ? size.overflowPx : 4)
                      );

                      return (
                        <div
                          key={weekStart}
                          className="relative transition-[height] duration-200 ease-out"
                          style={{ height: `${rowHeightPx}px` }}
                        >
                          <div className="absolute inset-0 grid grid-cols-7">
                            {wd.map((ymd, idx) => {
                              const inMonth = ymd.slice(0, 7) === monthPrefix;
                              const isToday = ymd === todayYmd;
                              const isSelected = ymd === selectedYmd;
                              const isHoliday = holidayDateSet.has(ymd);
                              const numColor = isSelected
                                ? "bg-slate-900 text-white font-extrabold shadow-sm"
                                : isToday
                                  ? "bg-brand text-white font-extrabold shadow-xs"
                                  : isHoliday || idx === 0
                                    ? "text-rose-500 font-bold"
                                    : idx === 6
                                      ? "text-blue-600 font-semibold"
                                      : "text-slate-700 font-semibold";
                              return (
                                <button
                                  key={ymd}
                                  type="button"
                                  onClick={() => {
                                    setSelectedYmd((prev) =>
                                      prev === ymd ? null : ymd
                                    );
                                    setVisibleCount(AGENDA_STEP_COUNT);
                                  }}
                                  className={`relative flex flex-col items-center pt-1 border-r border-slate-300/80 last:border-r-0 active:bg-slate-50/90 transition-colors ${
                                    isSelected
                                      ? "bg-blue-50/70 ring-1 ring-inset ring-brand/35"
                                      : isToday
                                        ? "bg-amber-50/55 ring-1 ring-inset ring-brand/20"
                                        : ""
                                  } ${inMonth ? "" : "bg-slate-50/45"}`}
                                >
                                  <span
                                    className={`text-[13px] w-7 h-7 flex items-center justify-center rounded-full ${numColor} ${
                                      inMonth ? "" : "opacity-45"
                                    }`}
                                  >
                                    {Number(ymd.slice(8, 10))}
                                  </span>
                                  {overflowByCol[idx] > 0 && (
                                    <span className="absolute bottom-0 inset-x-0 text-center text-[11.5px] font-extrabold text-slate-500 leading-[15px]">
                                      +{overflowByCol[idx]}
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>

                          {usedLanes > 0 && (
                            <div
                              className="absolute inset-x-0 grid grid-cols-7 pointer-events-none"
                              style={{
                                top: `${size.dayNumPx}px`,
                                gridTemplateRows: `repeat(${usedLanes}, ${size.lanePx}px)`,
                              }}
                            >
                              {placed.map(({ ev, colStart, colEnd, lane }) => {
                                const roundL = ev.startDate >= weekStart;
                                const roundR = ev.endDate <= weekEnd;
                                const vMeta = getEventVisualMeta(ev);
                                return (
                                  <div
                                    key={`${ev.id}-${weekStart}`}
                                    data-cal-fixed-bar="1"
                                    style={{
                                      gridColumn: `${colStart + 1} / ${
                                        colEnd + 2
                                      }`,
                                      gridRow: `${lane + 1}`,
                                    }}
                                    className={`h-[17px] self-center px-1 text-[11px] leading-[17px] font-bold truncate shadow-[0_1px_1px_rgba(15,23,42,0.06)] ${
                                      vMeta.barClass
                                    } ${ev.statusLabel ? "opacity-60" : ""} ${
                                      roundL ? "rounded-l-[4px] ml-[2px]" : ""
                                    } ${
                                      roundR ? "rounded-r-[4px] mr-[2px]" : ""
                                    }`}
                                  >
                                    {ev.title}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
            )}

            {/* 5) 하단 일정 타임라인 목록 (월간 보기에서 날짜별/다가오는 일정 2줄 컴팩트 표시) */}
            {calendarViewMode === "MONTH" && (
            <div className="flex flex-col bg-slate-50/60 p-2.5">
              <div className="flex items-center justify-between mb-1.5 px-0.5">
                <h4 className="text-[13px] font-extrabold text-slate-800">
                  {selectedYmd
                    ? `${formatKoreanDateLabel(selectedYmd)} 일정 (${
                        agendaList.length
                      })`
                    : `오늘 · 다가오는 일정 (${agendaList.length})`}
                </h4>
                {selectedYmd && (
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedYmd(null);
                      setVisibleCount(AGENDA_STEP_COUNT);
                    }}
                    className="text-[12px] font-bold text-brand"
                  >
                    전체 다가오는 일정
                  </button>
                )}
              </div>

              <div className="flex flex-col gap-1.5">
                {loadingCal && events.length === 0 ? (
                  <div className="py-8 text-center text-[12.5px] font-bold text-slate-400">
                    캘린더 일정을 불러오는 중입니다...
                  </div>
                ) : agendaList.length === 0 ? (
                  <div className="py-8 text-center space-y-1">
                    <div className="text-[19px]">🗓️</div>
                    <p className="text-[12.5px] font-bold text-slate-400">
                      {selectedYmd
                        ? "선택한 날짜에 등록된 일정이 없습니다."
                        : "예정된 주요 일정이 없습니다."}
                    </p>
                  </div>
                ) : (
                  <>
                    {visibleAgendaList.map((ev) => {
                      const meta = getEventVisualMeta(ev);
                      const clickable = Boolean(
                        ev.externalUrl ||
                          ev.category === "MEETING" ||
                          (ev.category === "LEAVE" && onJumpToLeaveRequest)
                      );
                      const isTodayItem =
                        ev.startDate <= todayYmd && ev.endDate >= todayYmd;
                      const dateText = ev.isMultiDay
                        ? `${ev.startDate
                            .slice(5)
                            .replace("-", ".")}~${ev.endDate
                            .slice(5)
                            .replace("-", ".")}`
                        : formatKoreanDateLabel(ev.startDate);

                      return (
                        <div
                          key={ev.id}
                          onClick={() => clickable && handleAgendaItemClick(ev)}
                          className={`rounded-xl border px-3 py-1.5 transition-all ${
                            isTodayItem
                              ? "bg-gradient-to-r from-blue-50/95 via-indigo-50/45 to-white border-brand/45 border-l-4 border-l-brand shadow-xs ring-1 ring-brand/10"
                              : "bg-white border-slate-200/90"
                          } ${clickable ? "cursor-pointer active:bg-slate-50" : ""}`}
                        >
                          {/* 1행: 배지(좌) · 날짜+시간(우) */}
                          <div className="flex items-center justify-between gap-1.5 mb-0.5">
                            <div className="flex items-center gap-1 min-w-0">
                              {isTodayItem && (
                                <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-brand text-white text-[10.5px] leading-[14px] font-extrabold shrink-0 shadow-2xs">
                                  <span className="w-1.5 h-1.5 rounded-full bg-sky-300 animate-pulse" />
                                  <span>오늘</span>
                                </span>
                              )}
                              <span
                                className={`px-1.5 py-0.5 rounded-md border text-[11px] leading-[14px] font-extrabold truncate ${meta.badgeClass}`}
                              >
                                {meta.icon} {meta.label}
                              </span>
                              {ev.statusLabel && (
                                <span className="px-1.5 py-0.5 rounded-md bg-amber-100 text-amber-800 text-[10.5px] leading-[14px] font-extrabold shrink-0">
                                  {ev.statusLabel}
                                </span>
                              )}
                            </div>
                            <span
                              className={`text-[11.5px] shrink-0 whitespace-nowrap ${
                                isTodayItem
                                  ? "font-extrabold text-brand"
                                  : "font-bold text-slate-500"
                              }`}
                            >
                              {dateText}
                              {ev.timeLabel ? (
                                <span className="font-semibold text-slate-400">
                                  {" "}
                                  · {ev.timeLabel}
                                </span>
                              ) : null}
                            </span>
                          </div>

                          {/* 2행: 일정 제목(좌) · 부연 정보(우) */}
                          <div className="flex items-center justify-between gap-2 min-w-0">
                            <span className="text-[12.5px] leading-[18px] font-extrabold text-slate-800 truncate min-w-0">
                              {ev.title}
                            </span>
                            {ev.subtitle && (
                              <span className="text-[11.5px] leading-[18px] text-slate-500 truncate max-w-[44%] shrink-0">
                                {ev.subtitle}
                              </span>
                            )}
                          </div>
                        </div>
                      );
                    })}

                    {agendaList.length > AGENDA_STEP_COUNT && (
                      <div className="pt-1 flex items-center gap-2">
                        {remainingAgendaCount > 0 ? (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                setVisibleCount(
                                  (prev) => prev + AGENDA_STEP_COUNT
                                )
                              }
                              className="flex-1 py-2 rounded-xl bg-white border border-slate-200 text-[12.5px] font-extrabold text-slate-700"
                            >
                              ▼ 일정 더보기 (+
                              {Math.min(AGENDA_STEP_COUNT, remainingAgendaCount)}
                              건 · 남은 {remainingAgendaCount}건)
                            </button>
                            {remainingAgendaCount > AGENDA_STEP_COUNT && (
                              <button
                                type="button"
                                onClick={() =>
                                  setVisibleCount(agendaList.length)
                                }
                                className="px-3 py-2 rounded-xl bg-slate-100 text-[12.5px] font-bold text-slate-600 shrink-0"
                              >
                                전체 펼치기
                              </button>
                            )}
                          </>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setVisibleCount(AGENDA_STEP_COUNT)}
                            className="w-full py-2 rounded-xl bg-white border border-slate-200 text-[12.5px] font-bold text-slate-600"
                          >
                            ▲ 8개만 간단히 보기
                          </button>
                        )}
                      </div>
                    )}
                  </>
                )}
              </div>
            </div>
            )}
          </div>
        </div>
      ) : (
        /* ================================================================= */
        /* 뷰 B: 사내 미팅 · RSVP · AI 음성 회의록 */
        /* ================================================================= */
        <div className="flex-1 overflow-y-auto px-4 py-4 space-y-3.5">
          <div className="grid grid-cols-2 gap-2.5">
            <button
              type="button"
              onClick={() => {
                setAiTargetMeeting(null);
                setAiRecorderOpen(true);
              }}
              className="py-3 px-3 rounded-2xl bg-rose-600 text-white font-extrabold text-[13.5px] shadow-sm flex items-center justify-center gap-1.5 active:scale-[0.99]"
            >
              <span>🎙️</span>
              <span>새 회의 AI 녹음</span>
            </button>

            <button
              type="button"
              onClick={openCreateMeeting}
              className="py-3 px-3 rounded-2xl bg-slate-900 text-white font-extrabold text-[13.5px] shadow-sm flex items-center justify-center gap-1.5 active:scale-[0.99]"
            >
              <span>+</span>
              <span>새 미팅 일정 등록</span>
            </button>
          </div>

          {loadingMeetings ? (
            <div className="py-12 text-center text-[13.5px] font-bold text-slate-400">
              미팅 목록을 불러오는 중입니다...
            </div>
          ) : sortedMeetings.length === 0 ? (
            <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-[13.5px] text-slate-400 font-semibold">
              등록된 사내 미팅이 없습니다.
            </div>
          ) : (
            sortedMeetings.map((mtg) => {
              const myAtt = me
                ? mtg.attendees.find(
                    (a) =>
                      a.member_id === me.instructor_id || a.name === me.name
                  )
                : null;
              const attendingCount = mtg.attendees.filter(
                (a) => a.rsvp === "ATTENDING"
              ).length;
              const timeState = getMobileMeetingTimeState(mtg, nowMs);
              const isEnded = timeState === "ENDED";
              const isLive = timeState === "LIVE";

              return (
                <div
                  key={mtg.id}
                  className={`rounded-2xl border p-4 shadow-xs space-y-3 ${
                    isEnded
                      ? "bg-slate-50/70 border-slate-200/85"
                      : "bg-white border-slate-200"
                  }`}
                >
                  <div
                    onClick={() => setViewingMeeting(mtg)}
                    className="space-y-1 cursor-pointer"
                  >
                    <div className="flex items-center justify-between gap-2 text-[12.5px] font-bold text-slate-500">
                      <span className={isEnded ? "text-slate-400" : ""}>
                        📅 {formatMeetingWhen(mtg.start_at, mtg.end_at)}
                      </span>
                      <span>참석 {attendingCount}명</span>
                    </div>
                    <div className="flex items-center gap-1.5 flex-wrap">
                      {isEnded && (
                        <span className="px-1.5 py-0.5 rounded bg-slate-200/80 text-slate-600 border border-slate-300/80 text-[11px] font-extrabold shrink-0">
                          종료됨
                        </span>
                      )}
                      {isLive && (
                        <span className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-emerald-50 text-emerald-700 border border-emerald-200 text-[11px] font-extrabold shrink-0">
                          <span className="w-1.5 h-1.5 rounded-full bg-emerald-500 animate-pulse" />
                          진행중
                        </span>
                      )}
                      <h4
                        className={`text-[15px] font-extrabold ${
                          isEnded ? "text-slate-500" : "text-slate-900"
                        }`}
                      >
                        {mtg.title}
                      </h4>
                    </div>
                    <div className="text-[12.5px] text-slate-500">
                      📍 {mtg.location_or_url || "장소 미정"} · 주최{" "}
                      {mtg.organizer_name}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 mt-1.5">
                      {mtg.minutes_restricted ? (
                        (mtg.has_summary_notes ||
                          mtg.use_pre_meeting_doc ||
                          (mtg.pre_meeting_col_count ?? 0) > 0) && (
                          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-slate-600 text-[11.5px] font-extrabold">
                            🔒 회의록 등록됨 (참석자만 열람)
                          </span>
                        )
                      ) : (
                        <>
                          {(mtg.use_pre_meeting_doc ||
                            (mtg.pre_meeting_columns &&
                              mtg.pre_meeting_columns.length > 0)) && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-sky-50 border border-sky-200 text-sky-800 text-[11.5px] font-extrabold">
                              📊 사전회의록 (
                              {
                                (mtg.pre_meeting_columns || []).filter((c) =>
                                  Boolean((c.content || "").trim())
                                ).length
                              }
                              /{(mtg.pre_meeting_columns || []).length}단)
                            </span>
                          )}
                          {mtg.summary_notes && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-blue-50 text-brand text-[11.5px] font-extrabold">
                              📝 AI·회의록 등록됨
                            </span>
                          )}
                        </>
                      )}
                    </div>
                  </div>

                  <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1">
                      {!myAtt ? (
                        <span className="px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-slate-500 text-[12px] font-bold">
                          참석 대상 아님
                        </span>
                      ) : isEnded ? (
                        <span className="px-2.5 py-1 rounded-lg bg-slate-100 border border-slate-200 text-slate-500 text-[12px] font-extrabold">
                          {`${
                            myAtt.rsvp === "ATTENDING"
                              ? "참석"
                              : myAtt.rsvp === "DECLINED"
                                ? "불참"
                                : "미정"
                          } (종료)`}
                        </span>
                      ) : (
                        RSVP_BUTTONS.map((btn) => {
                          const isMine = myAtt?.rsvp === btn.key;
                          return (
                            <button
                              key={btn.key}
                              type="button"
                              onClick={() => handleRsvp(mtg.id, btn.key)}
                              className={`px-2.5 py-1 rounded-lg border text-[12.5px] font-extrabold transition-colors ${
                                isMine
                                  ? btn.activeClass
                                  : "bg-slate-50 text-slate-600 border-slate-200"
                              }`}
                            >
                              {btn.label}
                            </button>
                          );
                        })
                      )}
                    </div>

                    <div className="flex items-center gap-1.5 shrink-0">
                      {mtg.minutes_restricted ? (
                        <span className="px-2.5 py-1 rounded-lg bg-slate-100 text-slate-500 text-[11.5px] font-extrabold">
                          🔒 회의록 참석자 전용
                        </span>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => setPreMeetingTargetId(mtg.id)}
                            className="px-2.5 py-1 rounded-lg bg-sky-50 border border-sky-200 text-sky-800 text-[12px] font-extrabold shrink-0"
                          >
                            📊 사전회의록
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setAiTargetMeeting(mtg);
                              setAiRecorderOpen(true);
                            }}
                            className="px-2.5 py-1 rounded-lg bg-rose-50 border border-rose-200 text-rose-700 text-[12px] font-extrabold shrink-0"
                          >
                            🎙️ 녹음
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {/* =================================================================== */}
      {/* 빠른 일정 등록 시트 (PC 본부 홈 모달과 동일 구성) */}
      {/* =================================================================== */}
      {addOpen && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex flex-col justify-end"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setAddOpen(false);
          }}
        >
          <div className="bg-white rounded-t-3xl max-h-[90dvh] flex flex-col overflow-hidden shadow-2xl">
            <div className="px-5 py-4 bg-slate-900 text-white flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-[15px] font-extrabold">
                  📅 본부 일정 빠른 등록
                </h3>
                <p className="text-[12.5px] text-slate-300 mt-0.5">
                  구글 공유 캘린더 일정 또는 사내 미팅·휴가를 바로 등록합니다.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setAddOpen(false)}
                className="w-7 h-7 rounded-lg bg-white/10 text-white font-bold text-[15px]"
              >
                ✕
              </button>
            </div>

            <div className="px-5 py-3 bg-slate-50 border-b border-slate-200 flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => {
                  setAddOpen(false);
                  setSubView("MEETINGS");
                  openCreateMeeting();
                }}
                className="px-3 py-1.5 rounded-xl bg-white border border-slate-200 text-[13.5px] font-bold text-slate-700"
              >
                💬 사내 미팅 · 회의록 잡기 →
              </button>
              {onJumpToLeaveRequest && (
                <button
                  type="button"
                  onClick={() => {
                    setAddOpen(false);
                    onJumpToLeaveRequest();
                  }}
                  className="px-3 py-1.5 rounded-xl bg-white border border-slate-200 text-[13.5px] font-bold text-slate-700"
                >
                  🌴 내 휴가 신청 →
                </button>
              )}
            </div>

            <div className="flex-1 overflow-y-auto">
              {googleStatus.connected ? (
                <form
                  onSubmit={handleCreateGoogleEvent}
                  className="p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-3.5 text-[13.5px]"
                >
                  <div className="text-[12.5px] font-extrabold text-purple-700 bg-purple-50 border border-purple-200 rounded-xl px-3 py-2">
                    📆 Google 캘린더({googleStatus.calendarTitle})에 일정을 바로 등록합니다.
                  </div>

                  <div>
                    <label className="block font-extrabold text-slate-700 mb-1">
                      일정 제목
                    </label>
                    <input
                      value={draft.title}
                      onChange={(e) =>
                        setDraft({ ...draft, title: e.target.value })
                      }
                      placeholder="예: 인쇄소 감리 미팅 / 외부 저자 미팅"
                      className="w-full px-3 py-2.5 rounded-xl border border-slate-300 font-bold outline-none focus:border-brand"
                    />
                  </div>

                  <div className="grid grid-cols-2 gap-2.5">
                    <div>
                      <label className="block font-extrabold text-slate-700 mb-1">
                        시작일
                      </label>
                      <input
                        type="date"
                        value={draft.startDate}
                        onChange={(e) =>
                          setDraft({
                            ...draft,
                            startDate: e.target.value,
                            endDate:
                              draft.endDate < e.target.value
                                ? e.target.value
                                : draft.endDate,
                          })
                        }
                        className="w-full px-3 py-2 rounded-xl border border-slate-300"
                      />
                    </div>
                    <div>
                      <label className="block font-extrabold text-slate-700 mb-1">
                        종료일
                      </label>
                      <input
                        type="date"
                        value={draft.endDate}
                        onChange={(e) =>
                          setDraft({ ...draft, endDate: e.target.value })
                        }
                        className="w-full px-3 py-2 rounded-xl border border-slate-300"
                      />
                    </div>
                  </div>

                  <label className="inline-flex items-center gap-1.5 font-bold text-slate-700 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={draft.allDay}
                      onChange={(e) =>
                        setDraft({ ...draft, allDay: e.target.checked })
                      }
                      className="w-4 h-4 rounded accent-brand"
                    />
                    <span>종일 일정</span>
                  </label>

                  {!draft.allDay && (
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="block font-extrabold text-slate-700 mb-1">
                          시작 시간
                        </label>
                        <input
                          type="time"
                          value={draft.startTime}
                          onChange={(e) =>
                            setDraft({ ...draft, startTime: e.target.value })
                          }
                          className="w-full px-3 py-2 rounded-xl border border-slate-300"
                        />
                      </div>
                      <div>
                        <label className="block font-extrabold text-slate-700 mb-1">
                          종료 시간
                        </label>
                        <input
                          type="time"
                          value={draft.endTime}
                          onChange={(e) =>
                            setDraft({ ...draft, endTime: e.target.value })
                          }
                          className="w-full px-3 py-2 rounded-xl border border-slate-300"
                        />
                      </div>
                    </div>
                  )}

                  <div>
                    <label className="block font-extrabold text-slate-700 mb-1">
                      장소 (선택)
                    </label>
                    <input
                      value={draft.location}
                      onChange={(e) =>
                        setDraft({ ...draft, location: e.target.value })
                      }
                      placeholder="예: 본사 회의실 / 파주 인쇄소"
                      className="w-full px-3 py-2 rounded-xl border border-slate-300"
                    />
                  </div>

                  <div>
                    <label className="block font-extrabold text-slate-700 mb-1">
                      메모 (선택)
                    </label>
                    <textarea
                      rows={2}
                      value={draft.description}
                      onChange={(e) =>
                        setDraft({ ...draft, description: e.target.value })
                      }
                      placeholder="상세 내용을 입력하세요"
                      className="w-full px-3 py-2 rounded-xl border border-slate-300 resize-none"
                    />
                  </div>

                  <button
                    type="submit"
                    disabled={savingEvent}
                    className="w-full py-3 rounded-xl bg-brand text-white font-extrabold text-[15px] disabled:opacity-50"
                  >
                    {savingEvent ? "등록 중..." : "Google 캘린더에 등록"}
                  </button>
                </form>
              ) : (
                <div className="p-5 pb-[max(1.25rem,env(safe-area-inset-bottom))] space-y-3 text-[13.5px] text-slate-600">
                  <p className="leading-relaxed">
                    현재 Google 캘린더 외부 연동이 설정되어 있지 않습니다. 사내 휴가·재택·하판 마감·미팅 일정은 자동으로 표시되며, 외부 Google 캘린더 연결은 PC 버전 [설정 &gt; 연결 설정]에서 등록할 수 있습니다.
                  </p>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 미팅 상세 · 회의록 열람 시트 */}
      {viewingMeeting && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex flex-col justify-end">
          <div className="bg-white rounded-t-3xl max-h-[88dvh] flex flex-col overflow-hidden shadow-2xl">
            <div className="px-4 py-3.5 border-b border-slate-200 flex items-center justify-between shrink-0">
              <h3 className="text-[15px] font-extrabold text-slate-900 truncate">
                {viewingMeeting.title}
              </h3>
              <button
                type="button"
                onClick={() => setViewingMeeting(null)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-extrabold text-[15px] flex items-center justify-center"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-4 text-[13.5px]">
              <div className="rounded-2xl bg-slate-50 border border-slate-200 p-3.5 space-y-1.5">
                <div className="font-bold text-slate-800">
                  📅 {formatMeetingWhen(viewingMeeting.start_at, viewingMeeting.end_at)}
                </div>
                <div className="text-slate-600">
                  📍 {viewingMeeting.location_or_url || "장소 미정"} · 주최{" "}
                  {viewingMeeting.organizer_name}
                </div>
              </div>

              {viewingMeeting.attendees.length > 0 && (
                <div className="space-y-1.5">
                  <div className="font-extrabold text-slate-800">
                    참석자 현황 ({viewingMeeting.attendees.length}명)
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {viewingMeeting.attendees.map((a, idx) => (
                      <span
                        key={`${a.member_id}-${idx}`}
                        className={`px-2.5 py-1 rounded-full border text-[12.5px] font-bold ${
                          a.rsvp === "ATTENDING"
                            ? "bg-emerald-50 text-emerald-700 border-emerald-200"
                            : a.rsvp === "DECLINED"
                              ? "bg-rose-50 text-rose-700 border-rose-200"
                              : "bg-amber-50 text-amber-700 border-amber-200"
                        }`}
                      >
                        {a.name} ·{" "}
                        {a.rsvp === "ATTENDING"
                          ? "참석"
                          : a.rsvp === "DECLINED"
                            ? "불참"
                            : "미정"}
                      </span>
                    ))}
                  </div>
                </div>
              )}

              {viewingMeeting.minutes_restricted ? (
                <div className="rounded-2xl bg-slate-50 border border-slate-200 p-5 text-center space-y-2">
                  <div className="text-2xl">🔒</div>
                  <div className="text-[14px] font-extrabold text-slate-800">
                    회의록 본문은 참석자만 열람할 수 있습니다
                  </div>
                  <p className="text-[12.5px] text-slate-500 leading-relaxed">
                    미팅 일정과 참석 대상은 공유되지만, 사전 안건·부서별 사전 회의록·AI 음성 회의록 본문은 주최자 및 참석 구성원에게만 공개됩니다.
                  </p>
                </div>
              ) : (
                <>
                  {viewingMeeting.agenda && (
                    <div className="space-y-1">
                      <div className="font-extrabold text-slate-800">
                        사전 안건
                      </div>
                      <p className="rounded-xl bg-slate-50 border border-slate-200 p-3 text-slate-700 whitespace-pre-wrap leading-relaxed">
                        {viewingMeeting.agenda}
                      </p>
                    </div>
                  )}

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-extrabold text-slate-800">
                        부서별 사전 회의록
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const id = viewingMeeting.id;
                          setViewingMeeting(null);
                          setPreMeetingTargetId(id);
                        }}
                        className="text-[12.5px] font-extrabold text-sky-700"
                      >
                        📊 다단 보드 열기·작성 →
                      </button>
                    </div>
                    {viewingMeeting.pre_meeting_columns &&
                    viewingMeeting.pre_meeting_columns.length > 0 ? (
                      <div className="space-y-2">
                        {viewingMeeting.pre_meeting_columns.map((col) => (
                          <div
                            key={col.dept_id}
                            className="rounded-xl bg-sky-50/50 border border-sky-200 p-3 space-y-1"
                          >
                            <div className="flex items-center justify-between text-[12px] font-extrabold text-slate-800">
                              <span>🏢 {col.dept_name}</span>
                              {col.updated_by_name && (
                                <span className="text-[11px] font-semibold text-slate-500">
                                  {col.updated_by_name} 작성
                                </span>
                              )}
                            </div>
                            {col.content?.trim() ? (
                              <p className="text-[13px] text-slate-700 whitespace-pre-wrap leading-relaxed">
                                {col.content}
                              </p>
                            ) : (
                              <p className="text-[12px] text-slate-400">
                                아직 작성 전입니다.
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <p className="text-[12.5px] text-slate-400">
                        우측 상단 [다단 보드 열기·작성]에서 부서별 단을 구성하고 조직장이 사전 내용을 작성할 수 있습니다.
                      </p>
                    )}
                  </div>

                  <div className="space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="font-extrabold text-slate-800">
                        회의록 · AI 요약 아카이브
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const target = viewingMeeting;
                          setViewingMeeting(null);
                          setAiTargetMeeting(target);
                          setAiRecorderOpen(true);
                        }}
                        className="text-[12.5px] font-extrabold text-rose-600"
                      >
                        🎙️ 음성 녹음 추가 →
                      </button>
                    </div>
                    {viewingMeeting.summary_notes ? (
                      <div className="space-y-2">
                        <HqSavedMinutesSpeakerAssigner
                          summaryNotes={viewingMeeting.summary_notes}
                          attendees={viewingMeeting.attendees}
                          meetingId={viewingMeeting.id}
                          onSavedMeetings={(updated) => {
                            setMeetings(updated);
                            const refreshed = updated.find(
                              (x) => x.id === viewingMeeting.id
                            );
                            if (refreshed) setViewingMeeting(refreshed);
                          }}
                        />
                        <HqFormattedSummaryNotesView
                          summaryNotes={viewingMeeting.summary_notes}
                          meetingKey={viewingMeeting.id}
                          mobile
                        />
                      </div>
                    ) : (
                      <p className="text-slate-400 py-3">
                        아직 작성된 회의록이 없습니다. 우측 상단 [음성 녹음 추가]로 자동 요약할 수 있습니다.
                      </p>
                    )}
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* 새 미팅 등록 시트 */}
      {mtgCreateOpen && (
        <div className="fixed inset-0 z-50 bg-slate-900/60 backdrop-blur-xs flex flex-col justify-end">
          <form
            onSubmit={handleSaveMeeting}
            className="bg-white rounded-t-3xl max-h-[90dvh] flex flex-col overflow-hidden shadow-2xl"
          >
            <div className="px-4 py-3.5 border-b border-slate-200 flex items-center justify-between shrink-0">
              <h3 className="text-[15px] font-extrabold text-slate-900">
                🤝 새 본부 미팅 등록
              </h3>
              <button
                type="button"
                onClick={() => setMtgCreateOpen(false)}
                className="w-8 h-8 rounded-full bg-slate-100 text-slate-600 font-extrabold text-[15px] flex items-center justify-center"
              >
                ✕
              </button>
            </div>

            <div className="flex-1 overflow-y-auto p-4 space-y-3.5">
              <div className="space-y-1">
                <label className="text-[12.5px] font-bold text-slate-600">
                  미팅 제목 *
                </label>
                <input
                  type="text"
                  value={mTitle}
                  onChange={(e) => setMTitle(e.target.value)}
                  placeholder="예: 상반기 신간 편집 공정 주간회의"
                  className="w-full rounded-xl border border-slate-200 px-3 py-2.5 text-[13.5px] font-semibold outline-none focus:border-brand"
                />
              </div>

              <HqMeetingSchedulePicker
                dateYmd={mDate}
                startHm={mStart}
                endHm={mEnd}
                onChange={({ dateYmd, startHm, endHm }) => {
                  setMDate(dateYmd);
                  setMStart(startHm);
                  setMEnd(endHm);
                }}
              />

              <div className="space-y-1">
                <label className="text-[12.5px] font-bold text-slate-600">
                  장소 · 화상링크
                </label>
                <input
                  type="text"
                  value={mLoc}
                  onChange={(e) => setMLoc(e.target.value)}
                  placeholder="본사 회의실 / Google Meet"
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[13.5px] font-semibold outline-none"
                />
              </div>

              <HqMeetingAttendeePicker
                members={members}
                orgNodes={companySettings?.extra_settings?.org_chart_nodes}
                attendees={mAttendees}
                onChange={setMAttendees}
              />

              <div className="space-y-1">
                <label className="text-[12.5px] font-bold text-slate-600">
                  안건 메모
                </label>
                <textarea
                  rows={2}
                  value={mAgenda}
                  onChange={(e) => setMAgenda(e.target.value)}
                  placeholder="논의할 주요 안건을 입력해 주세요."
                  className="w-full rounded-xl border border-slate-200 px-3 py-2 text-[13.5px] outline-none resize-none"
                />
              </div>
            </div>

            <div className="border-t border-slate-200 p-3.5 pb-[max(0.875rem,env(safe-area-inset-bottom))] shrink-0">
              <button
                type="submit"
                disabled={savingMtg}
                className="w-full py-3.5 rounded-xl bg-brand text-white font-extrabold text-[15px] shadow-md disabled:opacity-50"
              >
                {savingMtg ? "등록 중..." : "미팅 일정 저장하기"}
              </button>
            </div>
          </form>
        </div>
      )}

      {/* 부서별 다단 사전 회의록 보드 */}
      {preMeetingTarget && (
        <HqPreMeetingBoardModal
          meeting={preMeetingTarget}
          onUpdatedMeetings={(updated) => {
            setMeetings(updated);
          }}
          onOpenAiRecorder={(target) => {
            setPreMeetingTargetId(null);
            setAiTargetMeeting(target);
            setAiRecorderOpen(true);
          }}
          onClose={() => setPreMeetingTargetId(null)}
        />
      )}

      {/* AI 음성 회의록 시트 */}
      {aiRecorderOpen && (
        <HqMobileAiRecorderSheet
          targetMeeting={aiTargetMeeting}
          onClose={() => setAiRecorderOpen(false)}
          onSaved={(updated) => {
            if (updated) setMeetings(updated);
            else void fetchMeetings();
            void fetchCalendar(viewedYear, viewedMonth);
          }}
        />
      )}
    </div>
  );
}
