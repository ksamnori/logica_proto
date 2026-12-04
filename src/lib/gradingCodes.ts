// src/lib/gradingCodes.ts
// 채점 기호(master_grading_code) 완료/미완료/점수인정 판정 및 중복 답안 우선순위 공통 유틸리티

/**
 * 문항 마무리 완료로 인정되는 채점 기호
 * - O: 정답 (1.0)
 * - RO: 도움 없이 재도전하여 정답 (1.0)
 * - TO: 힌트 후 정답 (0.8)
 * - TC: 선생님과 고침 (점수 0.00 미반영이나 문항 마무리 완료 처리 / 자동오답 제외)
 * - a, b, c: 서술형/진단 세부 정답 코드 (1.0)
 */
export const COMPLETED_GRADE_CODES = ["O", "RO", "TO", "TC", "a", "b", "c"] as const;

/**
 * 정답(점수 인정)으로 집계되는 채점 기호 (TC 제외)
 */
export const SCORE_CORRECT_GRADE_CODES = ["O", "RO", "TO", "a", "b", "c"] as const;

/**
 * 미완료(아직 오답 / 자동오답 대상)로 분류되는 채점 기호
 * - X: 오답
 * - TX: 힌트 후 오답 (미완료)
 * - ☆: 별표 (질문)
 * - B: 빈칸 (미응시)
 * - x, y, z, p, q: 서술형/진단 세부 오답·부분점수 코드
 */
export const INCOMPLETE_GRADE_CODES = ["X", "TX", "☆", "B", "x", "y", "z", "p", "q"] as const;

/**
 * 시험/과제 결과물이 마무리 완료된 것으로 인정되는 상태값 목록
 */
export const FINISHED_ASSIGNMENT_STATUSES = ["채점완료", "제출완료", "완료", "최종완료"] as const;

const COMPLETED_SET = new Set<string>(COMPLETED_GRADE_CODES);
const SCORE_CORRECT_SET = new Set<string>(SCORE_CORRECT_GRADE_CODES);
const INCOMPLETE_SET = new Set<string>(INCOMPLETE_GRADE_CODES);
const FINISHED_STATUS_SET = new Set<string>(FINISHED_ASSIGNMENT_STATUSES);

export function normalizeGradeCode(code: unknown): string {
  if (code === null || code === undefined) return "";
  return String(code).trim();
}

export function isTeacherCorrectedCode(code: unknown): boolean {
  return normalizeGradeCode(code) === "TC";
}

/**
 * 해당 채점 기호가 '문항 마무리 완료(O, RO, TO, TC, a, b, c)'인지 판정합니다.
 */
export function isCompletedGradeCode(
  code: unknown,
  metaMap?: Record<string, any>,
  isCorrectFallback?: boolean | null
): boolean {
  const c = normalizeGradeCode(code);
  if (c) {
    const meta = metaMap?.[c];
    if (meta && meta.is_completed !== undefined && meta.is_completed !== null) {
      return meta.is_completed === true || String(meta.is_completed).toLowerCase() === "true";
    }
    return COMPLETED_SET.has(c);
  }
  return isCorrectFallback === true;
}

/**
 * 해당 채점 기호가 '미완료 오답(X, TX, ☆, B, x, y, z, p, q)'인지 판정합니다.
 */
export function isIncompleteGradeCode(
  code: unknown,
  metaMap?: Record<string, any>,
  isCorrectFallback?: boolean | null
): boolean {
  const c = normalizeGradeCode(code);
  if (c) {
    const meta = metaMap?.[c];
    if (meta && meta.is_completed !== undefined && meta.is_completed !== null) {
      return !(meta.is_completed === true || String(meta.is_completed).toLowerCase() === "true");
    }
    if (COMPLETED_SET.has(c)) return false;
    if (INCOMPLETE_SET.has(c)) return true;
    return true;
  }
  return isCorrectFallback === false;
}

/**
 * 해당 채점 기호가 정답/점수 인정 코드(O, RO, TO, a, b, c)인지 판정합니다. (TC는 false)
 */
export function isScoreCorrectGradeCode(
  code: unknown,
  metaMap?: Record<string, any>,
  isCorrectFallback?: boolean | null
): boolean {
  const c = normalizeGradeCode(code);
  if (c === "TC") return false;
  if (c) {
    if (SCORE_CORRECT_SET.has(c)) return true;
    const meta = metaMap?.[c];
    if (meta && meta.is_correct !== undefined && meta.is_correct !== null) {
      return meta.is_correct === true || String(meta.is_correct).toLowerCase() === "true";
    }
    return false;
  }
  return isCorrectFallback === true;
}

export function isFinishedAssignmentStatus(status: unknown): boolean {
  const s = String(status || "").trim();
  return FINISHED_STATUS_SET.has(s);
}

/**
 * 동일 (과제/시험, 학생, 문항)에 대해 여러 답안 행(1차 응시 X vs 클리닉 재도전 RO/TO/TC 등)이 존재할 때
 * candidate 행이 existing 행보다 우선 채택되어야 하는지 판정합니다.
 *
 * 핵심: TC('선생님과 고침')는 earned_score가 0점이므로, 단순 `earned_score > existing.earned_score` 비교만 쓰면
 * 1차 오답(X, 0점) 행에 밀려 미완료 오답으로 남는 문제를 방지합니다.
 */
export function shouldPreferAnswerCandidate(
  existing: any,
  candidate: any,
  metaMap?: Record<string, any>
): boolean {
  if (!existing) return true;
  if (!candidate) return false;

  const existEarned = Number(existing.earned_score) || 0;
  const candEarned = Number(candidate.earned_score) || 0;
  if (candEarned !== existEarned) {
    return candEarned > existEarned;
  }

  const existCompleted = isCompletedGradeCode(existing.grading_code, metaMap, existing.is_correct);
  const candCompleted = isCompletedGradeCode(candidate.grading_code, metaMap, candidate.is_correct);
  if (candCompleted !== existCompleted) {
    return candCompleted;
  }

  const existCode = normalizeGradeCode(existing.grading_code);
  const candCode = normalizeGradeCode(candidate.grading_code);
  if (Boolean(candCode) !== Boolean(existCode)) {
    return Boolean(candCode);
  }

  const existAttempt = Number(existing.attempt_number) || 0;
  const candAttempt = Number(candidate.attempt_number) || 0;
  if (candAttempt !== existAttempt) {
    return candAttempt > existAttempt;
  }

  const existTs = existing.updated_at
    ? new Date(existing.updated_at).getTime()
    : existing.created_at
      ? new Date(existing.created_at).getTime()
      : 0;
  const candTs = candidate.updated_at
    ? new Date(candidate.updated_at).getTime()
    : candidate.created_at
      ? new Date(candidate.created_at).getTime()
      : 0;
  if (candTs !== existTs) {
    return candTs > existTs;
  }

  return false;
}
