// src/components/hq/meetings/HqDashboardUpcomingMeetingsBoard.tsx
"use client";

import React, { useEffect, useMemo, useState } from "react";
import { getRankMeta } from "@/lib/hq/constants";
import type {
  HqMeetingAttendee,
  HqMeetingItem,
  HqMeetingRsvpStatus,
  HqMember,
} from "@/lib/hq/types";

export interface UpcomingMeetingCardEntry {
  meeting: HqMeetingItem;
  myAttendee?: HqMeetingAttendee;
  isOrganizer: boolean;
  dDayLabel: string;
  diffDays: number;
  needsInitialRsvp: boolean;
  needsScheduleReconfirm: boolean;
}

function toKstCalendarMidnightMs(ms: number): number {
  const kst = new Date(ms + 9 * 60 * 60 * 1000);
  return Date.UTC(kst.getUTCFullYear(), kst.getUTCMonth(), kst.getUTCDate());
}

import {
  formatDurationKorean,
  formatMinutesToKoreanAmPm,
} from "./HqMeetingSchedulePicker";

export function formatShortMeetingSchedule(
  startIso?: string | null,
  endIso?: string | null
): string {
  if (!startIso) return "일정 미정";
  const d = new Date(startIso);
  if (Number.isNaN(d.getTime())) return startIso;
  const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
  const datePart = `${d.getMonth() + 1}. ${d.getDate()} (${weekdays[d.getDay()]})`;
  const sMin = d.getHours() * 60 + d.getMinutes();
  const sLabel = formatMinutesToKoreanAmPm(sMin);
  if (!endIso) return `${datePart} ${sLabel}`;
  const ed = new Date(endIso);
  if (Number.isNaN(ed.getTime())) return `${datePart} ${sLabel}`;
  const eMin = ed.getHours() * 60 + ed.getMinutes();
  const eLabel = formatMinutesToKoreanAmPm(eMin);
  const diffMin = Math.round((ed.getTime() - d.getTime()) / 60000);
  const durPart = diffMin > 0 ? ` · ${formatDurationKorean(diffMin)}` : "";
  return `${datePart} ${sLabel} – ${eLabel}${durPart}`;
}

/**
 * 현재 시각 기준 '회의 시작 전'이면서 '7일 이내(D-7 ~ D-Day)'에 들어온
 * 내 참석(또는 주최) 미팅 목록과 미확인 알림 건수를 계산합니다.
 * - 7일 이후(D-8 이상)의 미팅은 포함되지 않으며, 시간이 흘러 D-7 이내로 들어오면 자동 노출됩니다.
 */
