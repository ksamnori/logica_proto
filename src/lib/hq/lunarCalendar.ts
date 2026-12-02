// src/lib/hq/lunarCalendar.ts
// 한국 음력(단기 / Asia/Seoul 기준) ↔ 양력 변환 유틸리티

export interface KoreanLunarDate {
  lunarYear: number;
  lunarMonth: number;
  lunarDay: number;
  isLeapMonth: boolean;
}

let cachedFormatter: Intl.DateTimeFormat | null = null;

function getKoreanLunarFormatter(): Intl.DateTimeFormat {
  if (cachedFormatter) return cachedFormatter;
  try {
    cachedFormatter = new Intl.DateTimeFormat("en-u-ca-dangi", {
      timeZone: "Asia/Seoul",
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });
  } catch {
    cachedFormatter = new Intl.DateTimeFormat("en-u-ca-chinese", {
      timeZone: "Asia/Seoul",
      year: "numeric",
      month: "numeric",
      day: "numeric",
    });
  }
  return cachedFormatter;
}

function shiftYmd(ymd: string, deltaDays: number): string {
  const [y, m, d] = ymd.split("-").map(Number);
  const dt = new Date(Date.UTC(y || 2026, (m || 1) - 1, (d || 1) + deltaDays));
  return dt.toISOString().slice(0, 10);
}

/**
 * 양력 YYYY-MM-DD 날짜를 한국 음력(평달/윤달 구분)으로 변환합니다.
 */
export function solarYmdToKoreanLunar(solarYmd: string): KoreanLunarDate | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(solarYmd)) return null;
  const [y, m, d] = solarYmd.split("-").map(Number);
  // KST 정오(12:00 KST = 03:00 UTC)로 고정해 자정/타임존 경계 오차 방지
  const dt = new Date(Date.UTC(y, m - 1, d, 3, 0, 0));
  if (Number.isNaN(dt.getTime())) return null;

  const parts = getKoreanLunarFormatter().formatToParts(dt);
  let rawYear = "";
  let rawMonth = "";
  let rawDay = "";

  for (const p of parts) {
    const partType = String(p.type);
    if (partType === "relatedYear" || (!rawYear && partType === "year")) {
      rawYear = p.value;
    } else if (partType === "month") {
      rawMonth = p.value;
    } else if (partType === "day") {
      rawDay = p.value;
    }
  }

  const lunarMonth = Number.parseInt(rawMonth, 10);
  const lunarDay = Number.parseInt(rawDay, 10);
  const lunarYear = Number.parseInt(rawYear, 10) || y;
  if (!Number.isFinite(lunarMonth) || !Number.isFinite(lunarDay)) return null;

  // ICU dangi/chinese 달력에서 윤달은 "6bis" 등 숫자가 아닌 접미사가 붙음
  const isLeapMonth = /[^0-9]/.test(rawMonth.trim());

  return {
    lunarYear,
    lunarMonth,
    lunarDay,
    isLeapMonth,
  };
}

export interface KoreanLunarWindowIndex {
  /**
   * 주어진 음력 월/일(평달 기준)에 해당하는 조회 구간 내 양력 YYYY-MM-DD 날짜 목록을 반환합니다.
   * 음력 30일 생일인데 해당 해의 해당 음력 월이 작은달(29일)이면 자동으로 음력 29일의 양력 날짜로 보정합니다.
   */
  findSolarDates(lunarMonth: number, lunarDay: number): string[];
}

/**
 * [windowStartYmd, windowEndYmd] 구간의 모든 양력 날짜에 대해 한국 음력 인덱스를 1회 생성합니다.
 */
export function buildKoreanLunarWindowIndex(
  windowStartYmd: string,
  windowEndYmd: string
): KoreanLunarWindowIndex {
  const regularByMonthDay = new Map<string, string[]>();
  const day29ByYearMonth = new Map<string, string>();
  const hasDay30ByYearMonth = new Set<string>();
  const yearsSeen = new Set<number>();

  // 경계일(29일 다음날이 30일인지 확인)을 포함해 +-2일 여유 탐색
  const scanStart = shiftYmd(windowStartYmd, -2);
  const scanEnd = shiftYmd(windowEndYmd, 2);

  let cur = scanStart;
  let guard = 0;
  while (cur <= scanEnd && guard < 450) {
    const lunar = solarYmdToKoreanLunar(cur);
    if (lunar && !lunar.isLeapMonth) {
      yearsSeen.add(lunar.lunarYear);
      const ymKey = `${lunar.lunarYear}-${lunar.lunarMonth}`;
      if (lunar.lunarDay === 30) {
        hasDay30ByYearMonth.add(ymKey);
      }
      if (cur >= windowStartYmd && cur <= windowEndYmd) {
        const mdKey = `${lunar.lunarMonth}-${lunar.lunarDay}`;
        const list = regularByMonthDay.get(mdKey) || [];
        list.push(cur);
        regularByMonthDay.set(mdKey, list);

        if (lunar.lunarDay === 29) {
          day29ByYearMonth.set(ymKey, cur);
        }
      }
    }
    cur = shiftYmd(cur, 1);
    guard += 1;
  }

  return {
    findSolarDates(lunarMonth: number, lunarDay: number): string[] {
      const exact = regularByMonthDay.get(`${lunarMonth}-${lunarDay}`);
      if (exact && exact.length > 0) return exact;

      // 음력 30일 생일인데 해당 음력 월이 29일까지밖에 없는 작은달인 경우 29일로 보정
      if (lunarDay === 30) {
        const fallback: string[] = [];
        yearsSeen.forEach((ly) => {
          const ymKey = `${ly}-${lunarMonth}`;
          if (!hasDay30ByYearMonth.has(ymKey)) {
            const d29 = day29ByYearMonth.get(ymKey);
            if (d29) fallback.push(d29);
          }
        });
        if (fallback.length > 0) return fallback.sort();
      }
      return [];
    },
  };
}
