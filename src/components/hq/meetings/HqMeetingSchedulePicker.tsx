// src/components/hq/meetings/HqMeetingSchedulePicker.tsx
"use client";

import React, { useEffect, useMemo, useRef, useState } from "react";

interface Props {
  dateYmd: string; // "YYYY-MM-DD"
  startHm: string; // "HH:MM" (24h)
  endHm: string; // "HH:MM" (24h)
  onChange: (next: { dateYmd: string; startHm: string; endHm: string }) => void;
  disabled?: boolean;
}

const WEEKDAYS_KO = ["일", "월", "화", "수", "목", "금", "토"];

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function hmToMinutes(hm: string, fallback = 600): number {
  const m = /^(\d{1,2}):(\d{2})/.exec((hm || "").trim());
  if (!m) return fallback;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23 || mm < 0 || mm > 59) return fallback;
  return hh * 60 + mm;
}

export function minutesToHm(totalMin: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 50, totalMin));
  const hh = Math.floor(clamped / 60);
  const mm = clamped % 60;
  return `${pad2(hh)}:${pad2(mm)}`;
}

export function formatMinutesToKoreanAmPm(totalMin: number): string {
  const clamped = ((totalMin % 1440) + 1440) % 1440;
  const h24 = Math.floor(clamped / 60);
  const mm = clamped % 60;
  const period = h24 < 12 ? "오전" : "오후";
  const h12 = h24 % 12 === 0 ? 12 : h24 % 12;
  return `${period} ${h12}:${pad2(mm)}`;
}

export function formatDurationKorean(durationMin: number): string {
  if (durationMin <= 0) return "0분";
  const h = Math.floor(durationMin / 60);
  const m = durationMin % 60;
  if (h > 0 && m > 0) return `${h}시간 ${m}분`;
  if (h > 0) return `${h}시간`;
  return `${m}분`;
}

function formatYmdDotWithDow(ymd: string, includeYear = true): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((ymd || "").trim());
  if (!m) return ymd;
  const yr = Number(m[1]);
  const mo = Number(m[2]);
  const dy = Number(m[3]);
  const dt = new Date(yr, mo - 1, dy);
  const dow = WEEKDAYS_KO[dt.getDay()] || "";
  return includeYear
    ? `${yr}. ${mo}. ${dy} (${dow})`
    : `${mo}. ${dy} (${dow})`;
}

function formatMonthDayHeader(ymd: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((ymd || "").trim());
  if (!m) return "시간 선택";
  return `${Number(m[2])}월 ${Number(m[3])}일`;
}

/**
 * 사용자가 "14:20", "1420", "오후 2:20", "2:30" 등을 직접 입력했을 때 분(0~1439)으로 파싱
 */
function parseFlexibleTimeInput(raw: string): number | null {
  const text = raw.trim();
  if (!text) return null;

  const isPm = text.includes("오후") || /pm/i.test(text);
  const isAm = text.includes("오전") || /am/i.test(text);
  const cleaned = text.replace(/오전|오후|am|pm|\s+/gi, "");

  let hh = -1;
  let mm = 0;

  const colonMatch = /^(\d{1,2}):(\d{1,2})$/.exec(cleaned);
  if (colonMatch) {
    hh = Number(colonMatch[1]);
    mm = Number(colonMatch[2]);
  } else if (/^\d{3,4}$/.test(cleaned)) {
    if (cleaned.length === 3) {
      hh = Number(cleaned.slice(0, 1));
      mm = Number(cleaned.slice(1));
    } else {
      hh = Number(cleaned.slice(0, 2));
      mm = Number(cleaned.slice(2));
    }
  } else if (/^\d{1,2}$/.test(cleaned)) {
    hh = Number(cleaned);
    mm = 0;
  } else {
    return null;
  }

  if (mm < 0 || mm > 59) return null;
  if (isPm && hh >= 1 && hh <= 11) hh += 12;
  if (isAm && hh === 12) hh = 0;
  if (hh < 0 || hh > 23) return null;

  // 10분 단위로 반올림 정렬
  const snappedMm = Math.min(50, Math.round(mm / 10) * 10);
  return hh * 60 + snappedMm;
}

// 00:00 ~ 23:50 까지 10분 단위 전체 슬롯 (144개)
const ALL_10MIN_SLOTS: number[] = Array.from({ length: 144 }, (_, i) => i * 10);