export function selectUpcoming7DayMeetingsForMe(
  meetings: HqMeetingItem[],
  me: HqMember | null,
  nowMs: number
): {
  entries: UpcomingMeetingCardEntry[];
  unrespondedCount: number;
  scheduleChangedCount: number;
} {
  if (!me) {
    return { entries: [], unrespondedCount: 0, scheduleChangedCount: 0 };
  }

  const todayMidnight = toKstCalendarMidnightMs(nowMs);
  const entries: UpcomingMeetingCardEntry[] = [];
  let unrespondedCount = 0;
  let scheduleChangedCount = 0;

  meetings.forEach((m) => {
    if (!m.has_schedule || !m.start_at) return;
    const startMs = new Date(m.start_at).getTime();
    if (Number.isNaN(startMs)) return;

    // 이미 시작 시각이 지난 회의는 제외 (회의 시작 전까지만 알림·참석수정 가능)
    if (startMs <= nowMs) return;

    const startMidnight = toKstCalendarMidnightMs(startMs);
    const diffDays = Math.round((startMidnight - todayMidnight) / 86400000);

    // 7일 이후(D-8 이상) 미팅은 아직 알림을 띄우지 않음 (7일 이내 진입 시 자동 노출)
    if (diffDays < 0 || diffDays > 7) return;

    const myAtt = m.attendees.find(
      (a) => a.member_id === me.instructor_id || a.name === me.name
    );
    const isOrganizer =
      m.organizer_id === me.instructor_id || m.organizer_name === me.name;

    if (!myAtt && !isOrganizer) return;

    const curVer = m.schedule_version || 1;
    const ackVer = myAtt?.acknowledged_schedule_version ?? (myAtt?.responded ? 1 : 0);

    const needsScheduleReconfirm = Boolean(
      myAtt && curVer > 1 && ackVer < curVer
    );
    const needsInitialRsvp = Boolean(
      myAtt && !needsScheduleReconfirm && myAtt.responded === false
    );

    if (needsScheduleReconfirm) scheduleChangedCount += 1;
    else if (needsInitialRsvp) unrespondedCount += 1;

    const dDayLabel =
      diffDays === 0 ? "오늘 진행" : diffDays === 1 ? "내일 (D-1)" : `D-${diffDays}`;

    entries.push({
      meeting: m,
      myAttendee: myAtt,
      isOrganizer,
      dDayLabel,
      diffDays,
      needsInitialRsvp,
      needsScheduleReconfirm,
    });
  });

  // 정렬 우선순위: 일시변경 미확인 -> 신규 미응답 -> 시작 시각 임박순
  entries.sort((a, b) => {
    const aUrgent = a.needsScheduleReconfirm ? 2 : a.needsInitialRsvp ? 1 : 0;
    const bUrgent = b.needsScheduleReconfirm ? 2 : b.needsInitialRsvp ? 1 : 0;
    if (aUrgent !== bUrgent) return bUrgent - aUrgent;
    const ta = new Date(a.meeting.start_at || 0).getTime();
    const tb = new Date(b.meeting.start_at || 0).getTime();
    return ta - tb;
  });

  return { entries, unrespondedCount, scheduleChangedCount };
}

interface Props {
  meetings: HqMeetingItem[];
  me: HqMember | null;
  members: HqMember[];
  onRsvpChange: (
    meetingId: string,
    rsvp: HqMeetingRsvpStatus
  ) => Promise<void>;
  onOpenMeetingsPage: () => void;
  /** 모바일용: 카드별 요약 2줄만 보이고 터치 시 상세 정보 펼침 */
  compact?: boolean;
}

