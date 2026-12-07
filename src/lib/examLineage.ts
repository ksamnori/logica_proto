// src/lib/examLineage.ts

export const DEFAULT_RECENT_EXPOSURE_MONTHS = 3;

export interface ExamLineageMeta {
  rootExamId: string;
  previousExamId: string | null;
  replacedByExamId: string | null;
  versionNo: number;
  isArchived: boolean;
  archivedAt: string | null;
}

export interface AcademyTermBucket {
  key: string; // 예: "2026-12", "2026-09", "2026-06", "2026-03"
  label: string; // 예: "26년 12월 ~ 27년 2월", "26년 9월 ~ 11월"
  sortOrder: number; // 내림차순 정렬용 (예: 202612)
}

export function parseExamLayoutSettings(raw: any): Record<string, any> {
  if (!raw) return {};
  if (typeof raw === "object" && !Array.isArray(raw)) {
    return { ...raw };
  }
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return { ...parsed };
      }
    } catch {
      return {};
    }
  }
  return {};
}

export function getExamLineage(exam: any): ExamLineageMeta {
  const selfId = String(exam?.exam_id ?? "").trim();
  const parsed = parseExamLayoutSettings(exam?.layout_settings);
  const rawLineage =
    parsed?.lineage && typeof parsed.lineage === "object" ? parsed.lineage : {};

  const rootExamId =
    String(exam?.root_exam_id || rawLineage?.rootExamId || selfId || "").trim() || selfId;

  const rawVersion = Number(exam?.version_no ?? rawLineage?.versionNo ?? 1);
  const versionNo = Number.isFinite(rawVersion) && rawVersion >= 1 ? Math.floor(rawVersion) : 1;

  const isArchived = Boolean(
    exam?.is_archived === true || rawLineage?.isArchived === true
  );

  const previousExamId = rawLineage?.previousExamId
    ? String(rawLineage.previousExamId).trim()
    : null;
  const replacedByExamId = rawLineage?.replacedByExamId
    ? String(rawLineage.replacedByExamId).trim()
    : null;
  const archivedAt =
    (exam?.archived_at ? String(exam.archived_at) : null) ||
    (rawLineage?.archivedAt ? String(rawLineage.archivedAt) : null) ||
    null;

  return {
    rootExamId,
    previousExamId,
    replacedByExamId,
    versionNo,
    isArchived,
    archivedAt,
  };
}

export function isExamArchived(exam: any): boolean {
  return getExamLineage(exam).isArchived;
}

export function mergeLineageIntoLayoutSettings(
  rawLayoutSettings: any,
  lineagePatch: Partial<ExamLineageMeta>
): Record<string, any> {
  const base = parseExamLayoutSettings(rawLayoutSettings);
  const prevLineage =
    base?.lineage && typeof base.lineage === "object" ? base.lineage : {};

  const mergedLineage = {
    ...prevLineage,
    ...lineagePatch,
  };

  return {
    ...base,
    lineage: mergedLineage,
  };
}

export function stripLineageFromLayoutSettings(rawLayoutSettings: any): Record<string, any> {
  const base = parseExamLayoutSettings(rawLayoutSettings);
  if ("lineage" in base) {
    delete base.lineage;
  }
  return base;
}

/**
 * 기준 시각으로부터 최근 N개월(기본 3개월) 이내인지 판정합니다.
 */
export function isWithinRecentMonths(
  dateRaw: string | Date | null | undefined,
  months: number = DEFAULT_RECENT_EXPOSURE_MONTHS,
  now: Date = new Date()
): boolean {
  if (!dateRaw) return false;
  const d = dateRaw instanceof Date ? dateRaw : new Date(dateRaw);
  if (isNaN(d.getTime())) return false;

  const cutoff = new Date(now.getTime());
  cutoff.setMonth(cutoff.getMonth() - months);
  cutoff.setHours(0, 0, 0, 0);

  return d.getTime() >= cutoff.getTime();
}

/**
 * 학원의 3개월 학기 단위(3~5월, 6~8월, 9~11월, 12~익년 2월)로 배부 시점을 그룹핑합니다.
 * KST(UTC+9) 기준 연·월을 사용하여 월 경계 오차를 방지합니다.
 */
export function getAcademyTermBucket(
  dateRaw: string | Date | null | undefined
): AcademyTermBucket {
  if (!dateRaw) {
    return { key: "unknown", label: "기간 미상", sortOrder: 0 };
  }
  const d = dateRaw instanceof Date ? dateRaw : new Date(dateRaw);
  if (isNaN(d.getTime())) {
    return { key: "unknown", label: "기간 미상", sortOrder: 0 };
  }

  // KST 기준 연/월 산출
  const kstMs = d.getTime() + 9 * 60 * 60 * 1000;
  const kstDate = new Date(kstMs);
  const year = kstDate.getUTCFullYear();
  const month = kstDate.getUTCMonth() + 1; // 1 ~ 12

  if (month >= 3 && month <= 5) {
    const yy = String(year).slice(-2);
    return {
      key: `${year}-03`,
      label: `${yy}년 3월 ~ 5월`,
      sortOrder: year * 100 + 3,
    };
  }
  if (month >= 6 && month <= 8) {
    const yy = String(year).slice(-2);
    return {
      key: `${year}-06`,
      label: `${yy}년 6월 ~ 8월`,
      sortOrder: year * 100 + 6,
    };
  }
  if (month >= 9 && month <= 11) {
    const yy = String(year).slice(-2);
    return {
      key: `${year}-09`,
      label: `${yy}년 9월 ~ 11월`,
      sortOrder: year * 100 + 9,
    };
  }

  // 12월 또는 다음 해 1~2월은 동일 겨울 학기(12월 ~ 익년 2월)로 묶음
  const startYear = month === 12 ? year : year - 1;
  const endYear = startYear + 1;
  const yyStart = String(startYear).slice(-2);
  const yyEnd = String(endYear).slice(-2);

  return {
    key: `${startYear}-12`,
    label: `${yyStart}년 12월 ~ ${yyEnd}년 2월`,
    sortOrder: startYear * 100 + 12,
  };
}

export function isAssignmentFinishedStatus(status: string | null | undefined): boolean {
  const s = String(status || "").trim();
  return ["채점완료", "제출완료", "완료", "최종완료"].includes(s);
}
