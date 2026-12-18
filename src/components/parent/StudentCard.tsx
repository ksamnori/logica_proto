// src/components/parent/StudentCard.tsx
"use client";

import React, { useState, useEffect, useMemo, useRef } from "react";
import { supabase } from "@/lib/supabase";
import { createClient } from "@supabase/supabase-js";
import { useRouter } from "next/navigation";
import { getStudentPortalExtraDataAction, getStudentPortalExamDataAction } from "@/app/actions/parentAuth";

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

// 💡 오늘의 KST 날짜 구하기 헬퍼 함수
const getKSTDateStr = (offsetDays = 0) => {
  const kstAdjusted = new Date(
    Date.now() + 9 * 3600000 - 6 * 3600000 + offsetDays * 86400000
  );
  return kstAdjusted.toISOString().split("T")[0];
};

// 💡 상담 유형별 파스텔 테마 컬러
const getConsultBadgeColor = (type: string) => {
  switch (type) {
    case "퇴원상담":
      return "bg-[#FFE4E6] text-[#BE123C]";
    case "신규상담":
    case "입학상담":
      return "bg-[#DCFCE7] text-[#15803D]";
    case "태도상담":
      return "bg-[#FEF3C7] text-[#B45309]";
    case "성적상담":
      return "bg-[#DBEAFE] text-[#1D4ED8]";
    default:
      return "bg-[#F1F5F9] text-[#475569]";
  }
};

const WEEKDAYS = ["일", "월", "화", "수", "목", "금", "토"];

// "10월 6일 화요일"
const formatKDate = (dateStr: string) => {
  if (!dateStr) return "";
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  return `${d.getMonth() + 1}월 ${d.getDate()}일 ${WEEKDAYS[d.getDay()]}요일`;
};

// "2026.09.03"
const formatShortDate = (dateStr?: string | null) => {
  if (!dateStr) return "";
  const clean = String(dateStr).split("T")[0];
  const parts = clean.split("-");
  if (parts.length === 3) {
    return `${parts[0]}.${parts[1]}.${parts[2]}`;
  }
  return clean;
};

