// 최고관리자가 만든 문제지의 공개·수정 규칙 (서버와 화면이 같은 기준을 쓴다)

export const EXAM_READ_ONLY_MESSAGE =
  "최고관리자가 만든 문제지는 열람만 할 수 있습니다.\n(수정과 복제 후 수정은 최고관리자만 가능합니다.)";

export function isSuperAdminInstructor(row?: { role?: unknown; position?: unknown } | null): boolean {
  const role = String(row?.role || "").trim().toUpperCase();
  const pos = String(row?.position || "");
  return role !== "TEACHER" && (role === "SUPER_ADMIN" || pos.includes("최고관리자") || pos.includes("대장"));
}

type ExamLike = { exam_type?: unknown; title?: unknown };

/** 특정 학생용 프린트(오답·유사·미완료 과제, "[학생] 과제")는 선생님들이 계속 다뤄야 하므로 규칙에서 제외 */
export function isPersonalPrintExam(exam?: ExamLike | null): boolean {
  const type = String(exam?.exam_type || "").normalize("NFC");
  const title = String(exam?.title || "").normalize("NFC").trim();
  if (/오답|유사|미완료|클리닉/.test(type)) return true;
  return type.includes("과제") && /^\[[^\]]+\]/.test(title);
}

/** 다른 지점 목록에도 보여줄 수 있는지. "[학생이름] …" 제목은 이름이 새어 나가지 않게 제외 */
export function canShareAcrossTenants(exam?: ExamLike | null): boolean {
  if (isPersonalPrintExam(exam)) return false;
  const title = String(exam?.title || "").normalize("NFC").trim();
  return !/^\[(?!초안\])[^\]]+\]/.test(title);
}
