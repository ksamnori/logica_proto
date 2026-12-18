// src/components/common/AcademyUpcomingMeetingsBanner.tsx
"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { hqFetch } from "@/lib/hq/clientApi";
import { notifyHqMeetingsMutated } from "@/lib/hq/meetingsRealtime";
import type { HqMeetingItem, HqMeetingRsvpStatus } from "@/lib/hq/types";
import { subscribePostgresChanges } from "@/lib/postgresRealtimeHub";

const URL_REGEX = /https?:\/\/[^\s<>"')]+/i;

function formatMeetingWhen(startIso?: string | null, endIso?: string | null): {
  dDayLabel: string;
  dDayTone: string;
  scheduleLabel: string;
} {
  if (!startIso) {
    return {
      dDayLabel: "일정조율",
      dDayTone: "bg-slate-200 text-slate-700",
      scheduleLabel: "일시 추후 확정",
    };
  }
  const d = new Date(startIso);
  if (Number.isNaN(d.getTime())) {
    return {
      dDayLabel: "예정",
      dDayTone: "bg-indigo-100 text-indigo-700",
      scheduleLabel: String(startIso),
    };
  }

  const now = new Date();
  const todayStart = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate()
  ).getTime();
  const targetDayStart = new Date(
    d.getFullYear(),
    d.getMonth(),
    d.getDate()
  ).getTime();
  const diffDays = Math.round((targetDayStart - todayStart) / 86_400_000);

  let dDayLabel = `D-${diffDays}`;
  let dDayTone = "bg-indigo-100 text-indigo-700";
  if (d.getTime() <= now.getTime()) {
    dDayLabel = "진행중";
    dDayTone = "bg-rose-600 text-white animate-pulse";
  } else if (diffDays === 0) {
    dDayLabel = "오늘 회의";
    dDayTone = "bg-indigo-600 text-white";
  } else if (diffDays === 1) {
    dDayLabel = "내일";
    dDayTone = "bg-amber-500 text-white";
  }

  const weekdays = ["일", "월", "화", "수", "목", "금", "토"];
  const fmtHm = (dt: Date) => {
    const h = dt.getHours();
    const ampm = h < 12 ? "오전" : "오후";
    const h12 = h % 12 === 0 ? 12 : h % 12;
    const m = String(dt.getMinutes()).padStart(2, "0");
    return `${ampm} ${h12}:${m}`;
  };
  const dateStr = `${d.getMonth() + 1}/${d.getDate()}(${weekdays[d.getDay()]})`;
  const endDt = endIso ? new Date(endIso) : null;
  const timeStr =
    endDt && !Number.isNaN(endDt.getTime())
      ? `${fmtHm(d)} – ${fmtHm(endDt)}`
      : fmtHm(d);

  return {
    dDayLabel,
    dDayTone,
    scheduleLabel: `${dateStr} ${timeStr}`,
  };
}