export default function HqDashboardUpcomingMeetingsBoard({
  meetings,
  me,
  members,
  onRsvpChange,
  onOpenMeetingsPage,
  compact = false,
}: Props) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyKey, setBusyKey] = useState<string>("");
  const [expandedRosterIds, setExpandedRosterIds] = useState<Set<string>>(
    () => new Set()
  );
  const [expandedCardIds, setExpandedCardIds] = useState<Set<string>>(
    () => new Set()
  );

  // 30초 주기로 현재 시각 갱신 (회의 시작 시각 도래 시 자동 마감 및 D-7 진입 반영)
  useEffect(() => {
    const timer = window.setInterval(() => {
      setNowMs(Date.now());
    }, 30000);
    return () => window.clearInterval(timer);
  }, []);

  const { entries, unrespondedCount, scheduleChangedCount } = useMemo(
    () => selectUpcoming7DayMeetingsForMe(meetings, me, nowMs),
    [meetings, me, nowMs]
  );

  const memberLookup = useMemo(() => {
    const byId = new Map<string, HqMember>();
    const byName = new Map<string, HqMember>();
    members.forEach((m) => {
      byId.set(m.instructor_id, m);
      if (!byName.has(m.name)) byName.set(m.name, m);
    });
    return { byId, byName };
  }, [members]);

  if (entries.length === 0) return null;

  const actionNeededTotal = unrespondedCount + scheduleChangedCount;

  const toggleRoster = (meetingId: string) => {
    setExpandedRosterIds((prev) => {
      const next = new Set(prev);
      if (next.has(meetingId)) next.delete(meetingId);
      else next.add(meetingId);
      return next;
    });
  };

  const toggleCard = (meetingId: string) => {
    setExpandedCardIds((prev) => {
      const next = new Set(prev);
      if (next.has(meetingId)) next.delete(meetingId);
      else next.add(meetingId);
      return next;
    });
  };

  const handleClickRsvp = async (
    meetingId: string,
    rsvp: HqMeetingRsvpStatus
  ) => {
    const key = `${meetingId}:${rsvp}`;
    setBusyKey(key);
    try {
      await onRsvpChange(meetingId, rsvp);
    } finally {
      setBusyKey("");
    }
  };

  return (
    <section
      id="hq-upcoming-meetings-board"
      className={`rounded-2xl bg-white border shadow-xs overflow-hidden transition-all scroll-mt-4 ${
        scheduleChangedCount > 0
          ? "border-amber-300 ring-2 ring-amber-100"
          : unrespondedCount > 0
            ? "border-blue-300 ring-2 ring-blue-100/80"
            : "border-slate-200"
      }`}
    >
      {/* 상단 헤더 */}
      <div className="px-5 py-3.5 border-b border-slate-100 bg-gradient-to-r from-slate-50 via-white to-blue-50/40 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-base">📅</span>
          <h3 className="text-sm font-extrabold text-slate-900">
            다가오는 미팅 알림 · 참석 확인 (7일 이내)
          </h3>
          <span className="px-2 py-0.5 rounded-full bg-slate-900 text-white text-[11px] font-extrabold">
            {entries.length}건
          </span>
          {scheduleChangedCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300 text-[11px] font-extrabold animate-pulse">
              🔄 일시 변경 재확인 {scheduleChangedCount}건
            </span>
          )}
          {unrespondedCount > 0 && (
            <span className="px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 border border-blue-200 text-[11px] font-extrabold">
              🔔 참석 여부 미응답 {unrespondedCount}건
            </span>
          )}
          {actionNeededTotal === 0 && (
            <span className="text-[11px] font-semibold text-emerald-700">
              ✓ 모든 예정 미팅 응답 완료 (회의 시작 전까지 변경 가능)
            </span>
          )}
        </div>

        <button
          type="button"
          onClick={onOpenMeetingsPage}
          className="text-xs font-bold text-brand hover:underline"
        >
          미팅 메뉴 전체보기 →
        </button>
      </div>

      {/* 미팅 알림 카드 리스트 */}
      <div className="divide-y divide-slate-100">
        {entries.map((entry) => {
          const {
            meeting: m,
            myAttendee: myAtt,
            dDayLabel,
            diffDays,
            needsInitialRsvp,
            needsScheduleReconfirm,
          } = entry;

          const curVer = m.schedule_version || 1;
          const isRosterOpen = expandedRosterIds.has(m.id);
          const isCardOpen = !compact || expandedCardIds.has(m.id);

          // 참석 / 미정 / 불참 / 미응답 그룹 분류
          const groups: {
            attending: HqMeetingAttendee[];
            maybe: HqMeetingAttendee[];
            declined: HqMeetingAttendee[];
            pending: HqMeetingAttendee[];
          } = {
            attending: [],
            maybe: [],
            declined: [],
            pending: [],
          };

          m.attendees.forEach((att) => {
            if (att.responded === false) {
              groups.pending.push(att);
            } else if (att.rsvp === "ATTENDING") {
              groups.attending.push(att);
            } else if (att.rsvp === "MAYBE") {
              groups.maybe.push(att);
            } else if (att.rsvp === "DECLINED") {
              groups.declined.push(att);
            } else {
              groups.pending.push(att);
            }
          });

          const isResponded = Boolean(myAtt && myAtt.responded !== false);

          return (
            <div
              key={m.id}
              className={`${compact ? "px-4 py-3" : "p-4 sm:px-5 sm:py-4"} transition-colors ${
                needsScheduleReconfirm
                  ? "bg-amber-50/35"
                  : needsInitialRsvp
                    ? "bg-blue-50/25"
                    : "bg-white"
              }`}
            >
              {/* 모바일 compact 모드: 2줄 요약 헤더 (터치 시 상세 펼침/접힘) */}
              {compact && (
                <button
                  type="button"
                  onClick={() => toggleCard(m.id)}
                  aria-expanded={isCardOpen}
                  className="w-full flex items-center justify-between gap-2.5 text-left active:opacity-80 transition-opacity"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    {/* 1줄: 남은 날짜 + 요청/변경 배지 */}
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span
                        className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold ${
                          diffDays === 0
                            ? "bg-rose-600 text-white"
                            : diffDays <= 2
                              ? "bg-amber-500 text-white"
                              : "bg-slate-800 text-white"
                        }`}
                      >
                        {dDayLabel}
                      </span>
                      {needsScheduleReconfirm && (
                        <span className="px-2 py-0.5 rounded-md bg-amber-500 text-white text-[10px] font-extrabold">
                          🔄 일시 변경 재확인
                        </span>
                      )}
                      {needsInitialRsvp && (
                        <span className="px-2 py-0.5 rounded-md bg-blue-600 text-white text-[10px] font-extrabold">
                          NEW 참석 확인 요청
                        </span>
                      )}
                      {curVer > 1 && !needsScheduleReconfirm && (
                        <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 text-[10px] font-bold">
                          일시 변경 확인됨
                        </span>
                      )}
                    </div>
                    {/* 2줄: 날짜·시간 + 장소 */}
                    <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs">
                      <span className="font-extrabold text-blue-700">
                        🕒 {formatShortMeetingSchedule(m.start_at, m.end_at)}
                      </span>
                      {m.location_or_url && (
                        <span className="font-semibold text-slate-500 truncate max-w-full">
                          · 📍 {m.location_or_url}
                        </span>
                      )}
                    </div>
                  </div>
                  <span
                    aria-hidden="true"
                    className={`shrink-0 w-7 h-7 rounded-lg border flex items-center justify-center text-[10px] font-bold transition-colors ${
                      isCardOpen
                        ? "bg-slate-800 border-slate-800 text-white"
                        : "bg-white/90 border-slate-200 text-slate-500"
                    }`}
                  >
                    {isCardOpen ? "▲" : "▼"}
                  </span>
                </button>
              )}

              {isCardOpen && (
                <div className={compact ? "mt-3 pt-3 border-t border-slate-200/70" : ""}>
                  {/* 일시 변경 안내 배너 */}
                  {needsScheduleReconfirm && (
                    <div className="mb-3 rounded-xl bg-amber-50 border border-amber-200 px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
                      <div className="flex flex-wrap items-center gap-1.5 font-bold text-amber-900">
                        <span>⚠️ 미팅 일자·시간이 변경되었습니다!</span>
                        {m.prev_start_at && (
                          <span className="text-[11px] font-semibold text-amber-700">
                            (기존 {formatShortMeetingSchedule(m.prev_start_at, m.prev_end_at)}{" "}
                            → 변경 {formatShortMeetingSchedule(m.start_at, m.end_at)})
                          </span>
                        )}
                      </div>
                      <span className="text-[11px] font-extrabold text-amber-800">
                        변경된 일정의 참석 여부를 다시 선택해 주세요
                      </span>
                    </div>
                  )}

                  <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3.5">
                    {/* 좌측: 미팅 메타 정보 */}
                    <div className="min-w-0 flex-1 space-y-1.5">
                      {!compact && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span
                            className={`px-2 py-0.5 rounded-md text-[11px] font-extrabold ${
                              diffDays === 0
                                ? "bg-rose-600 text-white"
                                : diffDays <= 2
                                  ? "bg-amber-500 text-white"
                                  : "bg-slate-800 text-white"
                            }`}
                          >
                            {dDayLabel}
                          </span>
                          {needsInitialRsvp && (
                            <span className="px-2 py-0.5 rounded-md bg-blue-600 text-white text-[10px] font-extrabold">
                              NEW 참석 확인 요청
                            </span>
                          )}
                          {curVer > 1 && !needsScheduleReconfirm && (
                            <span className="px-2 py-0.5 rounded-md bg-amber-100 text-amber-800 text-[10px] font-bold">
                              일시 변경 확인됨
                            </span>
                          )}
                          <span className="text-xs font-extrabold text-blue-700">
                            🕒 {formatShortMeetingSchedule(m.start_at, m.end_at)}
                          </span>
                          {m.location_or_url && (
                            <span className="text-xs font-semibold text-slate-500 truncate max-w-xs">
                              · 📍 {m.location_or_url}
                            </span>
                          )}
                        </div>
                      )}

                  <div className="flex flex-wrap items-baseline gap-2">
                    <h4 className="text-sm sm:text-[15px] font-extrabold text-slate-900">
                      {m.title}
                    </h4>
                    <span className="text-[11px] font-semibold text-slate-400">
                      주최: {m.organizer_name}
                      {m.organizer_dept ? ` (${m.organizer_dept})` : ""}
                    </span>
                  </div>

                  {m.agenda && (
                    <p className="text-xs text-slate-600 font-medium line-clamp-1">
                      📋 안건: {m.agenda}
                    </p>
                  )}

                  {/* 구성원 응답 집계 요약 & 펼치기 토글 */}
                  <div className="pt-1 flex flex-wrap items-center gap-1.5 text-[11px]">
                    <span className="px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 font-bold">
                      참석 {groups.attending.length}명
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-amber-50 text-amber-700 border border-amber-200 font-bold">
                      미정 {groups.maybe.length}명
                    </span>
                    <span className="px-2 py-0.5 rounded-md bg-rose-50 text-rose-700 border border-rose-200 font-bold">
                      불참 {groups.declined.length}명
                    </span>
                    {groups.pending.length > 0 && (
                      <span className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-500 border border-slate-200 font-bold">
                        미응답 {groups.pending.length}명
                      </span>
                    )}

                    <button
                      type="button"
                      onClick={() => toggleRoster(m.id)}
                      className="ml-1 px-2.5 py-0.5 rounded-md bg-white hover:bg-slate-100 border border-slate-200 text-slate-700 font-bold transition-colors"
                    >
                      👥 구성원 응답 현황 {isRosterOpen ? "접기 ▴" : "보기 ▾"}
                    </button>
                  </div>
                </div>

                {/* 우측: 내 참석 여부 선택 (회의 시작 전까지 언제든 수정 가능) */}
                {myAtt ? (
                  <div className="shrink-0 rounded-xl bg-slate-50 border border-slate-200/90 p-2.5 flex flex-col items-stretch sm:items-end gap-1.5">
                    <div className="flex items-center justify-between sm:justify-end gap-2 w-full">
                      <span className="text-[11px] font-bold text-slate-600">
                        내 참석 여부
                      </span>
                      <span className="text-[10px] font-semibold text-slate-400">
                        회의 시작 전까지 수정 가능
                      </span>
                    </div>

                    <div className="grid grid-cols-3 gap-1.5">
                      {(
                        [
                          {
                            code: "ATTENDING",
                            label: "✓ 참석",
                            activeCls:
                              "bg-emerald-600 text-white border-emerald-600 shadow-2xs",
                            idleCls:
                              "bg-white text-slate-700 border-slate-200 hover:border-emerald-400 hover:text-emerald-700",
                          },
                          {
                            code: "MAYBE",
                            label: "? 미정",
                            activeCls:
                              "bg-amber-500 text-white border-amber-500 shadow-2xs",
                            idleCls:
                              "bg-white text-slate-700 border-slate-200 hover:border-amber-400 hover:text-amber-700",
                          },
                          {
                            code: "DECLINED",
                            label: "✕ 불참",
                            activeCls:
                              "bg-rose-600 text-white border-rose-600 shadow-2xs",
                            idleCls:
                              "bg-white text-slate-700 border-slate-200 hover:border-rose-400 hover:text-rose-700",
                          },
                        ] as const
                      ).map((btn) => {
                        const isSelected =
                          isResponded &&
                          !needsScheduleReconfirm &&
                          myAtt.rsvp === btn.code;
                        const isPrevChoiceBeforeChange =
                          isResponded &&
                          needsScheduleReconfirm &&
                          myAtt.rsvp === btn.code;
                        const loadingThis = busyKey === `${m.id}:${btn.code}`;

                        return (
                          <button
                            key={btn.code}
                            type="button"
                            disabled={Boolean(busyKey)}
                            onClick={() => handleClickRsvp(m.id, btn.code)}
                            className={`px-3 py-1.5 rounded-lg border text-xs font-extrabold transition-all whitespace-nowrap disabled:opacity-50 ${
                              isSelected
                                ? btn.activeCls
                                : isPrevChoiceBeforeChange
                                  ? "bg-amber-50 text-amber-900 border-amber-400 ring-1 ring-amber-300"
                                  : btn.idleCls
                            }`}
                          >
                            {loadingThis
                              ? "저장중"
                              : isPrevChoiceBeforeChange
                                ? `${btn.label} 유지`
                                : btn.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                ) : (
                  <div className="shrink-0 text-right">
                    <span className="inline-block px-2.5 py-1 rounded-lg bg-slate-100 text-slate-600 text-[11px] font-bold">
                      주최자 모니터링
                    </span>
                  </div>
                )}
              </div>

              {/* 펼쳐진 구성원별 참석·미정·불참 결정 상세 보드 */}
              {isRosterOpen && (
                <div className="mt-3.5 pt-3.5 border-t border-slate-200/70 grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-2.5 text-xs">
                  {(
                    [
                      {
                        key: "attending",
                        title: `✓ 참석 결정 (${groups.attending.length}명)`,
                        headerCls: "text-emerald-700",
                        boxCls: "bg-emerald-50/40 border-emerald-200/70",
                        list: groups.attending,
                      },
                      {
                        key: "maybe",
                        title: `? 미정 (${groups.maybe.length}명)`,
                        headerCls: "text-amber-700",
                        boxCls: "bg-amber-50/40 border-amber-200/70",
                        list: groups.maybe,
                      },
                      {
                        key: "declined",
                        title: `✕ 불참 (${groups.declined.length}명)`,
                        headerCls: "text-rose-700",
                        boxCls: "bg-rose-50/40 border-rose-200/70",
                        list: groups.declined,
                      },
                      {
                        key: "pending",
                        title: `⏳ 미응답 · 확인 전 (${groups.pending.length}명)`,
                        headerCls: "text-slate-600",
                        boxCls: "bg-slate-50/80 border-slate-200",
                        list: groups.pending,
                      },
                    ] as const
                  ).map((col) => (
                    <div
                      key={col.key}
                      className={`rounded-xl border p-2.5 space-y-1.5 ${col.boxCls}`}
                    >
                      <div className={`text-[11px] font-extrabold ${col.headerCls}`}>
                        {col.title}
                      </div>
                      {col.list.length === 0 ? (
                        <div className="text-[11px] text-slate-400 font-medium py-1">
                          해당 인원 없음
                        </div>
                      ) : (
                        <div className="flex flex-wrap gap-1.5">
                          {col.list.map((att, idx) => {
                            const matchedMember = att.member_id
                              ? memberLookup.byId.get(att.member_id)
                              : memberLookup.byName.get(att.name);
                            const rkLabel = matchedMember
                              ? matchedMember.job_title ||
                                getRankMeta(matchedMember.rank_code).defaultTitle
                              : "";
                            const deptLabel =
                              att.department || matchedMember?.department || "";
                            const notReconfirmed =
                              curVer > 1 &&
                              att.responded !== false &&
                              (att.acknowledged_schedule_version ?? 1) < curVer;

                            return (
                              <span
                                key={`${att.member_id || att.name}-${idx}`}
                                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-white border border-slate-200/90 text-[11px] font-bold text-slate-800 shadow-2xs"
                              >
                                <span>{att.name}</span>
                                {(deptLabel || rkLabel) && (
                                  <span className="text-[10px] font-medium text-slate-400">
                                    {[deptLabel, rkLabel]
                                      .filter(Boolean)
                                      .join("·")}
                                  </span>
                                )}
                                {notReconfirmed && (
                                  <span
                                    title="변경된 일정을 아직 재확인하지 않았습니다."
                                    className="px-1 py-0.2 rounded bg-amber-100 text-amber-800 text-[9px] font-extrabold"
                                  >
                                    변경미확인
                                  </span>
                                )}
                              </span>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