// "10월 7일(수) 22:00"
const formatDueLabel = (iso: string) => {
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  return `${d.getMonth() + 1}월 ${d.getDate()}일(${WEEKDAYS[d.getDay()]}) ${String(
    d.getHours()
  ).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};

// 페이지 번호 배열을 읽기 쉬운 구간 문자열(예: "12~15, 18쪽")로 변환
const formatPageRanges = (pages: number[], maxSegments = 3): string => {
  if (!pages || pages.length === 0) return "";
  const sorted = Array.from(new Set(pages.filter((p) => p > 0))).sort(
    (a, b) => a - b
  );
  if (sorted.length === 0) return "";

  const ranges: string[] = [];
  let start = sorted[0];
  let prev = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    const cur = sorted[i];
    if (cur === prev + 1) {
      prev = cur;
    } else {
      ranges.push(start === prev ? `${start}` : `${start}~${prev}`);
      start = cur;
      prev = cur;
    }
  }
  ranges.push(start === prev ? `${start}` : `${start}~${prev}`);

  if (ranges.length > maxSegments) {
    const tail = ranges.slice(ranges.length - maxSegments);
    return `... ${tail.join(", ")}쪽`;
  }
  return `${ranges.join(", ")}쪽`;
};

// 🌟 방사 차트용 스마트 텍스트 줄바꿈 함수 (12글자 기준)
const splitLabel = (label: string) => {
  if (!label) return [];
  if (label.length <= 12) return [label];

  const words = label.split(" ");
  if (words.length === 1) {
    const mid = Math.ceil(label.length / 2);
    return [label.substring(0, mid), label.substring(mid)];
  }

  let midIdx = 0;
  let minDiff = Infinity;
  let currentLen = 0;

  for (let i = 0; i < words.length - 1; i++) {
    currentLen += words[i].length + (i > 0 ? 1 : 0);
    const diff = Math.abs(currentLen - label.length / 2);
    if (diff < minDiff) {
      minDiff = diff;
      midIdx = i;
    }
  }

  return [
    words.slice(0, midIdx + 1).join(" "),
    words.slice(midIdx + 1).join(" "),
  ];
};

// 🌟 방사 차트 컴포넌트 (최초: 은은한 슬레이트 점선 / 고친 뒤: 선명한 블루 실선 최상단 강조)
const RadarChart = ({ data }: { data: any[] }) => {
  if (!data || data.length < 3) {
    return (
      <div className="text-center text-[#64748B] text-[13.5px] py-6 leading-relaxed">
        최근 2개월 단원이 3개 이상 쌓이면
        <br />
        방사형 그래프로 보여드려요.
      </div>
    );
  }

  const size = 280;
  const padX = 28;
  const padY = 8;
  const center = size / 2;
  const radius = size * 0.34;
  const levels = 5;

  const pointsFin = data.map((d, i) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
    const value = Math.max(0.01, d.final_rate / 100);
    return {
      x: center + radius * value * Math.cos(angle),
      y: center + radius * value * Math.sin(angle),
    };
  });

  const pointsInit = data.map((d, i) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
    const value = Math.max(0.01, d.initial_rate / 100);
    return {
      x: center + radius * value * Math.cos(angle),
      y: center + radius * value * Math.sin(angle),
    };
  });

  const labelPoints = data.map((d, i) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
    return {
      labelX: center + (radius + 29) * Math.cos(angle),
      labelY: center + (radius + 29) * Math.sin(angle),
      label: d.name,
    };
  });

  const bgPolygons = Array.from({ length: levels }).map((_, levelIndex) => {
    const r = radius * ((levelIndex + 1) / levels);
    const pts = data
      .map((_, i) => {
        const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
        return `${center + r * Math.cos(angle)},${center + r * Math.sin(angle)}`;
      })
      .join(" ");
    return (
      <polygon
        key={levelIndex}
        points={pts}
        fill={levelIndex === levels - 1 ? "rgba(241, 245, 249, 0.45)" : "none"}
        stroke="#E2E8F0"
        strokeWidth="1"
      />
    );
  });

  const axes = data.map((_, i) => {
    const angle = -Math.PI / 2 + (Math.PI * 2 * i) / data.length;
    return (
      <line
        key={i}
        x1={center}
        y1={center}
        x2={center + radius * Math.cos(angle)}
        y2={center + radius * Math.sin(angle)}
        stroke="#E2E8F0"
        strokeWidth="1"
      />
    );
  });

  const polyFinStr = pointsFin.map((p) => `${p.x},${p.y}`).join(" ");
  const polyInitStr = pointsInit.map((p) => `${p.x},${p.y}`).join(" ");

  return (
    <svg
      width="100%"
      height={size}
      viewBox={`${-padX} ${-padY} ${size + padX * 2} ${size + padY * 2}`}
    >
      {bgPolygons}
      {axes}

      {/* 1) 고친 뒤 성취도 영역 채우기 (산뜻한 블루 틴트) */}
      <polygon
        points={polyFinStr}
        fill="rgba(37, 99, 235, 0.14)"
        stroke="none"
      />

      {/* 2) 처음 성취도: 주황색 점선 + 오렌지 영역으로 블루와 선명하게 대비 */}
      <polygon
        points={polyInitStr}
        fill="rgba(249, 115, 22, 0.22)"
        stroke="#F97316"
        strokeWidth="2.1"
        strokeDasharray="5 3"
        strokeLinejoin="round"
      />

      {/* 3) 고친 뒤 성취도 외곽선: 최상단 블루 실선 강조 */}
      <polygon
        points={polyFinStr}
        fill="none"
        stroke="#2563EB"
        strokeWidth="2.8"
        strokeLinejoin="round"
        style={{ filter: "drop-shadow(0 1px 3px rgba(37, 99, 235, 0.25))" }}
      />
      {pointsInit.map((p, i) => (
        <circle
          key={`init-dot-${i}`}
          cx={p.x}
          cy={p.y}
          r="3.2"
          fill="#F97316"
          stroke="#FFFFFF"
          strokeWidth="1.2"
        />
      ))}
      {pointsFin.map((p, i) => {
        const isSameAsInit =
          Math.abs((data[i]?.final_rate || 0) - (data[i]?.initial_rate || 0)) < 1;
        return (
          <g key={`fin-dot-${i}`}>
            <circle
              cx={p.x}
              cy={p.y}
              r="4.2"
              fill="#2563EB"
              stroke="#FFFFFF"
              strokeWidth="1.5"
            />
            {isSameAsInit && (
              <circle cx={p.x} cy={p.y} r="1.8" fill="#F97316" />
            )}
          </g>
        );
      })}

      {labelPoints.map((p, i) => {
        const lines = splitLabel(p.label);
        return (
          <text
            key={`text-${i}`}
            fontSize="10.5"
            fill="#334155"
            textAnchor="middle"
            fontWeight="600"
          >
            {lines.length === 1 ? (
              <tspan x={p.labelX} y={p.labelY} dominantBaseline="central">
                {lines[0]}
              </tspan>
            ) : (
              <>
                <tspan x={p.labelX} y={p.labelY - 6} dominantBaseline="central">
                  {lines[0]}
                </tspan>
                <tspan x={p.labelX} y={p.labelY + 6} dominantBaseline="central">
                  {lines[1]}
                </tspan>
              </>
            )}
          </text>
        );
      })}
    </svg>
  );
};

type PortalTestSubTabId = "weekly" | "weekly_incorrect" | "midterm" | "quarterly";

const MOBILE_COMPETENCY_META: Record<
  string,
  { textCls: string; dotColor: string }
> = {
  문제해결: { textCls: "text-blue-700", dotColor: "#1d4ed8" },
  추론: { textCls: "text-indigo-700", dotColor: "#4338ca" },
  의사소통: { textCls: "text-emerald-700", dotColor: "#047857" },
  연결: { textCls: "text-amber-700", dotColor: "#b45309" },
  정보처리: { textCls: "text-cyan-700", dotColor: "#0e7490" },
};

function fmtMobileScore(val: number): string {
  const r = roundScore(val);
  return Number.isInteger(r) ? String(r) : r.toFixed(1);
}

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
    if (/[가-힣ㄱ-ㅎㅏ-ㅣ]/.test(ch)) w += 8.4;
    else if (ch === " ") w += 3.5;
    else w += 5.3;
  }
  return Math.max(56, Math.ceil(w));
}

// 📊 정기평가(중간·분기) 모바일 그룹 막대 그래프 (세로 길이를 컴팩트하게 최적화)
const MobileGroupedBarChart = ({
  items,
  myLegendColor = "#1e493b",
  avgBarColor = "#94a3b8",
  ariaLabel,
}: {
  items: {
    labelLine1: string;
    labelLine2?: string;
    myPct: number;
    avgPct: number;
    myColor?: string;
  }[];
  myLegendColor?: string;
  avgBarColor?: string;
  ariaLabel: string;
}) => {
  if (!items || items.length === 0) return null;

  const hasSubLabel = items.some((it) => Boolean(it.labelLine2));
  const width = 340;
  const padLeft = 28;
  const padRight = 10;
  const padTop = 20;
  const plotHeight = 102;
  const padBottom = hasSubLabel ? 36 : 24;
  const height = padTop + plotHeight + padBottom;
  const plotWidth = width - padLeft - padRight;
  const step = plotWidth / items.length;
  const barW = items.length <= 3 ? 20 : 14;
  const gap = 3;

  const getY = (pct: number) => {
    const clamped = Math.max(0, Math.min(100, Number(pct) || 0));
    return padTop + plotHeight - (clamped / 100) * plotHeight;
  };

  return (
    <div className="flex flex-col gap-1.5 pt-1">
      <div className="flex items-center justify-center gap-4 text-[11.5px] font-semibold text-[#334155]">
        <span className="inline-flex items-center gap-1.5">
          <span
            className="w-2.5 h-2.5 rounded-[2px]"
            style={{ backgroundColor: myLegendColor }}
          />
          내 성취율(%)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            className="w-2.5 h-2.5 rounded-[2px]"
            style={{ backgroundColor: avgBarColor }}
          />
          응시 평균(%)
        </span>
      </div>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="w-full"
        style={{ height }}
        role="img"
        aria-label={ariaLabel}
      >
        {[0, 25, 50, 75, 100].map((v) => (
          <g key={v}>
            <line
              x1={padLeft}
              y1={getY(v)}
              x2={width - padRight}
              y2={getY(v)}
              stroke={v === 0 ? "#CBD5E1" : "#F1F5F9"}
              strokeWidth={v === 0 ? "1.2" : "1"}
            />
            <text
              x={padLeft - 5}
              y={getY(v) + 3.5}
              fontSize="9.5"
              fill="#64748B"
              textAnchor="end"
              fontWeight="600"
            >
              {v}
            </text>
          </g>
        ))}

        {items.map((it, idx) => {
          const cx = padLeft + step * idx + step / 2;
          const myX = cx - barW - gap / 2;
          const avgX = cx + gap / 2;
          const myY = getY(it.myPct);
          const avgY = getY(it.avgPct);
          const myH = Math.max(it.myPct > 0 ? 2 : 0, padTop + plotHeight - myY);
          const avgH = Math.max(it.avgPct > 0 ? 2 : 0, padTop + plotHeight - avgY);
          const fillMy = it.myColor || myLegendColor;

          return (
            <g key={`${it.labelLine1}-${idx}`}>
              {myH > 0 && (
                <rect
                  x={myX}
                  y={myY}
                  width={barW}
                  height={myH}
                  rx="3.5"
                  fill={fillMy}
                />
              )}
              {avgH > 0 && (
                <rect
                  x={avgX}
                  y={avgY}
                  width={barW}
                  height={avgH}
                  rx="3.5"
                  fill={avgBarColor}
                />
              )}

              <text
                x={myX + barW / 2}
                y={Math.max(10, myY - 4)}
                fontSize="9"
                fill={fillMy}
                textAnchor="middle"
                fontWeight="800"
              >
                {it.myPct}%
              </text>
              <text
                x={avgX + barW / 2}
                y={Math.max(10, avgY - 4)}
                fontSize="8.5"
                fill="#64748B"
                textAnchor="middle"
                fontWeight="700"
              >
                {it.avgPct}%
              </text>

              <text
                x={cx}
                y={padTop + plotHeight + 14}
                fontSize="10.5"
                fill="#1E293B"
                textAnchor="middle"
                fontWeight="700"
              >
                {it.labelLine1}
              </text>
              {it.labelLine2 && (
                <text
                  x={cx}
                  y={padTop + plotHeight + 26}
                  fontSize="9"
                  fill="#64748B"
                  textAnchor="middle"
                  fontWeight="600"
                >
                  {it.labelLine2}
                </text>
              )}
            </g>
          );
        })}
      </svg>
    </div>
  );
};

// 📋 모바일 정기평가(중간평가 · 분기평가) 세로형 리포트 뷰 (점수 + 세부 채점표 + 그래프 2개, 선생님 코멘트 제외)
const MobilePeriodicEvalReport = ({
  reports,
  subTab,
  selectedIdx,
  onSelectIdx,
}: {
  reports: any[];
  subTab: "midterm" | "quarterly";
  selectedIdx: number;
  onSelectIdx: (idx: number) => void;
}) => {
  const evalName = subTab === "quarterly" ? "분기평가" : "중간평가";

  if (!reports || reports.length === 0) {
    return (
      <div className="rounded-xl border border-[#E2E8F0] bg-white px-4 py-10 text-center text-[14px] text-[#64748B]">
        아직 응시한 {evalName} 기록이 없어요.
      </div>
    );
  }

  const safeIdx = Math.min(selectedIdx, Math.max(0, reports.length - 1));
  const report = reports[safeIdx];
  const scoreDiff = roundScore((report.initTotalScore || 0) - (report.cohortAvgInit || 0));

  // 모바일 가로폭에 맞춰 메인 문항을 5개씩 행 블록으로 분할 (중간 20문항=4줄, 분기 30문항=6줄)
  const CHUNK_SIZE = 5;
  const questionChunks: any[][] = [];
  const qs = report.questions || [];
  for (let i = 0; i < qs.length; i += CHUNK_SIZE) {
    questionChunks.push(qs.slice(i, i + CHUNK_SIZE));
  }

  const activeCompRows = (report.compRows || []).filter((r: any) => r.qCount > 0);
  const compBarItems = activeCompRows.map((r: any) => ({
    labelLine1: r.name,
    myPct: r.initPct ?? 0,
    avgPct: r.cohortPct ?? 0,
  }));

  const diffColorMap: Record<string, string> = {
    BASIC: "#0f766e",
    MID: "#1e3a8a",
    KILLER: "#7c3aed",
  };
  const activeDiffRows = (report.diffRows || []).filter((r: any) => r.qCount > 0);
  const diffBarItems = activeDiffRows.map((r: any) => ({
    labelLine1: r.label,
    labelLine2: r.axisRange,
    myPct: r.initPct ?? 0,
    avgPct: r.cohortPct ?? 0,
    myColor: diffColorMap[r.key] || "#0f766e",
  }));

  const formatShortEvalDate = (raw: string) => {
    if (!raw) return "-";
    const d = new Date(raw);
    if (isNaN(d.getTime())) return String(raw);
    return `${d.getFullYear()}. ${d.getMonth() + 1}. ${d.getDate()}.`;
  };

  const formatAxisDate = (raw: string) => {
    if (!raw) return "";
    const d = new Date(raw);
    if (isNaN(d.getTime())) return "";
    const yy = String(d.getFullYear()).slice(2);
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yy}.${mm}.${dd}`;
  };

  // 회차별 점수 막대그래프 데이터 (과거 → 최신 순)
  const chronological = [...reports]
    .map((rep, origIdx) => ({ rep, origIdx }))
    .reverse();

  const renderPeriodicTrendBarChart = () => {
    const height = 212;
    const padLeft = 34;
    const padRight = 14;
    const padTop = 30;
    const padBottom = 40;
    const plotH = height - padTop - padBottom;
    const xStep = chronological.length <= 2 ? 110 : 78;
    const width = Math.max(320, padLeft + padRight + chronological.length * xStep);
    const getY = (val: number) =>
      padTop + plotH - (Math.max(0, Math.min(100, Number(val) || 0)) / 100) * plotH;

    const avgPts = chronological
      .map(({ rep }, i) => {
        const cx = padLeft + i * xStep + xStep / 2;
        return `${cx},${getY(rep.cohortAvgInit || 0)}`;
      })
      .join(" ");

    return (
      <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-3.5 flex flex-col gap-2">
        <div className="flex items-center justify-between gap-2">
          <div>
            <h4 className="text-[15px] font-bold text-[#1E293B]">
              {evalName} 점수 막대그래프
            </h4>
            <p className="text-[11.5px] text-[#64748B] mt-0.5">
              {reports.length > 1
                ? "막대를 누르면 해당 회차의 상세 점수표를 볼 수 있어요."
                : "이번 평가의 내 원점수와 응시자 평균 비교예요."}
            </p>
          </div>
          <div className="flex items-center gap-3 text-[11px] font-semibold text-[#475569] shrink-0">
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-[2px] bg-[#1e493b]" />내 점수
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="w-2.5 h-2.5 rounded-full border-2 border-[#94A3B8] bg-white" />
              응시 평균
            </span>
          </div>
        </div>

        <div className="w-full overflow-x-auto overflow-y-hidden pb-0.5">
          <svg
            viewBox={`0 0 ${width} ${height}`}
            className="w-full"
            style={{ minWidth: width, height }}
            role="img"
            aria-label={`${evalName} 점수 막대그래프`}
          >
            {[0, 25, 50, 75, 100].map((v) => (
              <g key={v}>
                <line
                  x1={padLeft}
                  y1={getY(v)}
                  x2={width - padRight}
                  y2={getY(v)}
                  stroke={v === 0 ? "#CBD5E1" : "#F1F5F9"}
                  strokeWidth={v === 0 ? "1.2" : "1"}
                />
                <text
                  x={padLeft - 6}
                  y={getY(v) + 3.5}
                  fontSize="9.5"
                  fill="#64748B"
                  textAnchor="end"
                  fontWeight="600"
                >
                  {v}
                </text>
              </g>
            ))}

            {chronological.map(({ rep, origIdx }, i) => {
              const cx = padLeft + i * xStep + xStep / 2;
              const isSelected = origIdx === safeIdx;
              const myScore = Number(rep.initTotalScore) || 0;
              const avgScore = Number(rep.cohortAvgInit) || 0;
              const yMy = getY(myScore);
              const barW = chronological.length === 1 ? 38 : 28;
              const rawCourse = String(rep.courseBadge || rep.title || evalName)
                .replace(/^초등\s*/, "초")
                .replace(/^중등\s*/, "중")
                .trim();
              const shortLabel =
                rawCourse.length > 9 ? `${rawCourse.slice(0, 9)}..` : rawCourse;
              const dateLabel = formatAxisDate(rep.effective_date || rep.created_at);

              return (
                <g
                  key={rep.assignment_id || i}
                  onClick={() => onSelectIdx(origIdx)}
                  className="cursor-pointer"
                >
                  {isSelected && reports.length > 1 && (
                    <rect
                      x={cx - barW / 2 - 5}
                      y={padTop - 4}
                      width={barW + 10}
                      height={plotH + 8}
                      rx="7"
                      fill="#ECFDF5"
                      stroke="#10B981"
                      strokeWidth="1.2"
                      strokeDasharray="3 2"
                    />
                  )}
                  <rect
                    x={cx - barW / 2}
                    y={padTop}
                    width={barW}
                    height={plotH}
                    rx="5"
                    fill="#F8FAFC"
                  />
                  {myScore > 0 && (
                    <rect
                      x={cx - barW / 2}
                      y={yMy}
                      width={barW}
                      height={Math.max(2, padTop + plotH - yMy)}
                      rx="5"
                      fill={isSelected ? "#1e493b" : "#64748B"}
                    />
                  )}
                  {chronological.length === 1 && avgScore > 0 && (
                    <line
                      x1={cx - barW / 2 - 14}
                      y1={getY(avgScore)}
                      x2={cx + barW / 2 + 14}
                      y2={getY(avgScore)}
                      stroke="#94A3B8"
                      strokeWidth="2"
                      strokeDasharray="4 3"
                    />
                  )}
                  <text
                    x={cx}
                    y={Math.max(14, yMy - 6)}
                    fontSize="11.5"
                    fill={isSelected ? "#1e493b" : "#334155"}
                    textAnchor="middle"
                    fontWeight="800"
                  >
                    {fmtMobileScore(myScore)}점
                  </text>
                  <text
                    x={cx}
                    y={padTop + plotH + 15}
                    fontSize="10"
                    fill={isSelected ? "#0F766E" : "#334155"}
                    textAnchor="middle"
                    fontWeight="700"
                  >
                    {shortLabel}
                  </text>
                  {dateLabel && (
                    <text
                      x={cx}
                      y={padTop + plotH + 28}
                      fontSize="9"
                      fill="#94A3B8"
                      textAnchor="middle"
                      fontWeight="600"
                    >
                      {dateLabel}
                    </text>
                  )}
                </g>
              );
            })}

            {chronological.length >= 2 && (
              <polyline
                points={avgPts}
                fill="none"
                stroke="#94A3B8"
                strokeWidth="2"
                strokeDasharray="4 3"
              />
            )}

            {chronological.map(({ rep }, i) => {
              const cx = padLeft + i * xStep + xStep / 2;
              const avgScore = Number(rep.cohortAvgInit) || 0;
              return (
                <g key={`avg-dot-${i}`}>
                  <circle
                    cx={cx}
                    cy={getY(avgScore)}
                    r="3.8"
                    fill="#FFFFFF"
                    stroke="#94A3B8"
                    strokeWidth="2"
                  />
                  {chronological.length === 1 && (
                    <text
                      x={cx + 28}
                      y={getY(avgScore) + 3.5}
                      fontSize="9.5"
                      fill="#64748B"
                      fontWeight="700"
                    >
                      평균 {fmtMobileScore(avgScore)}점
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        </div>
      </section>
    );
  };

  return (
    <div className="flex flex-col gap-3.5">
      {/* 0. 상단 분기평가/중간평가 성적 막대그래프 */}
      {renderPeriodicTrendBarChart()}

      {/* 여러 회차 응시 시 상단 회차 선택 칩 */}
      {reports.length > 1 && (
        <div className="flex gap-1.5 overflow-x-auto pb-0.5">
          {reports.map((rep: any, idx: number) => {
            const active = idx === safeIdx;
            const chipLabel =
              rep.courseBadge && rep.courseBadge !== rep.title
                ? `${rep.courseBadge} (${fmtMobileScore(rep.initTotalScore)}점)`
                : `${rep.title} (${fmtMobileScore(rep.initTotalScore)}점)`;
            return (
              <button
                key={rep.assignment_id || idx}
                type="button"
                onClick={() => onSelectIdx(idx)}
                className={`shrink-0 rounded-lg px-3 py-1.5 text-[12px] font-bold border transition-colors ${
                  active
                    ? "bg-[#1e493b] text-white border-[#1e493b] shadow-sm"
                    : "bg-white text-[#475569] border-[#CBD5E1]"
                }`}
              >
                {chipLabel}
              </button>
            );
          })}
        </div>
      )}

      {/* 1. 종합 점수 요약 카드 (세로 길이 절약을 위한 가로 배치) */}
      <section className="rounded-xl bg-gradient-to-br from-[#1e493b] to-[#0f251d] text-white p-4 shadow-sm">
        <div className="flex items-center justify-between gap-2 text-[11.5px]">
          <span className="inline-flex items-center rounded-md bg-white/15 px-2 py-0.5 font-bold text-emerald-100">
            과정: {report.courseBadge || evalName}
          </span>
          <span className="text-emerald-100/80 tabular-nums">
            {formatShortEvalDate(report.effective_date || report.created_at)}
          </span>
        </div>
        <h3 className="text-[15px] font-extrabold text-white mt-1.5 leading-snug">
          {report.title}
        </h3>

        <div className="mt-3 pt-3 border-t border-white/15 flex items-end justify-between gap-3">
          <div>
            <div className="text-[11px] font-semibold text-emerald-200/90">
              원점수 종합 성적
            </div>
            <div className="flex items-baseline gap-1 mt-0.5">
              <span className="text-[34px] font-black leading-none tracking-tight tabular-nums text-white">
                {fmtMobileScore(report.initTotalScore)}
              </span>
              <span className="text-[14px] font-bold text-emerald-100">점</span>
              <span className="text-[11px] text-emerald-200/70 ml-0.5">/ 100</span>
            </div>
          </div>

          <div className="flex flex-col items-end gap-1.5">
            <div className="rounded-lg bg-white/10 border border-white/15 px-2.5 py-1 text-right">
              <span className="text-[11px] text-emerald-100/85 mr-1.5">응시 평균</span>
              <span className="text-[14px] font-extrabold tabular-nums text-white">
                {fmtMobileScore(report.cohortAvgInit)}점
              </span>
              {scoreDiff !== 0 && (
                <span
                  className={`ml-1.5 text-[11px] font-bold tabular-nums ${
                    scoreDiff > 0 ? "text-emerald-300" : "text-rose-200"
                  }`}
                >
                  ({scoreDiff > 0 ? `+${fmtMobileScore(scoreDiff)}` : fmtMobileScore(scoreDiff)})
                </span>
              )}
            </div>
            <div className="flex items-center gap-1.5 text-[11px] font-bold">
              <span className="rounded-full bg-emerald-400/20 text-emerald-200 px-2 py-0.5">
                ○ 정답 {report.fullCorrectCount}
              </span>
              <span className="rounded-full bg-amber-400/25 text-amber-200 px-2 py-0.5">
                △ 부분 {report.partialCount}
              </span>
              <span className="rounded-full bg-rose-400/20 text-rose-200 px-2 py-0.5">
                × 오답 {report.wrongCount}
              </span>
            </div>
          </div>
        </div>
      </section>

      {/* 2. 문항별 세부 채점표 (5문항 단위 컴팩트 테이블) */}
      <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-3.5 flex flex-col gap-2.5">
        <div className="flex flex-col gap-1">
          <div className="flex items-baseline justify-between gap-2">
            <h4 className="text-[15px] font-bold text-[#1E293B]">
              문항별 상세 채점 결과
            </h4>
            <span className="text-[11.5px] font-semibold text-[#64748B]">
              메인 {report.totalMainQuestions}문항
              {report.totalSubItems > report.totalMainQuestions
                ? ` · 세부 ${report.totalSubItems}문항`
                : ""}
            </span>
          </div>
          <p className="text-[11px] text-[#64748B]">
            ○ 완답 · △ 부분점수(서브문항 일부 정답 포함) · × 오답
          </p>
        </div>

        <div className="flex flex-col gap-2">
          {questionChunks.map((chunk, cIdx) => {
            const emptySlots = Math.max(0, CHUNK_SIZE - chunk.length);
            return (
              <div
                key={cIdx}
                className="overflow-hidden rounded-lg border border-[#CBD5E1]"
              >
                <table className="w-full table-fixed border-collapse text-center">
                  <tbody>
                    {/* 문항 번호 행 */}
                    <tr className="bg-[#F1F5F9] border-b border-[#CBD5E1]">
                      <th className="w-[50px] py-1 text-[10.5px] font-bold text-[#475569] border-r border-[#CBD5E1]">
                        문항
                      </th>
                      {chunk.map((q: any) => (
                        <td
                          key={q.qNum}
                          className="py-1 text-[12px] font-extrabold text-[#1E293B] border-r border-[#E2E8F0] last:border-r-0 tabular-nums"
                        >
                          {q.qNum}
                          {q.subCount > 1 && (
                            <span className="text-[9px] font-semibold text-[#64748B] ml-0.5">
                              ({q.subCount})
                            </span>
                          )}
                        </td>
                      ))}
                      {Array.from({ length: emptySlots }).map((_, eIdx) => (
                        <td
                          key={`empty-num-${eIdx}`}
                          className="py-1 bg-[#F8FAFC] border-r border-[#E2E8F0] last:border-r-0"
                        />
                      ))}
                    </tr>

                    {/* 교과역량 행 (주 역량 크게 · 보조 역량 작게) */}
                    <tr className="bg-white border-b border-[#E2E8F0]">
                      <th className="py-1 text-[10px] font-bold text-[#475569] bg-[#F8FAFC] border-r border-[#CBD5E1]">
                        교과역량
                      </th>
                      {chunk.map((q: any) => (
                        <td
                          key={q.qNum}
                          className="py-1 px-0.5 border-r border-[#E2E8F0] last:border-r-0 align-middle"
                        >
                          <div className="flex flex-col items-center justify-center leading-none">
                            {(q.competencies || []).map((comp: string, idx: number) => {
                              const meta = MOBILE_COMPETENCY_META[comp] || {
                                textCls: "text-slate-700",
                              };
                              return (
                                <span
                                  key={comp}
                                  className={`${meta.textCls} whitespace-nowrap ${
                                    idx === 0
                                      ? "text-[10.5px] font-black leading-[1.15]"
                                      : "text-[8.5px] font-semibold leading-[1.1] opacity-80 mt-[1px]"
                                  }`}
                                >
                                  {comp}
                                </span>
                              );
                            })}
                          </div>
                        </td>
                      ))}
                      {Array.from({ length: emptySlots }).map((_, eIdx) => (
                        <td
                          key={`empty-comp-${eIdx}`}
                          className="py-1 bg-[#F8FAFC] border-r border-[#E2E8F0] last:border-r-0"
                        />
                      ))}
                    </tr>

                    {/* 정답률 (중간평가) 또는 배점·정답률 (분기평가) 행 */}
                    <tr className="bg-white border-b border-[#E2E8F0]">
                      <th className="py-1 text-[9.5px] font-bold text-[#475569] bg-[#F8FAFC] border-r border-[#CBD5E1] tracking-tight">
                        {report.hideQuestionPoints ? "정답률" : "배점·정답률"}
                      </th>
                      {chunk.map((q: any) => {
                        const accColor =
                          q.diffTier === "KILLER"
                            ? "text-purple-700 font-extrabold"
                            : q.diffTier === "BASIC"
                            ? "text-emerald-700 font-bold"
                            : "text-[#475569] font-semibold";
                        return (
                          <td
                            key={q.qNum}
                            className={`py-1 px-0.5 text-[9.5px] border-r border-[#E2E8F0] last:border-r-0 tabular-nums whitespace-nowrap ${accColor}`}
                          >
                            {report.hideQuestionPoints
                              ? `${q.questionAccPct}%`
                              : `${fmtMobileScore(q.maxScore)}점·${q.questionAccPct}%`}
                          </td>
                        );
                      })}
                      {Array.from({ length: emptySlots }).map((_, eIdx) => (
                        <td
                          key={`empty-acc-${eIdx}`}
                          className="py-1 bg-[#F8FAFC] border-r border-[#E2E8F0] last:border-r-0"
                        />
                      ))}
                    </tr>

                    {/* 채점 결과 행 */}
                    <tr>
                      <th className="py-1 text-[10px] font-bold text-[#475569] bg-[#F8FAFC] border-r border-[#CBD5E1]">
                        결과
                      </th>
                      {chunk.map((q: any) => {
                        const isO = q.status === "O";
                        const isTri = q.status === "TRI";
                        return (
                          <td
                            key={q.qNum}
                            className={`py-1 px-0.5 font-black border-r border-[#E2E8F0] last:border-r-0 align-middle ${
                              isO
                                ? "bg-emerald-50/60 text-emerald-600"
                                : isTri
                                ? "bg-amber-50/70 text-amber-600"
                                : "bg-rose-50/60 text-rose-500"
                            }`}
                          >
                            <div className="flex flex-col items-center justify-center leading-none">
                              <span className="text-[13px]">
                                {isO ? "○" : isTri ? "△" : "×"}
                              </span>
                              {isTri && !report.hideQuestionPoints && (
                                <span className="text-[8.5px] font-extrabold text-amber-700 mt-0.5 tabular-nums">
                                  {fmtMobileScore(q.initEarned)}/{fmtMobileScore(q.maxScore)}
                                </span>
                              )}
                            </div>
                          </td>
                        );
                      })}
                      {Array.from({ length: emptySlots }).map((_, eIdx) => (
                        <td
                          key={`empty-res-${eIdx}`}
                          className="py-1 bg-[#F8FAFC] border-r border-[#E2E8F0] last:border-r-0"
                        />
                      ))}
                    </tr>
                  </tbody>
                </table>
              </div>
            );
          })}
        </div>
      </section>

      {/* 3. 그래프 1 — 교과 역량별 성취 분석 */}
      <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-3.5 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[15px] font-bold text-[#1E293B]">
            교과 역량별 성취 분석
          </h4>
          <span className="rounded-md bg-[#F1F5F9] px-2 py-0.5 text-[10.5px] font-bold text-[#475569]">
            주·보조 역량 반영
          </span>
        </div>

        <table className="w-full text-[11.5px] border-collapse">
          <thead>
            <tr className="bg-[#F8FAFC] border-y border-[#E2E8F0] text-[#475569]">
              <th className="py-1.5 pl-2 text-left font-bold">교과 역량</th>
              <th className="py-1.5 text-center font-bold w-11">만점</th>
              <th className="py-1.5 text-center font-bold w-11">평균</th>
              <th className="py-1.5 text-center font-bold w-12 bg-[#F1F5F9]/80 text-[#0F172A]">
                획득
              </th>
              <th className="py-1.5 pr-1.5 text-center font-bold w-13 text-[#1e493b]">
                성취율
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#F1F5F9]">
            {(report.compRows || []).map((row: any) => {
              const meta = MOBILE_COMPETENCY_META[row.name] || {
                textCls: "text-slate-800",
                dotColor: "#475569",
              };
              const isEmpty = row.qCount === 0;
              return (
                <tr key={row.name} className={isEmpty ? "opacity-45" : ""}>
                  <td className="py-1.5 pl-2 font-bold text-[#1E293B]">
                    <span className="inline-flex items-center gap-1.5">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: meta.dotColor }}
                      />
                      <span className={meta.textCls}>{row.name}</span>
                      <span className="text-[10.5px] font-semibold text-[#94A3B8]">
                        ({row.qCount})
                      </span>
                    </span>
                  </td>
                  <td className="py-1.5 text-center text-[#64748B] font-semibold tabular-nums">
                    {isEmpty ? "-" : fmtMobileScore(row.maxScore)}
                  </td>
                  <td className="py-1.5 text-center text-[#64748B] font-semibold tabular-nums">
                    {isEmpty ? "-" : fmtMobileScore(row.cohortAvg)}
                  </td>
                  <td className="py-1.5 text-center font-extrabold text-[#0F172A] bg-[#F8FAFC] tabular-nums">
                    {isEmpty ? "-" : fmtMobileScore(row.initEarned)}
                  </td>
                  <td className="py-1.5 pr-1.5 text-center font-extrabold tabular-nums">
                    {isEmpty || row.initPct === null ? (
                      <span className="text-[#94A3B8]">-</span>
                    ) : (
                      <span
                        className={
                          row.initPct >= 80
                            ? "text-emerald-600"
                            : row.initPct < 50
                            ? "text-rose-500"
                            : "text-[#1E293B]"
                        }
                      >
                        {row.initPct}%
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        <MobileGroupedBarChart
          items={compBarItems}
          myLegendColor="#1e493b"
          avgBarColor="#94a3b8"
          ariaLabel="교과 역량별 성취율 막대 그래프"
        />
      </section>

      {/* 4. 그래프 2 — 체감 난이도별 성취 분석 (표 → 실수/고난도 하이라이트 → 막대그래프) */}
      <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-3.5 flex flex-col gap-2.5">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-[15px] font-bold text-[#1E293B]">
            체감 난이도별 성취 분석
          </h4>
          <span className="rounded-md bg-indigo-50 px-2 py-0.5 text-[10.5px] font-bold text-indigo-700">
            문항 정답률 기준
          </span>
        </div>

        <table className="w-full text-[11.5px] border-collapse">
          <thead>
            <tr className="bg-[#F8FAFC] border-y border-[#E2E8F0] text-[#475569]">
              <th className="py-1.5 pl-2 text-left font-bold">체감 구간</th>
              <th className="py-1.5 text-center font-bold w-11">만점</th>
              <th className="py-1.5 text-center font-bold w-11">평균</th>
              <th className="py-1.5 text-center font-bold w-12 bg-[#F1F5F9]/80 text-[#0F172A]">
                획득
              </th>
              <th className="py-1.5 pr-1.5 text-center font-bold w-13 text-[#1e493b]">
                성취율
              </th>
            </tr>
          </thead>
          <tbody className="divide-y divide-[#F1F5F9]">
            {(report.diffRows || []).map((row: any) => {
              const isEmpty = row.qCount === 0;
              return (
                <tr key={row.key} className={isEmpty ? "opacity-45" : ""}>
                  <td className="py-1.5 pl-2 font-bold text-[#1E293B]">
                    <span>{row.label}</span>
                    <span className="text-[10.5px] font-semibold text-[#64748B] ml-1">
                      ({row.qCount}문항)
                    </span>
                  </td>
                  <td className="py-1.5 text-center text-[#64748B] font-semibold tabular-nums">
                    {isEmpty ? "-" : fmtMobileScore(row.maxScore)}
                  </td>
                  <td className="py-1.5 text-center text-[#64748B] font-semibold tabular-nums">
                    {isEmpty ? "-" : fmtMobileScore(row.cohortAvg)}
                  </td>
                  <td className="py-1.5 text-center font-extrabold text-[#0F172A] bg-[#F8FAFC] tabular-nums">
                    {isEmpty ? "-" : fmtMobileScore(row.initEarned)}
                  </td>
                  <td className="py-1.5 pr-1.5 text-center font-extrabold tabular-nums">
                    {isEmpty ? (
                      <span className="text-[#94A3B8]">-</span>
                    ) : (
                      <span
                        className={
                          row.initPct >= 80
                            ? "text-emerald-600"
                            : row.initPct < 50
                            ? "text-rose-500"
                            : "text-[#1E293B]"
                        }
                      >
                        {row.initPct}%
                      </span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>

        {/* 아쉬운 실수 & 고난도 정복 하이라이트 */}
        <div className="flex flex-col gap-1.5">
          <div className="rounded-lg bg-amber-50/70 border border-amber-200/80 px-2.5 py-1.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-extrabold text-amber-800 shrink-0">
              ⚠️ 아쉬운 실수
            </span>
            {(report.mistakeQuestions || []).length > 0 ? (
              <div className="flex flex-wrap justify-end gap-1">
                {report.mistakeQuestions.map((q: any) => (
                  <span
                    key={q.qNum}
                    className="text-[10.5px] font-bold bg-white text-amber-900 border border-amber-300 px-1.5 py-0.5 rounded tabular-nums"
                  >
                    {q.qNum}번{q.status === "TRI" ? " △" : ""}({q.questionAccPct}%)
                  </span>
                ))}
              </div>
            ) : (
              <span className="text-[11px] font-bold text-emerald-700">
                기본 문항 실수 없음 ✨
              </span>
            )}
          </div>

          <div className="rounded-lg bg-purple-50/70 border border-purple-200/80 px-2.5 py-1.5 flex items-center justify-between gap-2">
            <span className="text-[11px] font-extrabold text-purple-800 shrink-0">
              🌟 고난도 정복
            </span>
            {(report.killerSolvedQuestions || []).length > 0 ? (
              <div className="flex flex-wrap justify-end gap-1">
                {report.killerSolvedQuestions.map((q: any) => (
                  <span
                    key={q.qNum}
                    className="text-[10.5px] font-bold bg-white text-purple-900 border border-purple-300 px-1.5 py-0.5 rounded tabular-nums"
                  >
                    {q.qNum}번({q.questionAccPct}%)
                  </span>
                ))}
              </div>
            ) : (
              <span className="text-[11px] font-semibold text-[#64748B]">
                {report.hasKillerQuestions
                  ? "심화 문항 집중 도전 권장"
                  : "이번 시험 고난도 문항 없음"}
              </span>
            )}
          </div>

          {(report.weakTopics || []).length > 0 && (
            <div className="rounded-lg bg-[#F8FAFC] border border-[#E2E8F0] px-2.5 py-1.5 flex items-start justify-between gap-2">
              <span className="text-[11px] font-extrabold text-[#475569] shrink-0 pt-0.5">
                📌 보완 핵심 유형
              </span>
              <div className="flex flex-wrap justify-end gap-1">
                {report.weakTopics.map((topic: string, tIdx: number) => (
                  <span
                    key={`${topic}-${tIdx}`}
                    className="text-[10.5px] font-bold bg-white text-[#334155] border border-[#CBD5E1] px-1.5 py-0.5 rounded"
                  >
                    {topic}
                  </span>
                ))}
              </div>
            </div>
          )}
        </div>

        <MobileGroupedBarChart
          items={diffBarItems}
          myLegendColor="#0f766e"
          avgBarColor="#cbd5e1"
          ariaLabel="체감 난이도별 성취율 막대 그래프"
        />
      </section>
    </div>
  );
};

export default function StudentCard({
  student,
  authToken,
  parentId,
}: {
  student: any;
  authToken?: string | null;
  parentId?: string | null;
}) {
  const router = useRouter();

  const authSupabase = useMemo(() => {
    if (!authToken) return supabase;
    return createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
      {
        global: {
          headers: {
            Authorization: `Bearer ${authToken}`,
          },
        },
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }
    );
  }, [authToken]);
  const [activeTab, setActiveTab] = useState<
    "attendance" | "progress" | "homework" | "makeup" | "exam" | "consultation"
  >("attendance");

  // 캘린더용 상태
  const [currentMonth, setCurrentMonth] = useState(new Date());
  const [selectedDate, setSelectedDate] = useState(new Date());

  // 수업 일지 데이터 로딩 상태 (과제 탭에서 활용)
  const [lessonLogs, setLessonLogs] = useState<any[]>([]);
  const [isLogsLoading, setIsLogsLoading] = useState(false);
  const [showAllLogs, setShowAllLogs] = useState(false);

  // 성적 탭 하위 탭 및 4종 테스트·리포트 데이터 상태
  const [activeExamSubTab, setActiveExamSubTab] =
    useState<PortalTestSubTabId>("weekly");
  const [showAllExamRecordsByTab, setShowAllExamRecordsByTab] = useState<
    Record<"weekly" | "weekly_incorrect", boolean>
  >({
    weekly: false,
    weekly_incorrect: false,
  });
  const [selectedEvalIdxByTab, setSelectedEvalIdxByTab] = useState<
    Record<"midterm" | "quarterly", number>
  >({
    midterm: 0,
    quarterly: 0,
  });
  const [examResultsBySubTab, setExamResultsBySubTab] = useState<
    Record<PortalTestSubTabId, any[]>
  >({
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
  const [mainTextbooks, setMainTextbooks] = useState<any[]>([]);
  const [schoolExams, setSchoolExams] = useState<any[]>([]);
  const [isExamLoading, setIsExamLoading] = useState(false);
  const growthScrollRef = useRef<HTMLDivElement | null>(null);
  const examBundlePromiseRef = useRef<{ key: string; promise: Promise<any> } | null>(null);
  const examDataLoadedKeyRef = useRef<string | null>(null);

  // 모바일 성적 그래프도 열릴 때 가장 최근 회차(오른쪽 끝)로 자동 스크롤
  useEffect(() => {
    if (activeTab !== "exam") return;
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
  }, [activeTab, activeExamSubTab, isExamLoading, examResultsBySubTab]);

  const fetchExamBundleCached = (forceRefresh = false) => {
    const cacheKey = `${student?.student_id || ""}_${parentId || ""}_${authToken || ""}`;
    if (!forceRefresh && examBundlePromiseRef.current && examBundlePromiseRef.current.key === cacheKey) {
      return examBundlePromiseRef.current.promise;
    }
    const promise = getStudentPortalExamDataAction({
      parentId,
      authToken,
      studentId: student.student_id,
    });
    examBundlePromiseRef.current = { key: cacheKey, promise };
    return promise;
  };

  // 🌟 보강 관리 상태
  const [makeups, setMakeups] = useState<any[]>([]);
  const [isMakeupLoading, setIsMakeupLoading] = useState(false);

  // 토스트 팝업 상태 관리
  const [toastMessage, setToastMessage] = useState<string | null>(null);
  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 2500);
  };

  // 🌟 [첫 화면 요약] 마감 전이면서 아직 끝내지 않은 과제 수 (조회 실패 시 줄을 숨김)
  const [pendingHw, setPendingHw] = useState<{
    count: number;
    nextDue: string | null;
  } | null>(null);
  useEffect(() => {
    if (!student?.student_id) return;
    const loadPendingHomework = async () => {
      try {
        const { data, error } = await authSupabase
          .from("student_homework_result")
          .select("status, homework_assignment!inner(homework_title, due_date)")
          .eq("student_id", student.student_id)
          .gte("homework_assignment.due_date", new Date().toISOString());
        if (error) throw error;
        const DONE = ["제출완료", "채점완료", "완료", "최종완료"];
        const dues = (data || [])
          .map((r: any) => ({
            status: r.status,
            hw: unwrap(r.homework_assignment) as any,
          }))
          .filter(
            (r) =>
              r.hw &&
              r.hw.homework_title !== "[시스템] 수업 진도 완료 기록" &&
              !DONE.includes(r.status)
          )
          .map((r) => r.hw.due_date as string)
          .sort();
        setPendingHw({ count: dues.length, nextDue: dues[0] || null });
      } catch (e) {
        console.warn("남은 과제 조회 실패:", e);
        setPendingHw(null);
      }
    };
    loadPendingHomework();
  }, [student?.student_id]);

  // 🌟 [첫 화면 요약 + 성적 탭 백그라운드 선로딩] 카드 마운트 시 단 1회 호출로 4종 성적·단원성취도·정기평가 리포트·학교시험 모두 선로딩
  useEffect(() => {
    if (student?.student_id) {
      const key = `${student.student_id}_${parentId || ""}_${authToken || ""}`;
      if (examDataLoadedKeyRef.current !== key) {
        loadPortalExamBundle().then(() => {
          examDataLoadedKeyRef.current = key;
        });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [student?.student_id, parentId, authToken]);

  const activeEnrollment = student.enrollment?.find(
    (e: any) => !isEndedEnrollment(e) && unwrap(e.class)?.name
  );
  const currentClass = activeEnrollment ? unwrap(activeEnrollment.class) : null;
  const className = currentClass?.name || "소속 반 없음";
  const classId = currentClass?.class_id;

  const consultLogs = student.consultation_log
    ? [...student.consultation_log].sort(
        (a: any, b: any) =>
          new Date(b.created_at).getTime() - new Date(a.created_at).getTime()
      )
    : [];

  // 학생이 수강 중이거나 과거에 수강했던 모든 반 ID 추출
  const allEnrolledClassIds = useMemo(() => {
    const ids = new Set<string>();
    if (classId) ids.add(classId);
    (student.enrollment || []).forEach((e: any) => {
      const cid = unwrap(e.class)?.class_id || e.class_id;
      if (cid) ids.add(cid);
    });
    return Array.from(ids);
  }, [classId, student.enrollment]);

  // 수업일지 파싱 헬퍼
  const parseRawLessonLogs = (rawLogs: any[]) => {
    return (rawLogs || [])
      .map((log) => {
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
          (c: any) => String(c.student_id) === String(student.student_id)
        );

        return {
          ...log,
          parsed_progress: pDesc,
          parsed_homework: hDesc,
          my_individual_comment: myComment ? myComment.comment : null,
        };
      })
      .filter(
        (l) =>
          l.parsed_progress || l.parsed_homework || l.my_individual_comment
      );
  };

  // 초기 마운트 시 student.individual_makeup 선반영 및 서버 액션으로 전체 수업일지·보강 내역 로드
  useEffect(() => {
    if (!student?.student_id) return;

    if (Array.isArray(student.individual_makeup) && student.individual_makeup.length > 0) {
      const sortedInitialMakeups = [...student.individual_makeup].sort((a, b) =>
        String(b.schedule_date || "").localeCompare(String(a.schedule_date || ""))
      );
      setMakeups(sortedInitialMakeups);
    }

    let cancelled = false;
    const loadLogsAndMakeups = async () => {
      setIsLogsLoading(true);
      setIsMakeupLoading(true);
      try {
        const res = await getStudentPortalExtraDataAction({
          parentId,
          authToken,
          studentId: student.student_id,
          classIds: allEnrolledClassIds,
        });

        if (!cancelled && res.success) {
          setLessonLogs(parseRawLessonLogs(res.lessonLogs || []));
          if (res.makeups && res.makeups.length > 0) {
            setMakeups(res.makeups);
          } else if (!Array.isArray(student.individual_makeup)) {
            setMakeups([]);
          }
          return;
        }

        // 폴백: 클라이언트 authSupabase 직접 조회
        if (allEnrolledClassIds.length > 0) {
          const { data: cLogs } = await authSupabase
            .from("daily_lesson_log")
            .select(
              "lesson_log_id, actual_date, homework_desc, lesson_log_student_comment(student_id, comment)"
            )
            .in("class_id", allEnrolledClassIds)
            .order("actual_date", { ascending: false });
          if (!cancelled && cLogs) {
            setLessonLogs(parseRawLessonLogs(cLogs));
          }
        }
        const { data: mData } = await authSupabase
          .from("individual_makeup")
          .select("*, instructor(name)")
          .eq("student_id", student.student_id)
          .order("schedule_date", { ascending: false });
        if (!cancelled && mData && mData.length > 0) {
          setMakeups(mData);
        }
      } catch (err) {
        console.error("수업일지/보강 로드 에러:", err);
      } finally {
        if (!cancelled) {
          setIsLogsLoading(false);
          setIsMakeupLoading(false);
        }
      }
    };

    loadLogsAndMakeups();
    return () => {
      cancelled = true;
    };
  }, [student?.student_id, authToken, parentId, allEnrolledClassIds, authSupabase]);

  // 성적 데이터 로드 (마운트 시 이미 선로딩되었으면 로딩 스피너 없이 즉시 표시)
  useEffect(() => {
    if (activeTab === "exam" && student?.student_id) {
      const key = `${student.student_id}_${parentId || ""}_${authToken || ""}`;
      if (examDataLoadedKeyRef.current === key) {
        return;
      }
      const loadAllExamData = async () => {
        setIsExamLoading(true);
        await loadPortalExamBundle();
        examDataLoadedKeyRef.current = key;
        setIsExamLoading(false);
      };
      loadAllExamData();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, student?.student_id, parentId, authToken]);

  const loadPortalExamBundle = async () => {
    try {
      const actionRes = await fetchExamBundleCached();
      if (actionRes && actionRes.success) {
        setExamResultsBySubTab({
          weekly: actionRes.examResultsBySubTab?.weekly || [],
          weekly_incorrect: actionRes.examResultsBySubTab?.weekly_incorrect || [],
          midterm: actionRes.examResultsBySubTab?.midterm || [],
          quarterly: actionRes.examResultsBySubTab?.quarterly || [],
        });
        setCategoryAnalysisBySubTab({
          weekly: actionRes.categoryAnalysisBySubTab?.weekly || [],
          weekly_incorrect:
            actionRes.categoryAnalysisBySubTab?.weekly_incorrect || [],
        });
        setPeriodicReportsBySubTab({
          midterm: actionRes.periodicReportsBySubTab?.midterm || [],
          quarterly: actionRes.periodicReportsBySubTab?.quarterly || [],
        });
        setMainTextbooks(actionRes.mainTextbooks || []);
        setSchoolExams(actionRes.schoolExams || []);
        return;
      }

      const { data } = await authSupabase
        .from("student_school_exam")
        .select("*")
        .eq("student_id", student.student_id)
        .order("year", { ascending: false })
        .order("semester", { ascending: false })
        .order("exam_type", { ascending: true });
      setSchoolExams(data || []);
    } catch (err) {
      console.error("시험 번들 로드 실패:", err);
    }
  };

  const year = currentMonth.getFullYear();
  const month = currentMonth.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  const firstDayOfMonth = new Date(year, month, 1).getDay();

  const handlePrevMonth = () => setCurrentMonth(new Date(year, month - 1, 1));
  const handleNextMonth = () => setCurrentMonth(new Date(year, month + 1, 1));

  // 출결 데이터 매핑
  const attendanceMap = new Map();
  if (student.attendance) {
    student.attendance.forEach((record: any) => {
      if (record.attendance_date) {
        let st = record.status;
        if (
          !["조퇴", "결석", "지각"].includes(st) &&
          (st === "등원" || record.check_in_time)
        ) {
          st = "출석";
        }
        attendanceMap.set(record.attendance_date, { ...record, status: st });
      }
    });
  }

  const selectedDateStr = `${selectedDate.getFullYear()}-${String(
    selectedDate.getMonth() + 1
  ).padStart(2, "0")}-${String(selectedDate.getDate()).padStart(2, "0")}`;
  const selectedAtt = attendanceMap.get(selectedDateStr);

  const formatTime = (isoString: string) => {
    if (!isoString) return "";
    const date = new Date(isoString);
    return date.toLocaleTimeString("ko-KR", {
      hour12: false,
      hour: "2-digit",
      minute: "2-digit",
    });
  };

  // 🌟 최근 2주의 기준 날짜 계산 (필터링 용도)
  const twoWeeksAgoMs =
    new Date(getKSTDateStr()).getTime() - 14 * 24 * 3600000;

  // ==========================================================
  // 🎨 화면 (신뢰감 있는 브랜드 네이비/블루 + 따뜻한 파스텔 톤 조화)
  // ==========================================================

  const todayStatus = useMemo(() => {
    const todayStr = getKSTDateStr();
    const todayAtt = attendanceMap.get(todayStr);
    if (!todayAtt) return { text: "아직 등원 전이에요", tone: "idle" };
    const inTime = formatTime(todayAtt.check_in_time);
    const outTime = formatTime(todayAtt.check_out_time);
    if (todayAtt.status === "결석")
      return { text: "오늘은 결석으로 처리되었어요", tone: "danger" };
    if (todayAtt.status === "조퇴")
      return { text: `${outTime || ""} 조퇴했어요`.trim(), tone: "warn" };
    if (todayAtt.check_out_time || todayAtt.status === "하원")
      return {
        text: `${inTime ? inTime + " 등원, " : ""}${outTime} 하원했어요`,
        tone: "done",
      };
    if (todayAtt.status === "지각")
      return { text: `${inTime} 등원(지각), 학원에 있어요`, tone: "warn" };
    return { text: `${inTime} 등원, 학원에 있어요`, tone: "done" };
  }, [attendanceMap]);

  const TONE_DOT: Record<string, string> = {
    done: "bg-[#10B981]",
    warn: "bg-[#F59E0B]",
    danger: "bg-[#F43F5E]",
    idle: "bg-[#94A3B8]",
  };

  const TONE_BANNER: Record<string, string> = {
    done: "bg-[#F0FDF4]/80 border-[#BBF7D0]",
    warn: "bg-[#FFFBEB]/85 border-[#FDE68A]",
    danger: "bg-[#FFF1F2]/85 border-[#FECDD3]",
    idle: "bg-[#F8FAFC] border-[#E2E8F0]",
  };

  const todayLabel = (() => {
    const d = new Date(getKSTDateStr());
    return `오늘, ${d.getMonth() + 1}월 ${d.getDate()}일 ${
      WEEKDAYS[d.getDay()]
    }요일`;
  })();

  // 최근 4주 출결 요약
  const recentAttendance = useMemo(() => {
    const fromStr = getKSTDateStr(-27);
    let present = 0,
      late = 0,
      absent = 0,
      early = 0;
    attendanceMap.forEach((rec: any, date: string) => {
      if (date < fromStr) return;
      if (rec.status === "결석") absent++;
      else if (rec.status === "지각") late++;
      else if (rec.status === "조퇴") early++;
      else present++;
    });
    return {
      attended: present + late + early,
      total: present + late + early + absent,
      late,
      absent,
      early,
    };
  }, [attendanceMap]);

  // 이번에 보는 달의 출결 요약
  const monthAttendance = useMemo(() => {
    const prefix = `${year}-${String(month + 1).padStart(2, "0")}-`;
    let present = 0,
      late = 0,
      absent = 0,
      early = 0;
    attendanceMap.forEach((rec: any, date: string) => {
      if (!date.startsWith(prefix)) return;
      if (rec.status === "결석") absent++;
      else if (rec.status === "지각") late++;
      else if (rec.status === "조퇴") early++;
      else present++;
    });
    return { present, late, absent, early };
  }, [attendanceMap, year, month]);

  // 시간표 한 줄 요약: 시간이 모두 같으면 "화수금 17:00~19:00"
  const scheduleText = (() => {
    const list = currentClass?.class_schedule || [];
    if (list.length === 0) return "";
    const order = ["월", "화", "수", "목", "금", "토", "일"];
    const sorted = [...list].sort(
      (a: any, b: any) =>
        order.indexOf(String(a.day_of_week).charAt(0)) -
        order.indexOf(String(b.day_of_week).charAt(0))
    );
    const timeOf = (sc: any) => {
      const s = sc.start_time?.substring(0, 5) || "";
      const e = sc.end_time?.substring(0, 5) || "";
      return e ? `${s}~${e}` : s;
    };
    const times = Array.from(new Set(sorted.map(timeOf)));
    if (times.length === 1)
      return `${sorted
        .map((sc: any) => String(sc.day_of_week).charAt(0))
        .join("")} ${times[0]}`;
    return sorted
      .map((sc: any) => `${String(sc.day_of_week).charAt(0)} ${timeOf(sc)}`)
      .join(", ");
  })();

  const books: any[] = student.progressBooks || [];
  const mainBook =
    books.find((cb: any) => unwrap(cb.textbook)?.book_type === "주교재") ||
    books[0];
  const latestExam = examResultsBySubTab.weekly[0];

  const [selectedBookIdx, setSelectedBookIdx] = useState(0);
  const selectedBook =
    books[Math.min(selectedBookIdx, Math.max(0, books.length - 1))];

  // 한 줄 20쪽의 산뜻한 파스텔·에메랄드 진도 블록
  const renderPageBlocks = (
    bookPages: number[],
    pageStatuses: Record<number, "done" | "homework" | "none" | "excluded">,
    startPage?: number
  ) => {
    if (!bookPages || bookPages.length === 0) {
      return (
        <p className="text-[14px] text-[#64748B]">
          이 교재의 페이지 정보가 아직 없어요.
        </p>
      );
    }
    const PER_ROW = 20;
    const rows: number[][] = [];
    for (let i = 0; i < bookPages.length; i += PER_ROW)
      rows.push(bookPages.slice(i, i + PER_ROW));
    const look = (p: number) => {
      const st = pageStatuses[p] || "none";
      const before = startPage !== undefined && p < startPage;
      if (st === "done" && before)
        return {
          cls: "bg-[#A7F3D0] hover:bg-[#6EE7B7]",
          text: `${p}쪽: 합류 이전, 보강으로 완료`,
        };
      if (st === "done")
        return {
          cls: "bg-[#34D399] hover:bg-[#10B981]",
          text: `${p}쪽: 완료`,
        };
      if (st === "homework")
        return {
          cls: "bg-[#FBBF24] hover:bg-[#F59E0B]",
          text: `${p}쪽: 과제 진행 중`,
        };
      if (st === "excluded" || before)
        return {
          cls: "bg-[#F8FAFC] border border-[#E2E8F0]",
          text: `${p}쪽: 합류 이전 (진도율 계산 제외)`,
        };
      return {
        cls: "bg-[#EDF2F7] hover:bg-[#E2E8F0]",
        text: `${p}쪽: 아직 안 함`,
      };
    };
    return (
      <div
        className="flex flex-col gap-[3px]"
        aria-label="페이지별 진도, 한 줄에 20쪽"
      >
        {rows.map((row, ri) => (
          <div key={ri} className="flex items-center gap-1.5">
            <span className="w-8 shrink-0 text-right text-[12px] text-[#64748B] tabular-nums">
              {row[0]}
            </span>
            <div
              className="flex-1 grid gap-[2px]"
              style={{ gridTemplateColumns: `repeat(${PER_ROW}, minmax(0, 1fr))` }}
            >
              {row.map((p) => {
                const l = look(p);
                return (
                  <button
                    key={p}
                    type="button"
                    aria-label={l.text}
                    onClick={() => showToast(l.text)}
                    className={`h-[14px] rounded-[3px] transition-colors ${l.cls}`}
                  />
                );
              })}
            </div>
          </div>
        ))}
      </div>
    );
  };

  const renderGrowthChart = (
    results: any[],
    mode: "weekly" | "weekly_incorrect"
  ) => {
    const isIncorrect = mode === "weekly_incorrect";
    if (!results || results.length === 0) {
      return (
        <EmptyBox
          text={
            isIncorrect
              ? "아직 주차별 오답 기록이 없어요."
              : "아직 주간테스트 기록이 없어요."
          }
        />
      );
    }

    const chartData = [...results.slice(0, 14)].reverse();
    const height = 248;
    const paddingX = 38;
    const paddingTop = 44;
    const paddingBottom = 34;
    const maxScore = 100;
    const xStep = 82;
    const dynamicWidth = Math.max(
      300,
      paddingX * 2 + (chartData.length - 1) * xStep + 40
    );
    const plotHeight = height - paddingTop - paddingBottom;
    const getY = (score: number) =>
      height -
      paddingBottom -
      (Math.max(0, Math.min(100, Number(score) || 0)) / maxScore) * plotHeight;

    // 이전 주차 이후 1주차로 돌아올 때 새 과정 시작 구분선 위치 판별
    const isNewCourseStartAt = (idx: number): boolean => {
      if (idx <= 0) return false;
      const prev = chartData[idx - 1];
      const curr = chartData[idx];
      if (!prev || !curr) return false;
      if (curr.week_num === 1) {
        if (prev.week_num !== 1) return true;
        if (
          prev.exam_id !== curr.exam_id &&
          prev.major_grade &&
          curr.major_grade &&
          prev.major_grade !== curr.major_grade
        ) {
          return true;
        }
      }
      return false;
    };

    const dividerIndices = new Set<number>();
    chartData.forEach((_, i) => {
      if (isNewCourseStartAt(i)) dividerIndices.add(i);
    });

    const sortedDividers = Array.from(dividerIndices).sort((a, b) => a - b);
    const maxDividerIdx =
      sortedDividers.length > 0 ? sortedDividers[sortedDividers.length - 1] : -1;
    const usedBookKeys = new Set<string>();
    const dividerLabelMap = new Map<
      number,
      { fullLabel: string; shortLabel: string }
    >();
    const DAY_MS = 24 * 60 * 60 * 1000;

    sortedDividers.forEach((idx) => {
      const curr = chartData[idx];
      const prev = chartData[idx - 1];
      const currMs = new Date(
        curr?.effective_date || curr?.created_at || 0
      ).getTime();
      const prevMs = prev
        ? new Date(prev?.effective_date || prev?.created_at || 0).getTime()
        : 0;
      const examToken = extractGradeSemesterToken(
        `${curr?.major_grade || ""} ${curr?.sub_title || ""} ${curr?.title || ""}`
      );

      let bestTb: any = null;
      let bestScore = -Infinity;

      (mainTextbooks || []).forEach((tb) => {
        const key = String(
          tb.class_textbook_id || `${tb.class_id}_${tb.book_id}`
        );
        const rawDate = tb.start_date || tb.created_at;
        const tbStartMs = rawDate ? new Date(rawDate).getTime() : NaN;
        const tbToken = extractGradeSemesterToken(tb.title);

        let score = 0;
        if (!usedBookKeys.has(key)) score += 18;
        if (curr?.class_id && String(tb.class_id) === String(curr.class_id))
          score += 24;

        if (examToken && tbToken) {
          if (examToken === tbToken) score += 38;
          else score -= 45;
        }

        if (!isNaN(tbStartMs) && !isNaN(currMs) && currMs > 0) {
          const expectedStartMs = currMs - 7 * DAY_MS;
          const distDays = Math.abs(tbStartMs - expectedStartMs) / DAY_MS;
          score += Math.max(-45, 36 - distDays * 0.85);
          if (
            prevMs > 0 &&
            tbStartMs >= prevMs - 21 * DAY_MS &&
            tbStartMs <= currMs + 21 * DAY_MS
          ) {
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
          String(
            bestTb.class_textbook_id || `${bestTb.class_id}_${bestTb.book_id}`
          )
        );
      } else if (idx === maxDividerIdx) {
        const activeMain =
          (mainTextbooks || []).find(
            (tb) =>
              tb.status === "진행중" &&
              !usedBookKeys.has(
                String(
                  tb.class_textbook_id || `${tb.class_id}_${tb.book_id}`
                )
              )
          ) || unwrap(mainBook?.textbook);
        if (activeMain?.title) {
          chosenTitle = activeMain.title;
        }
      }

      const fallbackTitle =
        curr?.major_grade || curr?.sub_title || "새 과정 시작";
      const fullLabel = (chosenTitle || fallbackTitle).trim();
      const shortLabel =
        fullLabel.length > 14
          ? `${fullLabel.substring(0, 14)}…`
          : fullLabel;
      dividerLabelMap.set(idx, { fullLabel, shortLabel });
    });

    // 새 과정 경계를 넘어 반 평균 점선이 이어지지 않도록 과정 구간별로 분리
    const segments: { start: number; items: any[] }[] = [];
    let currentSeg: { start: number; items: any[] } = { start: 0, items: [] };
    chartData.forEach((item, idx) => {
      if (dividerIndices.has(idx) && currentSeg.items.length > 0) {
        segments.push(currentSeg);
        currentSeg = { start: idx, items: [item] };
      } else {
        currentSeg.items.push(item);
      }
    });
    if (currentSeg.items.length > 0) segments.push(currentSeg);

    const formatShortBarLabel = (r: any) => {
      if (r.week_num != null) {
        return isIncorrect ? `${r.week_num}주차 오답` : `${r.week_num}주차 평가`;
      }
      const t = String(r.title || "시험").trim();
      return t.length > 8 ? `${t.substring(0, 8)}..` : t;
    };

    return (
      <section className="bg-white p-4 rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] flex flex-col gap-2.5">
        <div>
          <h3 className="text-[16.5px] font-bold text-[#1E293B]">
            {isIncorrect ? "주차별 오답 점수 변화" : "주간테스트 점수 변화"}
          </h3>
          <p className="text-[12.5px] text-[#64748B] mt-0.5 leading-relaxed">
            {isIncorrect
              ? "주차별 오답 테스트의 처음 점수와 고친 뒤 점수, 반 평균 추이예요."
              : "처음 푼 점수와 오답을 고친 뒤의 점수, 같은 시험의 반 평균이에요."}
          </p>
        </div>
        <ul className="grid grid-cols-2 gap-1.5 text-[12px] text-[#475569]">
          <li className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-[#2563EB]"></span>처음 점수
          </li>
          <li className="flex items-center gap-1.5">
            <span className="w-2.5 h-2.5 rounded-sm bg-[#93C5FD]"></span>고친 뒤 점수
          </li>
          <li className="flex items-center gap-1.5">
            <svg width="18" height="10" aria-hidden="true">
              <line
                x1="0"
                y1="5"
                x2="18"
                y2="5"
                stroke="#94A3B8"
                strokeWidth="2"
                strokeDasharray="3 3"
              />
            </svg>
            반 평균 (처음)
          </li>
          <li className="flex items-center gap-1.5">
            <svg width="18" height="10" aria-hidden="true">
              <line
                x1="0"
                y1="5"
                x2="18"
                y2="5"
                stroke="#10B981"
                strokeWidth="2"
                strokeDasharray="3 3"
              />
            </svg>
            반 평균 (고친 뒤)
          </li>
          {dividerIndices.size > 0 && (
            <li className="col-span-2 flex items-center gap-1.5 text-[#EA580C] font-semibold">
              <svg width="18" height="10" aria-hidden="true">
                <line
                  x1="0"
                  y1="5"
                  x2="18"
                  y2="5"
                  stroke="#F97316"
                  strokeWidth="2"
                  strokeDasharray="3 2"
                />
              </svg>
              새 주교재(과정) 시작 구분선
            </li>
          )}
        </ul>

        <div
          ref={growthScrollRef}
          className="w-full overflow-x-auto overflow-y-hidden pb-1"
        >
          <svg
            viewBox={`0 0 ${dynamicWidth} ${height}`}
            className="w-full"
            style={{ minWidth: dynamicWidth, height }}
            role="img"
            aria-label={
              isIncorrect
                ? "주차별 오답 점수 막대 그래프"
                : "주간테스트 점수 막대 그래프"
            }
          >
            {[0, 25, 50, 75, 100].map((score) => (
              <g key={score}>
                <line
                  x1={paddingX - 8}
                  y1={getY(score)}
                  x2={dynamicWidth - 10}
                  y2={getY(score)}
                  stroke="#F1F5F9"
                  strokeWidth="1.5"
                />
                <text
                  x={paddingX - 13}
                  y={getY(score) + 4}
                  fontSize="10.5"
                  fill="#64748B"
                  textAnchor="end"
                >
                  {score}
                </text>
              </g>
            ))}

            {/* 새 과정(주교재) 시작 구분선 */}
            {Array.from(dividerIndices).map((idx) => {
              const prevCx = paddingX + (idx - 1) * xStep + 20;
              const currCx = paddingX + idx * xStep + 20;
              const lineX = (prevCx + currCx) / 2;
              const labelMeta = dividerLabelMap.get(idx) || {
                fullLabel: "새 과정 시작",
                shortLabel: "새 과정 시작",
              };
              const rawPillW = estimateSvgPillWidth(labelMeta.shortLabel);
              const pillX = Math.max(
                4,
                Math.min(dynamicWidth - rawPillW - 4, lineX - rawPillW / 2)
              );
              const pillCenterX = pillX + rawPillW / 2;
              return (
                <g key={`course-div-${idx}`}>
                  <title>{labelMeta.fullLabel}</title>
                  <line
                    x1={lineX}
                    y1={paddingTop - 22}
                    x2={lineX}
                    y2={height - paddingBottom + 6}
                    stroke="#F97316"
                    strokeWidth="1.8"
                    strokeDasharray="4 3"
                  />
                  <rect
                    x={pillX}
                    y={5}
                    width={rawPillW}
                    height={19}
                    rx={9.5}
                    fill="#FFF7ED"
                    stroke="#FDBA74"
                    strokeWidth="1"
                  />
                  <text
                    x={pillCenterX}
                    y={17.5}
                    fontSize="9.5"
                    fill="#EA580C"
                    textAnchor="middle"
                    fontWeight="800"
                  >
                    {labelMeta.shortLabel}
                  </text>
                </g>
              );
            })}

            {chartData.map((r: any, i: number) => {
              const cx = paddingX + i * xStep + 20;
              const initialScore = r.original_score || 0;
              const finalScore = r.final_score || initialScore;
              const barWidth = 30;
              const shortTitle = formatShortBarLabel(r);
              return (
                <g key={`bar-${i}`}>
                  {finalScore > 0 && (
                    <rect
                      x={cx - barWidth / 2}
                      y={getY(finalScore)}
                      width={barWidth}
                      height={height - paddingBottom - getY(finalScore)}
                      fill="#93C5FD"
                      rx="5"
                    />
                  )}
                  {initialScore > 0 && (
                    <rect
                      x={cx - barWidth / 2}
                      y={getY(initialScore)}
                      width={barWidth}
                      height={height - paddingBottom - getY(initialScore)}
                      fill="#2563EB"
                      rx="5"
                    />
                  )}
                  <text
                    x={cx}
                    y={height - 11}
                    fontSize="10.5"
                    fill="#475569"
                    textAnchor="middle"
                    fontWeight="600"
                  >
                    {shortTitle}
                  </text>
                  {finalScore > 0 && (
                    <text
                      x={cx}
                      y={Math.max(26, getY(finalScore) - 6)}
                      fontSize="12"
                      fill="#1E293B"
                      textAnchor="middle"
                      fontWeight="700"
                    >
                      {finalScore}
                    </text>
                  )}
                </g>
              );
            })}

            {segments.map((seg, sIdx) => {
              if (seg.items.length < 2) return null;
              const ptsInit = seg.items
                .map(
                  (r: any, j: number) =>
                    `${paddingX + (seg.start + j) * xStep + 20},${getY(
                      r.class_init_avg
                    )}`
                )
                .join(" ");
              const ptsFin = seg.items
                .map(
                  (r: any, j: number) =>
                    `${paddingX + (seg.start + j) * xStep + 20},${getY(
                      r.class_fin_avg
                    )}`
                )
                .join(" ");
              return (
                <g key={`seg-avg-${sIdx}`}>
                  <polyline
                    points={ptsInit}
                    fill="none"
                    stroke="#94A3B8"
                    strokeWidth="2"
                    strokeDasharray="4 4"
                  />
                  <polyline
                    points={ptsFin}
                    fill="none"
                    stroke="#10B981"
                    strokeWidth="2"
                    strokeDasharray="4 4"
                  />
                </g>
              );
            })}

            {chartData.map((r: any, i: number) => {
              const cx = paddingX + i * xStep + 20;
              return (
                <g key={`avg-${i}`}>
                  <circle
                    cx={cx}
                    cy={getY(r.class_init_avg)}
                    r="3.8"
                    fill="#FFFFFF"
                    stroke="#94A3B8"
                    strokeWidth="2"
                  />
                  <circle
                    cx={cx}
                    cy={getY(r.class_fin_avg)}
                    r="3.8"
                    fill="#FFFFFF"
                    stroke="#10B981"
                    strokeWidth="2"
                  />
                </g>
              );
            })}
          </svg>
        </div>
      </section>
    );
  };

  const TABS: { id: typeof activeTab; label: string }[] = [
    { id: "attendance", label: "출결" },
    { id: "progress", label: "진도" },
    { id: "homework", label: "수업일지" },
    { id: "makeup", label: "보강" },
    { id: "exam", label: "성적" },
    { id: "consultation", label: "상담" },
  ];

  const ATT_DOT: Record<string, string> = {
    출석: "bg-[#10B981]",
    지각: "bg-[#F59E0B]",
    조퇴: "bg-[#F59E0B]",
    결석: "bg-[#F43F5E]",
  };
  const ATT_BG_SOFT: Record<string, string> = {
    출석: "bg-[#ECFDF5] text-[#065F46] font-semibold",
    지각: "bg-[#FFFBEB] text-[#92400E] font-semibold",
    조퇴: "bg-[#FFFBEB] text-[#92400E] font-semibold",
    결석: "bg-[#FFF1F2] text-[#9F1239] font-semibold",
  };
  const ATT_TEXT: Record<string, string> = {
    출석: "text-[#059669]",
    지각: "text-[#D97706]",
    조퇴: "text-[#D97706]",
    결석: "text-[#E11D48]",
  };

  const MAKEUP_CHIP: Record<string, string> = {
    예정: "bg-[#DBEAFE] text-[#1D4ED8]",
    진행중: "bg-[#FEF3C7] text-[#B45309]",
    완료: "bg-[#DCFCE7] text-[#15803D]",
    취소: "bg-[#F1F5F9] text-[#64748B]",
  };

  const visibleLessonLogs = showAllLogs
    ? lessonLogs
    : lessonLogs.slice(0, 15);
  const hiddenOlderLogsCount = Math.max(
    0,
    lessonLogs.length - visibleLessonLogs.length
  );

  return (
    <div className="bg-[#F8FAFC] rounded-2xl border border-[#E2E8F0] shadow-[0_2px_12px_rgba(15,23,42,0.04)] overflow-hidden font-pretendard relative max-w-full text-[#1E293B]">
      {/* 학생 요약 */}
      <div className="bg-white px-5 pt-5 pb-4 flex flex-col gap-4">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2 flex-wrap">
            <h2 className="text-[22px] font-bold leading-tight text-[#0F172A]">
              {student.name}
            </h2>
            {className && (
              <span className="text-[12px] font-semibold px-2.5 py-0.5 rounded-full bg-[#EFF6FF] text-[#1D4ED8]">
                {className}
              </span>
            )}
          </div>
          <p className="text-[14px] text-[#64748B]">
            {[student.grade || "학년 정보 없음", scheduleText]
              .filter(Boolean)
              .join(" · ")}
          </p>
        </div>

        {/* 오늘 상태 배너 (파스텔 배경 적용) */}
        <section
          aria-label="오늘"
          className={`rounded-xl border p-4 flex flex-col gap-2.5 transition-colors ${
            TONE_BANNER[todayStatus.tone] || TONE_BANNER.idle
          }`}
        >
          <div className="text-[13px] font-semibold text-[#64748B]">
            {todayLabel}
          </div>
          <div className="flex items-center gap-2.5">
            <span
              className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                TONE_DOT[todayStatus.tone]
              }`}
            ></span>
            <span className="text-[16px] font-bold text-[#1E293B]">
              {todayStatus.text}
            </span>
          </div>
          {pendingHw && (
            <div className="flex items-center gap-2.5 pt-0.5">
              <span
                className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                  pendingHw.count > 0 ? "bg-[#F59E0B]" : "bg-[#10B981]"
                }`}
              ></span>
              <span className="text-[14.5px] text-[#334155]">
                {pendingHw.count > 0
                  ? `남은 과제 ${pendingHw.count}개${
                      pendingHw.nextDue
                        ? `, 가장 빠른 마감 ${formatDueLabel(pendingHw.nextDue)}`
                        : ""
                    }`
                  : "마감 전 남은 과제가 없어요"}
              </span>
            </div>
          )}
        </section>

        {/* 핵심 지표 3종 파스텔 틴트 카드 */}
        <section aria-label="요약" className="grid grid-cols-3 gap-2.5">
          <div className="rounded-xl border border-[#DCFCE7] bg-[#F0FDF4]/75 px-3 py-3 flex flex-col gap-1">
            <span className="text-[12.5px] font-semibold text-[#15803D]">
              최근 4주 출석
            </span>
            <span className="text-[25px] font-bold text-[#14532D] tabular-nums leading-tight">
              {recentAttendance.attended}
              <span className="text-[14px] font-medium text-[#15803D]/80">
                /{recentAttendance.total}회
              </span>
            </span>
            {(recentAttendance.late > 0 || recentAttendance.absent > 0) && (
              <span className="text-[11.5px] text-[#475569]">
                {[
                  recentAttendance.late > 0
                    ? `지각 ${recentAttendance.late}회`
                    : "",
                  recentAttendance.absent > 0
                    ? `결석 ${recentAttendance.absent}회`
                    : "",
                ]
                  .filter(Boolean)
                  .join(", ")}
              </span>
            )}
          </div>

          <div className="rounded-xl border border-[#DBEAFE] bg-[#EFF6FF]/80 px-3 py-3 flex flex-col gap-1">
            <span className="text-[12.5px] font-semibold text-[#1D4ED8]">
              주교재 진도
            </span>
            <span className="text-[25px] font-bold text-[#1E3A8A] tabular-nums leading-tight">
              {mainBook ? mainBook.stats?.percent ?? 0 : "-"}
              <span className="text-[14px] font-medium text-[#1D4ED8]/80">
                {mainBook ? "%" : ""}
              </span>
            </span>
            {mainBook && (
              <span className="text-[11.5px] text-[#475569] truncate">
                {mainBook.stats?.donePagesCount ?? 0}/
                {mainBook.stats?.maxPageCount ?? 0}쪽 완료
              </span>
            )}
          </div>

          <div className="rounded-xl border border-[#E0E7FF] bg-[#EEF2FF]/80 px-3 py-3 flex flex-col gap-1">
            <span className="text-[12.5px] font-semibold text-[#4338CA]">
              주간테스트
            </span>
            <span className="text-[25px] font-bold text-[#312E81] tabular-nums leading-tight">
              {latestExam ? latestExam.original_score ?? 0 : "-"}
              <span className="text-[14px] font-medium text-[#4338CA]/80">
                {latestExam ? "점" : ""}
              </span>
            </span>
            {latestExam && (
              <span className="text-[11.5px] text-[#475569]">
                반 평균 {latestExam.class_init_avg}점
              </span>
            )}
          </div>
        </section>
      </div>

      {/* 탭 */}
      <nav
        aria-label="자세히 보기"
        className="bg-white border-y border-[#E2E8F0] px-3 flex gap-1 overflow-x-auto"
      >
        {TABS.map((tab) => {
          const active = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              aria-current={active ? "page" : undefined}
              onClick={() => setActiveTab(tab.id)}
              className={`shrink-0 min-h-[48px] px-3.5 text-[15px] border-b-[3px] transition-colors ${
                active
                  ? "border-[#2563EB] text-[#1D4ED8] font-bold"
                  : "border-transparent text-[#64748B] hover:text-[#334155] font-medium"
              }`}
            >
              {tab.label}
            </button>
          );
        })}
      </nav>

      <div className="p-4 sm:p-5 min-h-[400px] flex flex-col gap-4">
        {/* 출결 */}
        {activeTab === "attendance" && (
          <>
            <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-4 flex flex-col gap-3">
              <div className="flex justify-between items-center">
                <button
                  type="button"
                  onClick={handlePrevMonth}
                  aria-label="이전 달"
                  className="w-10 h-10 rounded-full flex items-center justify-center text-[#475569] hover:bg-[#F1F5F9]"
                >
                  <svg
                    className="w-5 h-5"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="2"
                      d="M15 19l-7-7 7-7"
                    ></path>
                  </svg>
                </button>
                <span className="text-[17px] font-bold text-[#1E293B]">
                  {year}년 {month + 1}월
                </span>
                <button
                  type="button"
                  onClick={handleNextMonth}
                  aria-label="다음 달"
                  className="w-10 h-10 rounded-full flex items-center justify-center text-[#475569] hover:bg-[#F1F5F9]"
                >
                  <svg
                    className="w-5 h-5"
                    fill="none"
                    stroke="currentColor"
                    viewBox="0 0 24 24"
                    aria-hidden="true"
                  >
                    <path
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeWidth="2"
                      d="M9 5l7 7-7 7"
                    ></path>
                  </svg>
                </button>
              </div>

              <div className="grid grid-cols-7 text-center text-[12px] font-medium text-[#64748B]">
                {WEEKDAYS.map((w, i) => (
                  <span
                    key={w}
                    className={
                      i === 0
                        ? "text-[#F43F5E]"
                        : i === 6
                        ? "text-[#3B82F6]"
                        : ""
                    }
                  >
                    {w}
                  </span>
                ))}
              </div>

              <div className="grid grid-cols-7 gap-y-1 text-center">
                {Array.from({ length: firstDayOfMonth }).map((_, i) => (
                  <div key={`empty-${i}`} />
                ))}
                {Array.from({ length: daysInMonth }).map((_, i) => {
                  const d = i + 1;
                  const dateStr = `${year}-${String(month + 1).padStart(
                    2,
                    "0"
                  )}-${String(d).padStart(2, "0")}`;
                  const isSelected = selectedDateStr === dateStr;
                  const att = attendanceMap.get(dateStr);
                  const dot = att
                    ? ATT_DOT[att.status] || "bg-[#94A3B8]"
                    : "";
                  const softCircle =
                    !isSelected && att
                      ? ATT_BG_SOFT[att.status] || "text-[#334155]"
                      : "text-[#334155]";
                  return (
                    <button
                      key={d}
                      type="button"
                      onClick={() => setSelectedDate(new Date(year, month, d))}
                      aria-label={`${month + 1}월 ${d}일${
                        att ? `, ${att.status}` : ""
                      }`}
                      aria-pressed={isSelected}
                      className="h-11 flex flex-col items-center justify-center gap-[3px]"
                    >
                      <span
                        className={`w-8 h-8 flex items-center justify-center rounded-full text-[14px] tabular-nums transition-colors ${
                          isSelected
                            ? "bg-[#2563EB] text-white font-bold shadow-xs"
                            : softCircle
                        }`}
                      >
                        {d}
                      </span>
                      <span className={`w-1.5 h-1.5 rounded-full ${dot}`}></span>
                    </button>
                  );
                })}
              </div>

              <ul
                aria-label="달력 안내"
                className="flex flex-wrap gap-x-4 gap-y-2 pt-1 border-t border-[#F1F5F9] text-[13px] text-[#475569]"
              >
                <li className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#10B981]"></span>
                  출석
                </li>
                <li className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#F59E0B]"></span>
                  지각·조퇴
                </li>
                <li className="flex items-center gap-1.5">
                  <span className="w-2.5 h-2.5 rounded-full bg-[#F43F5E]"></span>
                  결석
                </li>
              </ul>
            </section>

            <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-4 flex flex-col gap-3">
              <h3 className="text-[15px] font-bold text-[#1E293B]">
                {selectedDate.getMonth() + 1}월 {selectedDate.getDate()}일{" "}
                {WEEKDAYS[selectedDate.getDay()]}요일
              </h3>
              {selectedAtt ? (
                <div className="grid grid-cols-[64px_1fr] gap-y-2 text-[15px]">
                  <span className="text-[#64748B]">상태</span>
                  <span
                    className={`font-bold ${
                      ATT_TEXT[selectedAtt.status] || "text-[#334155]"
                    }`}
                  >
                    {selectedAtt.status}
                  </span>
                  {selectedAtt.status !== "결석" && (
                    <>
                      <span className="text-[#64748B]">등원</span>
                      <span className="tabular-nums font-medium">
                        {formatTime(selectedAtt.check_in_time) || "-"}
                      </span>
                      <span className="text-[#64748B]">하원</span>
                      <span className="tabular-nums font-medium">
                        {formatTime(selectedAtt.check_out_time) ||
                          "아직 학원에 있어요"}
                      </span>
                    </>
                  )}
                </div>
              ) : (
                <p className="text-[14px] text-[#64748B]">
                  이 날의 출결 기록이 없어요.
                </p>
              )}
            </section>

            <section
              aria-label={`${month + 1}월 출결 요약`}
              className="grid grid-cols-3 gap-2.5"
            >
              <div className="bg-[#F0FDF4]/80 rounded-xl border border-[#DCFCE7] px-3 py-3 flex flex-col gap-1">
                <span className="text-[12.5px] font-semibold text-[#15803D]">
                  {month + 1}월 출석
                </span>
                <span className="text-[25px] font-bold text-[#059669] tabular-nums leading-tight">
                  {monthAttendance.present}
                  <span className="text-[14px] font-medium text-[#15803D]/80">
                    회
                  </span>
                </span>
              </div>
              <div className="bg-[#FFFBEB]/85 rounded-xl border border-[#FEF3C7] px-3 py-3 flex flex-col gap-1">
                <span className="text-[12.5px] font-semibold text-[#B45309]">
                  지각·조퇴
                </span>
                <span className="text-[25px] font-bold text-[#D97706] tabular-nums leading-tight">
                  {monthAttendance.late + monthAttendance.early}
                  <span className="text-[14px] font-medium text-[#B45309]/80">
                    회
                  </span>
                </span>
              </div>
              <div className="bg-[#FFF1F2]/80 rounded-xl border border-[#FFE4E6] px-3 py-3 flex flex-col gap-1">
                <span className="text-[12.5px] font-semibold text-[#BE123C]">
                  결석
                </span>
                <span
                  className={`text-[25px] font-bold tabular-nums leading-tight ${
                    monthAttendance.absent > 0
                      ? "text-[#E11D48]"
                      : "text-[#334155]"
                  }`}
                >
                  {monthAttendance.absent}
                  <span className="text-[14px] font-medium text-[#BE123C]/80">
                    회
                  </span>
                </span>
              </div>
            </section>
          </>
        )}

        {/* 진도 */}
        {activeTab === "progress" && (
          <>
            {books.length === 0 ? (
              <EmptyBox text="지금 반에 배정된 교재가 없어요." />
            ) : (
              <>
                {books.length > 1 && (
                  <div
                    role="group"
                    aria-label="교재 선택"
                    className="grid grid-cols-1 sm:grid-cols-2 gap-2"
                  >
                    {books.map((cb: any, idx: number) => {
                      const tb = unwrap(cb.textbook);
                      const active = selectedBook === cb;
                      const pct = cb.stats?.percent ?? 0;
                      const isBookDone = pct >= 100;
                      const bType = tb?.book_type || "교재";
                      const bTitle = tb?.title || "교재명 없음";
                      return (
                        <button
                          key={cb.class_textbook_id || cb.book_id || idx}
                          type="button"
                          aria-pressed={active}
                          onClick={() => setSelectedBookIdx(idx)}
                          className={`flex flex-col gap-1 text-left px-3.5 py-2.5 rounded-xl border transition-all ${
                            active
                              ? "bg-[#EFF6FF] text-[#1E3A8A] border-[#3B82F6] ring-1 ring-[#3B82F6]/30 shadow-xs"
                              : "bg-white text-[#334155] border-[#E2E8F0] hover:bg-[#F8FAFC]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2 w-full">
                            <span
                              className={`text-[11px] font-semibold px-2 py-0.5 rounded-full ${
                                active
                                  ? "bg-[#DBEAFE] text-[#1D4ED8]"
                                  : bType === "주교재"
                                  ? "bg-[#EFF6FF] text-[#2563EB]"
                                  : "bg-[#F1F5F9] text-[#475569]"
                              }`}
                            >
                              {bType}
                            </span>
                            <span
                              className={`text-[13px] font-bold tabular-nums ${
                                isBookDone
                                  ? "text-[#059669]"
                                  : active
                                  ? "text-[#1D4ED8]"
                                  : "text-[#475569]"
                              }`}
                            >
                              {isBookDone ? "✓ 100% 완료" : `${pct}%`}
                            </span>
                          </div>
                          <span
                            className={`text-[14px] font-bold truncate w-full ${
                              active ? "text-[#1E3A8A]" : "text-[#1E293B]"
                            }`}
                          >
                            {bTitle}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}

                {selectedBook &&
                  (() => {
                    const tb = unwrap(selectedBook.textbook);
                    const stats = selectedBook.stats || {
                      percent: 0,
                      donePagesCount: 0,
                      maxPageCount: 0,
                      pageStatuses: {},
                      bookPages: [],
                    };
                    const hasStart = stats.startPage !== undefined;

                    // 목표 일정 & 실제 진행 일정 계산
                    const targetStart = formatShortDate(selectedBook.start_date);
                    const targetEnd = formatShortDate(selectedBook.end_date);
                    const hasTargetSchedule = !!(targetStart || targetEnd);

                    const actualStart = formatShortDate(stats.actualStartDate);
                    const actualEnd = formatShortDate(stats.actualEndDate);
                    const isBookCompleted = (stats.percent ?? 0) >= 100;

                    // 최근 완료 페이지 및 현재 과제 진행 중 페이지 계산
                    const allPages: number[] = stats.bookPages || [];
                    const donePages = allPages.filter(
                      (p) => stats.pageStatuses?.[p] === "done"
                    );
                    const hwPages = allPages.filter(
                      (p) => stats.pageStatuses?.[p] === "homework"
                    );

                    const recentDoneText =
                      stats.recentDonePageRange ||
                      (donePages.length > 0
                        ? formatPageRanges(donePages.slice(-8), 2)
                        : "");
                    const lastDonePage =
                      donePages.length > 0
                        ? donePages[donePages.length - 1]
                        : null;
                    const currentHwText =
                      hwPages.length > 0 ? formatPageRanges(hwPages, 3) : "";

                    return (
                      <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-4 flex flex-col gap-4">
                        <div className="flex flex-col gap-1.5">
                          <div className="flex items-center gap-2 flex-wrap">
                            <span className="text-[12px] font-semibold px-2.5 py-0.5 rounded-full bg-[#DBEAFE] text-[#1D4ED8]">
                              {tb?.book_type || "교재"}
                            </span>
                            <span className="text-[15px] font-bold text-[#0F172A]">
                              {tb?.title || "교재명 없음"}
                            </span>
                          </div>
                          <div className="flex items-baseline gap-2 flex-wrap mt-1">
                            <span
                              className={`text-[40px] font-bold tabular-nums leading-none ${
                                isBookCompleted
                                  ? "text-[#059669]"
                                  : "text-[#1D4ED8]"
                              }`}
                            >
                              {stats.percent}%
                            </span>
                            <span className="text-[15px] text-[#475569]">
                              전체 {stats.maxPageCount}쪽 중{" "}
                              <strong className="font-bold text-[#1E293B]">
                                {stats.donePagesCount}쪽
                              </strong>{" "}
                              완료
                            </span>
                          </div>
                          {/* 전체 진도율 프로그레스 바 (파스텔 트랙 + 산뜻한 컬러 바) */}
                          <div className="w-full h-2.5 bg-[#EFF6FF] rounded-full overflow-hidden mt-1">
                            <div
                              className={`h-full rounded-full transition-all ${
                                isBookCompleted ? "bg-[#10B981]" : "bg-[#3B82F6]"
                              }`}
                              style={{
                                width: `${Math.min(100, stats.percent || 0)}%`,
                              }}
                            />
                          </div>
                        </div>

                        {/* 교재 일정 및 최근 진행 페이지 요약 박스 (부드러운 파스텔 스카이 톤) */}
                        <div className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] p-3.5 flex flex-col gap-2 text-[13.5px]">
                          {hasTargetSchedule && (
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[#64748B] font-medium shrink-0">
                                목표 일정
                              </span>
                              <span className="text-[#1E293B] font-semibold tabular-nums text-right">
                                {targetStart || "미정"} ~ {targetEnd || "미정"}
                              </span>
                            </div>
                          )}
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[#64748B] font-medium shrink-0">
                              실제 진행 기간
                            </span>
                            <span className="text-[#1E293B] font-semibold tabular-nums text-right">
                              {actualStart ? (
                                <>
                                  {actualStart} ~{" "}
                                  {actualEnd || formatShortDate(getKSTDateStr())}{" "}
                                  <span
                                    className={`inline-block ml-1 px-2 py-0.5 rounded-full text-[11px] font-bold ${
                                      isBookCompleted
                                        ? "bg-[#DCFCE7] text-[#15803D]"
                                        : "bg-[#DBEAFE] text-[#1D4ED8]"
                                    }`}
                                  >
                                    {isBookCompleted ? "완료" : "진행중"}
                                  </span>
                                </>
                              ) : (
                                <span className="text-[#64748B] font-normal">
                                  첫 진도 체크 전이에요
                                </span>
                              )}
                            </span>
                          </div>

                          <div className="border-t border-[#E2E8F0] pt-2 mt-0.5 flex flex-col gap-1.5">
                            <div className="flex items-center justify-between gap-2">
                              <span className="text-[#64748B] font-medium shrink-0">
                                최근 완료 위치
                              </span>
                              <span className="text-[#059669] font-semibold text-right">
                                {lastDonePage
                                  ? `마지막 완료 ${lastDonePage}쪽 (${recentDoneText})`
                                  : "아직 완료된 페이지가 없어요"}
                              </span>
                            </div>
                            {currentHwText && (
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-[#64748B] font-medium shrink-0">
                                  과제 진행 페이지
                                </span>
                                <span className="text-[#D97706] font-semibold text-right">
                                  {currentHwText} ({hwPages.length}쪽 진행 중)
                                </span>
                              </div>
                            )}
                          </div>
                        </div>

                        {hasStart && (
                          <p className="text-[13.5px] leading-relaxed text-[#1E3A8A] bg-[#EFF6FF] border border-[#BFDBFE] rounded-lg px-3 py-2">
                            💡 {stats.startPage}쪽부터 반에 합류하여, 그 이전 페이지는 진도율 계산에서 제외했어요.
                          </p>
                        )}

                        <ul
                          aria-label="색 안내"
                          className="grid grid-cols-2 gap-x-3 gap-y-2 text-[13px] text-[#475569]"
                        >
                          <li className="flex items-center gap-2">
                            <span className="w-3.5 h-3.5 rounded-[3px] bg-[#34D399]"></span>
                            완료 ({donePages.length}쪽)
                          </li>
                          <li className="flex items-center gap-2">
                            <span className="w-3.5 h-3.5 rounded-[3px] bg-[#FBBF24]"></span>
                            과제 진행 중 ({hwPages.length}쪽)
                          </li>
                          <li className="flex items-center gap-2">
                            <span className="w-3.5 h-3.5 rounded-[3px] bg-[#EDF2F7] border border-[#CBD5E1]"></span>
                            아직 안 함
                          </li>
                          {hasStart && (
                            <li className="flex items-center gap-2">
                              <span className="w-3.5 h-3.5 rounded-[3px] bg-[#F8FAFC] border border-[#E2E8F0]"></span>
                              합류 이전 (계산 제외)
                            </li>
                          )}
                          {hasStart && (
                            <li className="flex items-center gap-2">
                              <span className="w-3.5 h-3.5 rounded-[3px] bg-[#A7F3D0]"></span>
                              합류 이전, 보강 완료
                            </li>
                          )}
                        </ul>

                        {renderPageBlocks(
                          stats.bookPages,
                          stats.pageStatuses,
                          stats.startPage
                        )}
                      </section>
                    );
                  })()}
              </>
            )}
          </>
        )}

        {/* 수업일지 (선생님이 직접 입력한 수업일지 및 개별 코멘트 그대로 노출) */}
        {activeTab === "homework" && (
          <section className="flex flex-col gap-3">
            <h3 className="text-[17px] font-bold text-[#1E293B]">
              수업일지
            </h3>
            {isLogsLoading ? (
              <LoadingBox text="수업일지를 불러오는 중이에요." />
            ) : visibleLessonLogs.length === 0 &&
              hiddenOlderLogsCount === 0 ? (
              <EmptyBox text="아직 작성된 수업일지가 없어요." />
            ) : (
              <>
                {visibleLessonLogs.map((log) => (
                  <article
                    key={`hw-${log.lesson_log_id}`}
                    className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] px-4 py-3.5 flex flex-col gap-3"
                  >
                    <div className="flex items-center justify-between">
                      <span className="text-[15px] font-bold text-[#1E293B]">
                        {formatKDate(log.actual_date)} 수업
                      </span>
                    </div>
                    {log.my_individual_comment && (
                      <div className="bg-[#EFF6FF] border border-[#BFDBFE] rounded-xl px-3.5 py-2.5 flex flex-col gap-1">
                        <span className="text-[12.5px] font-bold text-[#1D4ED8]">
                          💌 {student.name} 학생에게 따로 남긴 말
                        </span>
                        <p className="text-[14px] text-[#1E3A8A] leading-relaxed whitespace-pre-wrap">
                          {log.my_individual_comment}
                        </p>
                      </div>
                    )}
                    {(log.parsed_progress || log.parsed_homework) && (
                      <div className="flex flex-col gap-2 text-[14px] leading-relaxed">
                        {log.parsed_progress && (
                          <div className="flex items-start gap-2.5">
                            <span className="shrink-0 mt-0.5 px-2 py-0.5 rounded-md bg-[#ECFDF5] text-[#059669] text-[12px] font-semibold">
                              진도
                            </span>
                            <span className="whitespace-pre-wrap text-[#1E293B]">
                              {log.parsed_progress}
                            </span>
                          </div>
                        )}
                        {log.parsed_homework && (
                          <div className="flex items-start gap-2.5">
                            <span className="shrink-0 mt-0.5 px-2 py-0.5 rounded-md bg-[#FFFBEB] text-[#D97706] text-[12px] font-semibold">
                              과제
                            </span>
                            <span className="whitespace-pre-wrap text-[#334155]">
                              {log.parsed_homework}
                            </span>
                          </div>
                        )}
                      </div>
                    )}
                  </article>
                ))}
                {!showAllLogs && hiddenOlderLogsCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowAllLogs(true)}
                    className="min-h-[48px] rounded-xl border border-[#CBD5E1] bg-white text-[15px] font-semibold text-[#334155] hover:bg-[#F8FAFC]"
                  >
                    이전 수업일지 {hiddenOlderLogsCount}개 더 보기
                  </button>
                )}
              </>
            )}
          </section>
        )}

        {/* 보강 */}
        {activeTab === "makeup" && (
          <>
            <h3 className="text-[17px] font-bold text-[#1E293B]">
              보강 일정 및 기록
            </h3>
            {isMakeupLoading && makeups.length === 0 ? (
              <LoadingBox text="보강 일정을 불러오는 중이에요." />
            ) : makeups.length === 0 ? (
              <EmptyBox text="등록된 보강 일정이나 이전 보강 기록이 없어요." />
            ) : (
              makeups.map((m: any, idx: number) => {
                const d = new Date(m.schedule_date);
                const startStr = !isNaN(d.getTime())
                  ? `${String(d.getHours()).padStart(2, "0")}:${String(
                      d.getMinutes()
                    ).padStart(2, "0")}`
                  : "";
                let rawNote = String(m.instructor_note || "").trim();
                let endStr = "";
                const endMatch = rawNote.match(/\[종료예정\s*(\d{2}:\d{2})\]/);
                if (endMatch) {
                  endStr = endMatch[1];
                  rawNote = rawNote.replace(/\[종료예정\s*\d{2}:\d{2}\]/, "").trim();
                }
                const timeRangeStr = endStr ? `${startStr} ~ ${endStr}` : startStr;
                const status = m.status || "예정";
                const instObj = unwrap(m.instructor) as any;
                const instName = instObj?.name || "";
                const topicText =
                  (m.target_category_id && String(m.target_category_id).trim()) ||
                  rawNote ||
                  "정해지는 대로 알려드릴게요";
                const showExtraNote =
                  rawNote &&
                  m.target_category_id &&
                  String(m.target_category_id).trim() !== "" &&
                  rawNote !== String(m.target_category_id).trim();

                return (
                  <article
                    key={m.makeup_id || idx}
                    className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] px-4 py-3.5 flex flex-col gap-2"
                  >
                    <div className="flex justify-between items-center gap-2">
                      <span className="text-[15px] font-bold text-[#1E293B]">
                        {!isNaN(d.getTime())
                          ? `${d.getFullYear()}년 ${d.getMonth() + 1}월 ${d.getDate()}일 ${
                              WEEKDAYS[d.getDay()]
                            }요일 ${timeRangeStr}`
                          : m.schedule_date || "-"}
                      </span>
                      <span
                        className={`text-[12px] font-semibold rounded-full px-2.5 py-1 shrink-0 ${
                          MAKEUP_CHIP[status] || MAKEUP_CHIP["예정"]
                        }`}
                      >
                        {status}
                      </span>
                    </div>
                    <div className="grid grid-cols-[48px_1fr] gap-x-2 gap-y-1 text-[14px]">
                      <span className="text-[#64748B]">내용</span>
                      <span className="text-[#1E293B] font-medium whitespace-pre-wrap">
                        {topicText}
                      </span>
                      {showExtraNote && (
                        <>
                          <span className="text-[#64748B]">비고</span>
                          <span className="text-[#334155] whitespace-pre-wrap">
                            {rawNote}
                          </span>
                        </>
                      )}
                      <span className="text-[#64748B]">장소</span>
                      <span className="text-[#334155]">{m.classroom || "-"}</span>
                      <span className="text-[#64748B]">담당</span>
                      <span className="text-[#334155]">
                        {instName ? `${instName} 선생님` : "정해지는 대로 알려드릴게요"}
                      </span>
                    </div>
                  </article>
                );
              })
            )}
          </>
        )}

        {/* 성적 (4개 하위 탭: 주간테스트 · 주차별 오답 · 중간평가 · 분기평가) */}
        {activeTab === "exam" &&
          (isExamLoading ? (
            <LoadingBox text="성적을 불러오는 중이에요." />
          ) : (
            <>
              {/* 4개 하위 탭 네비게이션 */}
              <div
                role="tablist"
                aria-label="성적 종류 선택"
                className="grid grid-cols-4 gap-1 rounded-xl bg-[#EEF2F6] p-1 border border-[#E2E8F0]"
              >
                {(
                  [
                    { id: "weekly", label: "주간테스트" },
                    { id: "weekly_incorrect", label: "주차별 오답" },
                    { id: "midterm", label: "중간평가" },
                    { id: "quarterly", label: "분기평가" },
                  ] as { id: PortalTestSubTabId; label: string }[]
                ).map((sub) => {
                  const isSubActive = activeExamSubTab === sub.id;
                  return (
                    <button
                      key={sub.id}
                      type="button"
                      role="tab"
                      aria-selected={isSubActive}
                      onClick={() => setActiveExamSubTab(sub.id)}
                      className={`py-2 px-1 rounded-lg text-[12px] sm:text-[13px] whitespace-nowrap transition-all ${
                        isSubActive
                          ? "bg-white text-[#1D4ED8] font-bold shadow-[0_1px_2px_rgba(15,23,42,0.08)]"
                          : "text-[#64748B] font-semibold hover:text-[#334155]"
                      }`}
                    >
                      {sub.label}
                    </button>
                  );
                })}
              </div>

              {activeExamSubTab === "weekly" ||
              activeExamSubTab === "weekly_incorrect" ? (
                (() => {
                  const weeklyMode = activeExamSubTab;
                  const currentResults = examResultsBySubTab[weeklyMode] || [];
                  const currentCats = categoryAnalysisBySubTab[weeklyMode] || [];
                  const showAll = showAllExamRecordsByTab[weeklyMode];
                  const visibleResults = showAll
                    ? currentResults
                    : currentResults.slice(0, 6);

                  return (
                    <>
                      {renderGrowthChart(currentResults, weeklyMode)}

                      <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-4 flex flex-col gap-3">
                        <div className="flex items-center justify-between gap-2">
                          <h3 className="text-[16.5px] font-bold text-[#1E293B]">
                            {weeklyMode === "weekly_incorrect"
                              ? "주차별 오답 기록"
                              : "주간테스트 기록"}
                          </h3>
                          {currentResults.length > 0 && (
                            <span className="text-[12px] font-semibold text-[#64748B]">
                              총 {currentResults.length}회
                            </span>
                          )}
                        </div>
                        {currentResults.length === 0 ? (
                          <p className="text-[14px] text-[#64748B]">
                            아직 기록이 없어요.
                          </p>
                        ) : (
                          <>
                            <div className="flex flex-col divide-y divide-[#F1F5F9]">
                              {visibleResults.map((ex: any, i: number) => (
                                <div
                                  key={ex.assignment_id || i}
                                  className="py-2.5 flex flex-col gap-1.5"
                                >
                                  <div className="flex justify-between items-start gap-3">
                                    <div className="min-w-0">
                                      <div
                                        className="text-[14.5px] font-semibold text-[#1E293B] truncate"
                                        title={ex.title}
                                      >
                                        {ex.title}
                                      </div>
                                      <div className="text-[12px] text-[#64748B]">
                                        {ex.effective_date || ex.created_at
                                          ? formatKDate(
                                              ex.effective_date || ex.created_at
                                            )
                                          : "-"}
                                      </div>
                                    </div>
                                    <div className="text-right shrink-0">
                                      <div className="text-[14.5px] tabular-nums">
                                        <span className="font-bold text-[#2563EB]">
                                          {ex.original_score || 0}
                                        </span>
                                        <span className="text-[#94A3B8]">
                                          {" "}
                                          →{" "}
                                        </span>
                                        <span className="font-bold text-[#0F172A]">
                                          {ex.final_score || 0}점
                                        </span>
                                      </div>
                                      <div className="text-[11.5px] text-[#64748B] tabular-nums">
                                        반 평균 {ex.class_init_avg} →{" "}
                                        {ex.class_fin_avg}점
                                      </div>
                                    </div>
                                  </div>
                                  <div className="flex flex-wrap gap-1.5 text-[11.5px] font-semibold">
                                    {ex.oCount > 0 && (
                                      <span className="rounded-full px-2 py-0.5 bg-[#DCFCE7] text-[#15803D]">
                                        처음부터 정답 {ex.oCount}
                                      </span>
                                    )}
                                    {ex.roCount > 0 && (
                                      <span className="rounded-full px-2 py-0.5 bg-[#DBEAFE] text-[#1D4ED8]">
                                        스스로 고침 {ex.roCount}
                                      </span>
                                    )}
                                    {ex.toCount > 0 && (
                                      <span className="rounded-full px-2 py-0.5 bg-[#FEF3C7] text-[#B45309]">
                                        힌트 후 정답 {ex.toCount}
                                      </span>
                                    )}
                                    {(ex.tcCount || 0) > 0 && (
                                      <span className="rounded-full px-2 py-0.5 bg-[#F3E8FF] text-[#6D28D9]">
                                        선생님과 고침 {ex.tcCount}
                                      </span>
                                    )}
                                    {ex.xCount > 0 ? (
                                      <span className="rounded-full px-2 py-0.5 bg-[#FFE4E6] text-[#BE123C]">
                                        아직 오답 {ex.xCount}
                                      </span>
                                    ) : (
                                      ex.isAllResolved &&
                                      (ex.roCount > 0 || ex.toCount > 0 || (ex.tcCount || 0) > 0 || (ex.final_score ?? 0) < 100) && (
                                        <span className="rounded-full px-2 py-0.5 bg-[#ECFDF5] text-[#047857] border border-[#A7F3D0]">
                                          ✓ 오답 마무리 완료
                                        </span>
                                      )
                                    )}
                                  </div>
                                </div>
                              ))}
                            </div>

                            {currentResults.length > 6 && (
                              <button
                                type="button"
                                onClick={() =>
                                  setShowAllExamRecordsByTab((prev) => ({
                                    ...prev,
                                    [weeklyMode]: !prev[weeklyMode],
                                  }))
                                }
                                className="w-full py-2 rounded-lg bg-[#F8FAFC] border border-[#E2E8F0] text-[13px] font-semibold text-[#475569] hover:bg-[#F1F5F9] transition-colors"
                              >
                                {showAll
                                  ? "기록 접기"
                                  : `이전 기록 더 보기 (+${
                                      currentResults.length - 6
                                    }건)`}
                              </button>
                            )}
                          </>
                        )}
                      </section>

                      <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-4 flex flex-col gap-3">
                        <div className="flex justify-between items-start gap-2">
                          <div>
                            <h3 className="text-[16.5px] font-bold text-[#1E293B]">
                              단원별 성취도
                            </h3>
                            <p className="text-[11.5px] text-[#64748B] mt-0.5">
                              최근 2개월 기준 · 주요 단원 최대 8개
                            </p>
                          </div>
                          <div className="flex gap-2.5 text-[11.5px] shrink-0 pt-0.5">
                            <span className="flex items-center gap-1 font-bold text-[#EA580C]">
                              <span className="w-2.5 h-2.5 rounded-sm bg-[#F97316]"></span>
                              처음
                            </span>
                            <span className="flex items-center gap-1 font-bold text-[#1D4ED8]">
                              <span className="w-2.5 h-2.5 rounded-sm bg-[#2563EB]"></span>
                              고친 뒤
                            </span>
                          </div>
                        </div>
                        <div className="flex items-center justify-center overflow-hidden">
                          <RadarChart data={currentCats} />
                        </div>
                        {currentCats.length === 0 ? (
                          <p className="text-[14px] text-[#64748B]">
                            최근 2개월 단원별 기록이 없어요.
                          </p>
                        ) : (
                          <div className="flex flex-col gap-2.5">
                            {currentCats.map((cat: any, i: number) => {
                              const hasRetryGain =
                                cat.initial_rate > 0 &&
                                cat.initial_rate < cat.final_rate;
                              return (
                                <div key={cat.code || i} className="flex flex-col gap-1">
                                  <div className="flex justify-between items-center text-[13.5px]">
                                    <span className="truncate pr-2 text-[#334155] font-medium">
                                      {cat.name}
                                    </span>
                                    <span className="shrink-0 tabular-nums text-[12.5px]">
                                      <span className="font-semibold text-[#EA580C]">
                                        {cat.initial_rate}%
                                      </span>
                                      <span className="text-[#94A3B8]"> → </span>
                                      <span className="font-bold text-[#1D4ED8]">
                                        {cat.final_rate}%
                                      </span>
                                    </span>
                                  </div>
                                  <div className="w-full bg-[#F1F5F9] h-2.5 rounded-full relative overflow-hidden">
                                    <div
                                      className="absolute inset-y-0 left-0 bg-[#2563EB] rounded-full"
                                      style={{ width: `${cat.final_rate}%` }}
                                    ></div>
                                    {cat.initial_rate > 0 && (
                                      <div
                                        className={`absolute inset-y-0 left-0 bg-[#F97316] ${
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
                        )}
                      </section>
                    </>
                  );
                })()
              ) : (
                <MobilePeriodicEvalReport
                  reports={periodicReportsBySubTab[activeExamSubTab] || []}
                  subTab={activeExamSubTab}
                  selectedIdx={selectedEvalIdxByTab[activeExamSubTab] || 0}
                  onSelectIdx={(idx) =>
                    setSelectedEvalIdxByTab((prev) => ({
                      ...prev,
                      [activeExamSubTab]: idx,
                    }))
                  }
                />
              )}

              {schoolExams.length > 0 && (
                <section className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] p-4 flex flex-col gap-3">
                  <h3 className="text-[16.5px] font-bold text-[#1E293B]">
                    학교 내신 성적
                  </h3>
                  <div className="grid grid-cols-2 gap-2.5">
                    {schoolExams.map((se: any, idx: number) => (
                      <div
                        key={se.id || idx}
                        className="rounded-xl bg-[#F8FAFC] border border-[#E2E8F0] px-3.5 py-2.5 flex flex-col gap-1"
                      >
                        <span className="text-[12px] text-[#64748B]">
                          {se.year}년 {se.semester}학기 {se.exam_type}
                        </span>
                        <div className="flex justify-between items-baseline">
                          <span className="text-[14px] font-semibold text-[#334155]">
                            {se.subject}
                          </span>
                          <span className="text-[17px] font-bold text-[#1E3A8A] tabular-nums">
                            {se.score}점
                          </span>
                        </div>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </>
          ))}

        {/* 상담 */}
        {activeTab === "consultation" && (
          <>
            <h3 className="text-[17px] font-bold text-[#1E293B]">상담 기록</h3>
            {consultLogs.length === 0 ? (
              <EmptyBox text="아직 상담 기록이 없어요. 궁금한 점은 상담 버튼으로 남겨 주세요." />
            ) : (
              consultLogs.map((log: any, idx: number) => {
                const instName = unwrap(log.instructor)?.name;
                const hasSummary =
                  log.parent_summary && log.parent_summary.trim() !== "";
                return (
                  <article
                    key={idx}
                    className="bg-white rounded-xl border border-[#E2E8F0] shadow-[0_1px_3px_rgba(15,23,42,0.03)] px-4 py-3.5 flex flex-col gap-2"
                  >
                    <div className="flex justify-between items-center gap-2">
                      <span
                        className={`text-[12px] font-semibold rounded-full px-2.5 py-1 ${getConsultBadgeColor(
                          log.consultation_type
                        )}`}
                      >
                        {log.consultation_type || "상담"}
                      </span>
                      <span className="text-[13px] text-[#64748B]">
                        {formatKDate(log.created_at)}
                        {instName ? `, ${instName} 선생님` : ""}
                      </span>
                    </div>
                    {hasSummary && (
                      <p className="text-[15px] text-[#334155] leading-relaxed">
                        {log.parent_summary}
                      </p>
                    )}
                  </article>
                );
              })
            )}
          </>
        )}
      </div>

      {toastMessage && (
        <div
          role="status"
          className="absolute bottom-6 left-1/2 -translate-x-1/2 w-max max-w-[90%] bg-[#1E293B] text-white px-4 py-2.5 rounded-xl text-[14px] shadow-lg z-[9999] pointer-events-none"
        >
          {toastMessage}
        </div>
      )}
    </div>
  );
}

const EmptyBox = ({ text }: { text: string }) => (
  <div className="bg-white rounded-xl border border-[#E2E8F0] px-4 py-10 text-center text-[14px] text-[#64748B]">
    {text}
  </div>
);

const LoadingBox = ({ text }: { text: string }) => (
  <div
    className="bg-white rounded-xl border border-[#E2E8F0] px-4 py-10 flex flex-col items-center gap-3 text-[14px] text-[#64748B]"
    role="status"
  >
    <span
      className="w-6 h-6 border-[3px] border-[#2563EB] border-t-transparent rounded-full animate-spin"
      aria-hidden="true"
    ></span>
    {text}
  </div>
);