export default function AcademyUpcomingMeetingsBanner({
  instId,
  instName,
}: {
  instId: string;
  instName: string;
}) {
  const [meetings, setMeetings] = useState<HqMeetingItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [collapsed, setCollapsed] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const [layoutOffset, setLayoutOffset] = useState<{
    rightClearancePx: number;
    stackBelowHeader: boolean;
  }>({ rightClearancePx: 790, stackBelowHeader: false });

  const loadInvitedMeetings = useCallback(async () => {
    if (!instId) return;
    try {
      const res = await hqFetch<{
        success?: boolean;
        data?: { meetings?: HqMeetingItem[] };
      }>("/api/hq/meetings?scope=my_invited");
      if (Array.isArray(res?.data?.meetings)) {
        setMeetings(res.data.meetings);
      }
    } catch {
      // ignore
    }
  }, [instId]);

  useEffect(() => {
    if (!instId) return;
    void loadInvitedMeetings();

    const onFocus = () => void loadInvitedMeetings();
    const onRsvpSync = () => void loadInvitedMeetings();
    window.addEventListener("focus", onFocus);
    window.addEventListener("logica:meeting-rsvp-updated", onRsvpSync);

    const unsubMsg = subscribePostgresChanges(
      { table: "internal_chat_message", events: ["INSERT"] },
      (payload) => {
        const content = String((payload.new as any)?.content || "");
        if (content.includes("[MEETING_INVITE]")) {
          void loadInvitedMeetings();
        }
      }
    );

    const interval = setInterval(() => void loadInvitedMeetings(), 60_000);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("logica:meeting-rsvp-updated", onRsvpSync);
      unsubMsg();
      clearInterval(interval);
    };
  }, [instId, loadInvitedMeetings]);

  const upcomingList = useMemo(() => {
    const nowMs = Date.now();
    return meetings
      .filter((m) => {
        if (m.has_schedule && m.start_at) {
          const startMs = new Date(m.start_at).getTime();
          const endMs = m.end_at
            ? new Date(m.end_at).getTime()
            : startMs + 90 * 60_000;
          if (!Number.isNaN(endMs) && endMs < nowMs) return false;
          // 30일 이내 예정 미팅 노출
          if (!Number.isNaN(startMs) && startMs - nowMs > 30 * 86_400_000) {
            return false;
          }
          return true;
        }
        // 일정 미정인 경우: 이미 회의록 본문이 작성된 아카이브는 참석 요청 배너에서 제외
        if (m.summary_notes?.trim() || m.has_summary_notes) return false;
        const createdMs = new Date(m.created_at).getTime();
        return Number.isNaN(createdMs) || nowMs - createdMs <= 14 * 86_400_000;
      })
      .sort((a, b) => {
        const ta = a.start_at
          ? new Date(a.start_at).getTime()
          : Number.MAX_SAFE_INTEGER;
        const tb = b.start_at
          ? new Date(b.start_at).getTime()
          : Number.MAX_SAFE_INTEGER;
        return ta - tb;
      });
  }, [meetings]);

  // 우측 상단 플로팅 TopHeader의 실시간 폭(펼침/접힘 포함)을 감지하여 겹침 원천 차단
  useEffect(() => {
    if (!instId || upcomingList.length === 0) return;

    const recalc = () => {
      const parentEl = wrapperRef.current?.parentElement;
      const headerEl = document.getElementById("logica-academy-floating-header");
      const parentWidth = parentEl ? parentEl.clientWidth : window.innerWidth;
      const headerWidth = headerEl ? headerEl.offsetWidth : 740;
      // right-8(32px) + 여유 간격(16px) = 48px
      const clearance = Math.ceil(headerWidth + 48);
      // 좌측 ml-5(20px) 제외 시 최소 480px 이상 확보되면 좌측 나란히 배치, 좁은 창이면 플로팅 헤더 아래로 배치
      const availableLeft = parentWidth - clearance - 20;
      setLayoutOffset({
        rightClearancePx: clearance,
        stackBelowHeader: availableLeft < 480,
      });
    };

    recalc();
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => recalc())
        : null;

    const headerEl = document.getElementById("logica-academy-floating-header");
    const parentEl = wrapperRef.current?.parentElement;
    if (ro && headerEl) ro.observe(headerEl);
    if (ro && parentEl) ro.observe(parentEl);
    window.addEventListener("resize", recalc);

    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", recalc);
    };
  }, [instId, upcomingList.length]);

  if (!instId || upcomingList.length === 0) return null;

  const handleRsvp = async (meetingId: string, rsvp: HqMeetingRsvpStatus) => {
    if (busyId) return;
    setBusyId(meetingId);
    try {
      const res = await hqFetch<{
        success: boolean;
        data?: { meetings?: HqMeetingItem[] };
      }>("/api/hq/meetings", {
        method: "POST",
        body: { action: "RSVP", id: meetingId, rsvp },
      });
      if (Array.isArray(res?.data?.meetings)) {
        setMeetings(res.data.meetings);
      } else {
        await loadInvitedMeetings();
      }
      window.dispatchEvent(
        new CustomEvent("logica:meeting-rsvp-updated", {
          detail: { meetingId, rsvp },
        })
      );
      notifyHqMeetingsMutated();
    } catch (err: unknown) {
      alert(err instanceof Error ? err.message : "참석 여부 저장 실패");
    } finally {
      setBusyId(null);
    }
  };

  const unrespondedCount = upcomingList.filter((m) => {
    const att = m.attendees.find(
      (a) =>
        (a.member_id && String(a.member_id) === instId) ||
        (!a.member_id && a.name === instName)
    );
    return att?.responded === false;
  }).length;

  return (
    <div
      ref={wrapperRef}
      style={
        layoutOffset.stackBelowHeader
          ? undefined
          : { marginRight: `${layoutOffset.rightClearancePx}px` }
      }
      className={`mb-2.5 shrink-0 z-20 transition-[margin] duration-300 ${
        layoutOffset.stackBelowHeader ? "mx-5 mt-[86px]" : "ml-5 mt-4"
      }`}
    >
      <div className="rounded-2xl border border-indigo-200/90 bg-gradient-to-r from-indigo-50/95 via-white to-blue-50/90 shadow-xs overflow-hidden">
        <div className="px-4 py-2 flex items-center justify-between gap-2 border-b border-indigo-100/80">
          <div className="flex items-center gap-2 min-w-0">
            <span className="text-xs font-extrabold text-indigo-800 flex items-center gap-1.5">
              <span>📅</span>
              <span>본부 합동 회의 일정 ({upcomingList.length}건)</span>
            </span>
            {unrespondedCount > 0 && (
              <span className="px-2 py-0.5 rounded-full bg-rose-500 text-white text-[10px] font-extrabold shrink-0">
                참석 응답 대기 {unrespondedCount}건
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={() => setCollapsed((v) => !v)}
            className="text-[11px] font-bold text-indigo-600 hover:text-indigo-900 shrink-0"
          >
            {collapsed ? "일정 펼치기 ▾" : "간략히 접기 ▴"}
          </button>
        </div>

        {!collapsed && (
          <div className="divide-y divide-indigo-100/70 max-h-44 overflow-y-auto custom-scroll">
            {upcomingList.map((m) => {
              const myAtt = m.attendees.find(
                (a) =>
                  (a.member_id && String(a.member_id) === instId) ||
                  (!a.member_id && a.name === instName)
              );
              const responded = myAtt ? myAtt.responded !== false : false;
              const myRsvp = responded && myAtt ? myAtt.rsvp : null;
              const { dDayLabel, dDayTone, scheduleLabel } = formatMeetingWhen(
                m.start_at,
                m.end_at
              );
              const urlMatch = (m.location_or_url || "").match(URL_REGEX);
              const videoUrl = urlMatch ? urlMatch[0] : "";
              const started = Boolean(
                m.has_schedule &&
                  m.start_at &&
                  new Date(m.start_at).getTime() <= Date.now()
              );

              return (
                <div
                  key={m.id}
                  className="px-4 py-2.5 flex flex-wrap items-center justify-between gap-2.5 text-xs"
                >
                  <div className="flex flex-wrap items-center gap-2 min-w-0">
                    <span
                      className={`px-2 py-0.5 rounded-md text-[10.5px] font-extrabold shrink-0 ${dDayTone}`}
                    >
                      {dDayLabel}
                    </span>
                    <span className="font-extrabold text-slate-900 truncate max-w-[260px] sm:max-w-[360px]">
                      {m.title}
                    </span>
                    <span className="text-[11.5px] font-bold text-indigo-700 shrink-0">
                      · {scheduleLabel}
                    </span>
                    <span className="text-[11px] font-medium text-slate-500 shrink-0">
                      (주최: {m.organizer_name}
                      {m.location_or_url && !videoUrl
                        ? ` · ${m.location_or_url}`
                        : ""}
                      )
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {videoUrl && (
                      <a
                        href={videoUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2.5 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-[11px] font-extrabold transition-colors"
                      >
                        🎥 화상회의 입장 ↗
                      </a>
                    )}

                    {(
                      [
                        {
                          code: "ATTENDING" as const,
                          label: "✓ 참석",
                          activeCls:
                            "bg-emerald-600 text-white border-emerald-600",
                        },
                        {
                          code: "MAYBE" as const,
                          label: "? 미정",
                          activeCls: "bg-amber-500 text-white border-amber-500",
                        },
                        {
                          code: "DECLINED" as const,
                          label: "✕ 불참",
                          activeCls: "bg-rose-600 text-white border-rose-600",
                        },
                      ] as const
                    ).map((opt) => {
                      const active = myRsvp === opt.code;
                      return (
                        <button
                          key={opt.code}
                          type="button"
                          disabled={busyId === m.id || started}
                          onClick={() => void handleRsvp(m.id, opt.code)}
                          className={`px-2.5 py-1 rounded-lg border text-[11px] font-extrabold transition-colors disabled:opacity-45 ${
                            active
                              ? opt.activeCls
                              : "bg-white hover:bg-slate-50 text-slate-600 border-slate-200"
                          }`}
                        >
                          {opt.label}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
