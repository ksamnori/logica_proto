// src/lib/clinicGradingVerify.ts
// 학생 태블릿 시험(주간/중간/분기 평가 등) 제출 후 '선생님 채점 확인'이 필요한 상태(제출완료) 판별 공용 헬퍼
//
// - exam_assignment.status === '제출완료' 는 두 가지 의미로 쓰입니다.
//   1) 시간제 평가(주간테스트·N주차 평가·분기평가 등): 학생 제출 후 관제탑 선생님의 채점 확인(승인)을 기다리는 상태
//   2) 오답프린트·과제·미완료과제 등: 학생이 모든 문항을 풀고 끝낸 상태 (선생님 확인 불필요)
// - 관제탑 대기열·학습관리 표시에서는 1)만 '채점 확인 대기'로 다뤄야 합니다.

export const NON_VERIFY_EXAM_TYPES = [
  "오답유사",
  "과제오답유사",
  "오답프린트",
  "오답",
  "과제",
  "과제프린트",
  "미완료과제",
];

// exam_assignment.created_at 은 '출제(배정) 시각'이므로 제출 시각과 무관합니다.
// 몇 주 전에 배정된 N주차 평가를 오늘 제출해도 관제탑 대기열에 잡히도록 넉넉한 조회 범위를 둡니다.
export const PENDING_VERIFY_LOOKBACK_DAYS = 90;

export function pendingVerifyLookbackIso(): string {
  return new Date(Date.now() - PENDING_VERIFY_LOOKBACK_DAYS * 24 * 3600 * 1000).toISOString();
}

type ExamMasterLike = { exam_type?: string | null; title?: string | null; sub_title?: string | null } | null | undefined;

export function needsTeacherGradingVerification(master: ExamMasterLike | ExamMasterLike[]): boolean {
  const m = Array.isArray(master) ? master[0] : master;
  if (!m) return false;
  const eType = String(m.exam_type || "").trim();
  const title = String(m.title || "").trim();
  const sub = String(m.sub_title || "").trim();

  if (NON_VERIFY_EXAM_TYPES.includes(eType)) return false;
  if (title.includes("[통합]") || sub === "누적 오답 모음") return false;
  if (/오답\s*(프린트|클리닉)/.test(title)) return false;
  if (/미완료\s*(과제|프린트)/.test(title)) return false;
  return true;
}

export function isAwaitingTeacherVerification(
  status: string | null | undefined,
  master: ExamMasterLike | ExamMasterLike[]
): boolean {
  return String(status || "").trim() === "제출완료" && needsTeacherGradingVerification(master);
}
