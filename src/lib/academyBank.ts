// src/lib/academyBank.ts
// 학원에서 만든 쌍둥이·유사·복제 문항은 모두 '문제은행 (학원)' 묶음에 저장합니다.
// (본사 대량 생성분은 '문제은행 (파생)'에 그대로 둡니다)
//  - 원래 어느 교재의 문항으로 만들었는지 : raw_source_tags.generated_from.book_name
//  - 시험용으로 만든 문항의 시험 이름     : raw_source_tags.exam_purpose (예: 주간테스트)
//    시험용 문항은 일반 출제 목록·전자칠판 추천에 나오지 않아야 하므로 반드시 남긴다.

export const ACADEMY_BANK_BOOK_NAME = "문제은행 (학원)";

const EXAM_NAME_RE = /(?:주간|중간|분기|단원|월간|기말)\s*(?:테스트|평가)/;

const clean = (v: unknown) => String(v ?? "").normalize("NFC").trim();

export const isAcademyBankBookName = (name: unknown): boolean =>
  clean(name).replace(/\s+/g, "") === ACADEMY_BANK_BOOK_NAME.replace(/\s+/g, "");

/** 저장 대상으로 고른 이름이 시험 이름이면 그 이름, 아니면 null */
export const examPurposeFromName = (name: unknown): string | null => {
  const s = clean(name);
  return EXAM_NAME_RE.test(s) ? s : null;
};

export function academyTags(raw: unknown): Record<string, any> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) return raw as Record<string, any>;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  return {};
}

export const isAcademyBankRow = (q: any): boolean =>
  isAcademyBankBookName(q?.book_name) || isAcademyBankBookName(q?.source_book_name);

/** 학원 문항을 만든 원본 교재 이름 (학원 묶음이 아니면 빈 문자열) */
export const academyOriginBook = (q: any): string =>
  isAcademyBankRow(q) ? clean(academyTags(q?.raw_source_tags).generated_from?.book_name) : "";

/** 새로 만든 복제 문항 행을 '문제은행 (학원)' 소속으로 바꾼다 */
export function assignToAcademyBank<T extends Record<string, any>>(row: T, requestedBook: unknown): T {
  const purpose = examPurposeFromName(requestedBook);
  return {
    ...row,
    book_name: ACADEMY_BANK_BOOK_NAME,
    source_book_name: ACADEMY_BANK_BOOK_NAME,
    ...(purpose
      ? {
          // 전자칠판은 pdf_source 의 시험 이름을 보고 시험 문항을 추천에서 제외한다
          pdf_source: purpose,
          raw_source_tags: { ...academyTags(row.raw_source_tags), exam_purpose: purpose },
        }
      : {}),
  };
}