function buildCalendarCells(year: number, month0: number) {
  const firstDow = new Date(year, month0, 1).getDay();
  const daysInMonth = new Date(year, month0 + 1, 0).getDate();
  const prevMonthDays = new Date(year, month0, 0).getDate();

  const cells: { ymd: string; day: number; inMonth: boolean; dow: number }[] = [];
  for (let i = firstDow - 1; i >= 0; i -= 1) {
    const d = prevMonthDays - i;
    const dt = new Date(year, month0 - 1, d);
    cells.push({
      ymd: `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`,
      day: d,
      inMonth: false,
      dow: dt.getDay(),
    });
  }
  for (let d = 1; d <= daysInMonth; d += 1) {
    const dt = new Date(year, month0, d);
    cells.push({
      ymd: `${year}-${pad2(month0 + 1)}-${pad2(d)}`,
      day: d,
      inMonth: true,
      dow: dt.getDay(),
    });
  }
  let nextD = 1;
  while (cells.length % 7 !== 0) {
    const dt = new Date(year, month0 + 1, nextD);
    cells.push({
      ymd: `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`,
      day: nextD,
      inMonth: false,
      dow: dt.getDay(),
    });
    nextD += 1;
  }
  return cells;
}

export default function HqMeetingSchedulePicker({
  dateYmd,
  startHm,
  endHm,
  onChange,
  disabled = false,
}: Props) {
  const [openMenu, setOpenMenu] = useState<"NONE" | "DATE" | "START" | "END">(
    "NONE"
  );
  const [timeQuery, setTimeQuery] = useState("");

  const rootRef = useRef<HTMLDivElement | null>(null);
  const selectedOptionRef = useRef<HTMLButtonElement | null>(null);

  const startMin = useMemo(() => {
    const raw = hmToMinutes(startHm, 600);
    return Math.min(23 * 60 + 40, Math.round(raw / 10) * 10);
  }, [startHm]);

  const endMin = useMemo(() => {
    const raw = hmToMinutes(endHm, startMin + 60);
    const snapped = Math.min(23 * 60 + 50, Math.round(raw / 10) * 10);
    return snapped > startMin ? snapped : Math.min(23 * 60 + 50, startMin + 30);
  }, [endHm, startMin]);

  const durationMin = Math.max(10, endMin - startMin);
  const durationLabel = formatDurationKorean(durationMin);

  // 달력 월 이동 상태
  const parsedDate = useMemo(() => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateYmd || "");
    if (!m) {
      const now = new Date();
      return { year: now.getFullYear(), month0: now.getMonth() };
    }
    return { year: Number(m[1]), month0: Number(m[2]) - 1 };
  }, [dateYmd]);

  const [calYear, setCalYear] = useState(parsedDate.year);
  const [calMonth0, setCalMonth0] = useState(parsedDate.month0);

  // 바깥 클릭 시 팝오버 닫기
  useEffect(() => {
    if (openMenu === "NONE") return;
    const handleOutside = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpenMenu("NONE");
        setTimeQuery("");
      }
    };
    document.addEventListener("mousedown", handleOutside);
    return () => document.removeEventListener("mousedown", handleOutside);
  }, [openMenu]);

  // 시간 드롭다운 오픈 시 현재 선택된 시간 위치로 즉시 스크롤
  useEffect(() => {
    if (openMenu === "START" || openMenu === "END") {
      const id = window.requestAnimationFrame(() => {
        selectedOptionRef.current?.scrollIntoView({
          block: "center",
        });
      });
      return () => window.cancelAnimationFrame(id);
    }
  }, [openMenu]);

  const handleSelectStartMin = (nextStart: number) => {
    const clampedStart = Math.max(0, Math.min(23 * 60 + 40, nextStart));
    // 기존 소요 시간(durationMin)을 유지하되 하루 끝(23:50) 이내로 보정
    const preservedEnd = Math.min(23 * 60 + 50, clampedStart + durationMin);
    const safeEnd =
      preservedEnd > clampedStart
        ? preservedEnd
        : Math.min(23 * 60 + 50, clampedStart + 10);

    onChange({
      dateYmd,
      startHm: minutesToHm(clampedStart),
      endHm: minutesToHm(safeEnd),
    });
    setOpenMenu("NONE");
    setTimeQuery("");
  };

  const handleSelectEndMin = (nextEnd: number) => {
    if (nextEnd <= startMin) return;
    const clampedEnd = Math.min(23 * 60 + 50, nextEnd);
    onChange({
      dateYmd,
      startHm: minutesToHm(startMin),
      endHm: minutesToHm(clampedEnd),
    });
    setOpenMenu("NONE");
    setTimeQuery("");
  };

  // 시작 시각 후보: 00:00 ~ 23:40 (종료 시각 최소 10분 확보)
  const startSlots = useMemo(() => {
    const base = ALL_10MIN_SLOTS.filter((m) => m <= 23 * 60 + 40);
    const q = timeQuery.trim();
    if (!q) return base;
    return base.filter((m) => {
      const ko = formatMinutesToKoreanAmPm(m);
      const hm24 = minutesToHm(m);
      return ko.includes(q) || hm24.includes(q) || hm24.replace(":", "").includes(q);
    });
  }, [timeQuery]);

  // 종료 시각 후보: 시작 시각 + 10분 부터 23:50 까지만 노출! (오전 11:50 시작 -> 오후 12:00부터 자동 시작)
  const endSlots = useMemo(() => {
    const base = ALL_10MIN_SLOTS.filter((m) => m > startMin);
    const q = timeQuery.trim();
    if (!q) return base;
    return base.filter((m) => {
      const ko = formatMinutesToKoreanAmPm(m);
      const hm24 = minutesToHm(m);
      const dur = formatDurationKorean(m - startMin);
      return (
        ko.includes(q) ||
        hm24.includes(q) ||
        hm24.replace(":", "").includes(q) ||
        dur.includes(q)
      );
    });
  }, [startMin, timeQuery]);

  const calendarCells = useMemo(
    () => buildCalendarCells(calYear, calMonth0),
    [calYear, calMonth0]
  );

  const todayYmd = useMemo(() => {
    const d = new Date();
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
  }, []);

  const shiftCalMonth = (delta: number) => {
    const dt = new Date(calYear, calMonth0 + delta, 1);
    setCalYear(dt.getFullYear());
    setCalMonth0(dt.getMonth());
  };

  return (
    <div ref={rootRef} className="rounded-2xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5">
      {/* 상단 플렉스 스타일 일정 한 줄 요약 + 소요 시간 */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-1.5 font-bold text-slate-800">
          <span className="text-slate-400">📅 일정</span>
          <span>
            {formatYmdDotWithDow(dateYmd, true)}{" "}
            {formatMinutesToKoreanAmPm(startMin)} –{" "}
            {formatYmdDotWithDow(dateYmd, false)}{" "}
            {formatMinutesToKoreanAmPm(endMin)}
          </span>
          <span className="ml-1 px-2 py-0.5 rounded-md bg-blue-50 text-brand font-extrabold text-[11px]">
            {durationLabel}
          </span>
        </div>
        <span className="text-[11px] text-slate-400 font-medium">
          10분 단위 선택
        </span>
      </div>

      {/* 내부 화이트 카드 (플렉스 일정 팝오버 카드 레이아웃 재현) */}
      <div className="rounded-xl bg-white border border-slate-200/90 p-3 shadow-2xs space-y-2.5">
        {/* 1) 날짜 선택 필드 */}
        <div className="relative">
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              setTimeQuery("");
              setCalYear(parsedDate.year);
              setCalMonth0(parsedDate.month0);
              setOpenMenu((prev) => (prev === "DATE" ? "NONE" : "DATE"));
            }}
            className={`w-full px-3 py-2 rounded-lg border text-left text-xs font-bold flex items-center justify-between transition-colors ${
              openMenu === "DATE"
                ? "border-brand ring-2 ring-brand/15 text-slate-900"
                : "border-slate-200 hover:border-slate-300 text-slate-800"
            } disabled:opacity-50 disabled:cursor-not-allowed`}
          >
            <span className="flex items-center gap-2">
              <span className="text-slate-400">🗓️</span>
              <span>{formatYmdDotWithDow(dateYmd, true)}</span>
            </span>
            <span className="text-[11px] text-slate-400">변경 ▾</span>
          </button>

          {openMenu === "DATE" && !disabled && (
            <div className="absolute left-0 top-full mt-1.5 w-72 rounded-2xl bg-white border border-slate-200 shadow-2xl p-3.5 z-50 text-xs">
              <div className="flex items-center justify-between mb-2.5">
                <button
                  type="button"
                  onClick={() => shiftCalMonth(-1)}
                  className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-600 font-bold"
                >
                  ‹
                </button>
                <div className="font-extrabold text-slate-900">
                  {calYear}년 {calMonth0 + 1}월
                </div>
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    onClick={() => {
                      onChange({
                        dateYmd: todayYmd,
                        startHm: minutesToHm(startMin),
                        endHm: minutesToHm(endMin),
                      });
                      setOpenMenu("NONE");
                    }}
                    className="px-2 py-1 rounded-md bg-slate-100 hover:bg-slate-200 text-[10px] font-bold text-slate-700"
                  >
                    오늘
                  </button>
                  <button
                    type="button"
                    onClick={() => shiftCalMonth(1)}
                    className="w-7 h-7 rounded-lg hover:bg-slate-100 text-slate-600 font-bold"
                  >
                    ›
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-7 text-center text-[10px] font-bold text-slate-400 mb-1">
                {WEEKDAYS_KO.map((w, idx) => (
                  <span
                    key={w}
                    className={
                      idx === 0
                        ? "text-rose-500"
                        : idx === 6
                          ? "text-blue-500"
                          : ""
                    }
                  >
                    {w}
                  </span>
                ))}
              </div>

              <div className="grid grid-cols-7 gap-0.5">
                {calendarCells.map((cell) => {
                  const isSelected = cell.ymd === dateYmd;
                  const isToday = cell.ymd === todayYmd;
                  return (
                    <button
                      key={cell.ymd}
                      type="button"
                      onClick={() => {
                        onChange({
                          dateYmd: cell.ymd,
                          startHm: minutesToHm(startMin),
                          endHm: minutesToHm(endMin),
                        });
                        setOpenMenu("NONE");
                      }}
                      className={`h-8 rounded-lg text-xs font-bold transition-colors ${
                        isSelected
                          ? "bg-brand text-white shadow-2xs"
                          : !cell.inMonth
                            ? "text-slate-300 hover:bg-slate-50"
                            : isToday
                              ? "bg-blue-50 text-brand border border-blue-200"
                              : cell.dow === 0
                                ? "text-rose-500 hover:bg-slate-100"
                                : cell.dow === 6
                                  ? "text-blue-600 hover:bg-slate-100"
                                  : "text-slate-700 hover:bg-slate-100"
                      }`}
                    >
                      {cell.day}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
        </div>

        {/* 2) 시작 시각 -> 종료 시각 (10분 단위 연속 드롭다운) */}
        <div className="flex items-center gap-2">
          {/* 시작 시각 버튼 & 팝오버 */}
          <div className="relative flex-1 min-w-0">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setTimeQuery("");
                setOpenMenu((prev) => (prev === "START" ? "NONE" : "START"));
              }}
              className={`w-full px-3 py-2 rounded-lg border text-left text-xs font-bold flex items-center justify-between transition-colors ${
                openMenu === "START"
                  ? "border-brand ring-2 ring-brand/15 text-slate-900"
                  : "border-slate-200 hover:border-slate-300 text-slate-800"
              } disabled:opacity-50 disabled:cursor-not-allowed`}
            >
              <span className="flex items-center gap-1.5 truncate">
                <span className="text-slate-400">🕒</span>
                <span>{formatMinutesToKoreanAmPm(startMin)}</span>
              </span>
              <span className="text-[10px] text-slate-400">▾</span>
            </button>

            {openMenu === "START" && !disabled && (
              <div className="absolute left-0 top-full mt-1.5 w-56 rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden z-50">
                <div className="p-2 border-b border-slate-100">
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200">
                    <span className="text-slate-400 text-xs">🕒</span>
                    <input
                      autoFocus
                      value={timeQuery}
                      onChange={(e) => setTimeQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const parsed = parseFlexibleTimeInput(timeQuery);
                          if (parsed !== null) {
                            handleSelectStartMin(parsed);
                          } else if (startSlots.length > 0) {
                            handleSelectStartMin(startSlots[0]);
                          }
                        }
                      }}
                      placeholder="시간 입력 (예: 오후 2:20)"
                      className="w-full bg-transparent text-xs font-semibold text-slate-800 outline-none placeholder:text-slate-400"
                    />
                  </div>
                </div>

                <div className="px-3.5 pt-2 pb-1 text-[11px] font-bold text-slate-400">
                  {formatMonthDayHeader(dateYmd)}
                </div>

                <div className="max-h-64 overflow-y-auto px-1.5 pb-2 custom-scroll">
                  {startSlots.length === 0 ? (
                    <div className="py-6 text-center text-xs text-slate-400 font-medium">
                      일치하는 시각이 없습니다
                    </div>
                  ) : (
                    startSlots.map((slotMin) => {
                      const isSel = slotMin === startMin;
                      return (
                        <button
                          key={slotMin}
                          ref={isSel ? selectedOptionRef : undefined}
                          type="button"
                          onClick={() => handleSelectStartMin(slotMin)}
                          className={`w-full px-3 py-2 rounded-lg text-left text-xs flex items-center justify-between transition-colors ${
                            isSel
                              ? "bg-slate-100 text-slate-950 font-extrabold"
                              : "text-slate-700 font-semibold hover:bg-slate-50"
                          }`}
                        >
                          <span>{formatMinutesToKoreanAmPm(slotMin)}</span>
                          {isSel && (
                            <span className="text-brand text-[11px] font-black">
                              ✓
                            </span>
                          )}
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>

          <span className="text-slate-400 font-bold text-sm shrink-0">→</span>

          {/* 종료 시각 버튼 & 팝오버 (시작 시각 이후 10분 단위만 표시 + 소요시간 표시) */}
          <div className="relative flex-1 min-w-0">
            <button
              type="button"
              disabled={disabled}
              onClick={() => {
                setTimeQuery("");
                setOpenMenu((prev) => (prev === "END" ? "NONE" : "END"));
              }}
              className={`w-full px-3 py-2 rounded-lg border text-left text-xs font-bold flex items-center justify-between transition-colors ${
                openMenu === "END"
                  ? "border-brand ring-2 ring-brand/15 text-slate-900"
                  : "border-slate-200 hover:border-slate-300 text-slate-800"
              } disabled:opacity-50 disabled:cursor-not-allowed`}
            >
              <span className="flex items-center gap-1.5 truncate">
                <span className="text-slate-400">🕒</span>
                <span>{formatMinutesToKoreanAmPm(endMin)}</span>
              </span>
              <span className="text-[10px] text-slate-400">▾</span>
            </button>

            {openMenu === "END" && !disabled && (
              <div className="absolute right-0 top-full mt-1.5 w-60 rounded-2xl bg-white border border-slate-200 shadow-2xl overflow-hidden z-50">
                <div className="p-2 border-b border-slate-100">
                  <div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-50 border border-slate-200">
                    <span className="text-slate-400 text-xs">🕒</span>
                    <input
                      autoFocus
                      value={timeQuery}
                      onChange={(e) => setTimeQuery(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          const parsed = parseFlexibleTimeInput(timeQuery);
                          if (parsed !== null && parsed > startMin) {
                            handleSelectEndMin(parsed);
                          } else if (endSlots.length > 0) {
                            handleSelectEndMin(endSlots[0]);
                          }
                        }
                      }}
                      placeholder="시간 입력 (예: 오후 4:30)"
                      className="w-full bg-transparent text-xs font-semibold text-slate-800 outline-none placeholder:text-slate-400"
                    />
                  </div>
                </div>

                <div className="px-3.5 pt-2 pb-1 flex items-center justify-between text-[11px] font-bold text-slate-400">
                  <span>{formatMonthDayHeader(dateYmd)}</span>
                  <span>소요 시간</span>
                </div>

                <div className="max-h-64 overflow-y-auto px-1.5 pb-2 custom-scroll">
                  {endSlots.length === 0 ? (
                    <div className="py-6 text-center text-xs text-slate-400 font-medium">
                      선택 가능한 종료 시각이 없습니다
                    </div>
                  ) : (
                    endSlots.map((slotMin) => {
                      const isSel = slotMin === endMin;
                      const diff = slotMin - startMin;
                      return (
                        <button
                          key={slotMin}
                          ref={isSel ? selectedOptionRef : undefined}
                          type="button"
                          onClick={() => handleSelectEndMin(slotMin)}
                          className={`w-full px-3 py-2 rounded-lg text-left text-xs flex items-center justify-between gap-2 transition-colors ${
                            isSel
                              ? "bg-slate-100 text-slate-950 font-extrabold"
                              : "text-slate-700 font-semibold hover:bg-slate-50"
                          }`}
                        >
                          <span>{formatMinutesToKoreanAmPm(slotMin)}</span>
                          <span
                            className={`text-[11px] font-bold ${
                              isSel ? "text-brand" : "text-slate-400"
                            }`}
                          >
                            {formatDurationKorean(diff)}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* 3) 하단 플렉스 스타일 소요 시간 텍스트 ("30분", "1시간 20분", "5시간") */}
        <div className="text-xs font-bold text-slate-500 pl-0.5">
          {durationLabel}
        </div>
      </div>
    </div>
  );
}
