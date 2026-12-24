// src/app/(dashboard)/learning/wrongAnswerItems.ts
// 맞춤 오답 출제: 학습지별·유형별·기간별 탭이 함께 쓰는 '문항별 채점 결과' 계산

export type TextbookGradeSymbol = 'X' | 'TO' | 'TX' | 'TC' | 'RO' | '☆' | 'B';
export type CheckedGradeCodes = Record<TextbookGradeSymbol, boolean>;

/** 아직 해결되지 않은 오답만 켠 기본값 (채점 유형 선택이 없던 때와 같은 범위) */
export const DEFAULT_WRONG_GRADE_CODES: CheckedGradeCodes = {
  X: true,
  TO: false,
  TX: true,
  TC: false,
  RO: false,
  '☆': true,
  B: true,
};

export interface WrongAnswerItem {
  questionId: string;
  grade: TextbookGradeSymbol;
  taxonomyId: string;
  /** 기간 조회 기준 시각 (오답 기록 생성일, 기록이 없으면 배부일) */
  date: string;
}

export const normalizeTextbookGradeCode = (rawCode: any, rawInput?: any): TextbookGradeSymbol | 'O' | null => {
  const raw = String(rawCode ?? '').trim();
  // 서술형 세부 정답 코드(a, b, c)는 대문자 B(빈칸)와 다른 기호이므로 먼저 구분
  if (raw === 'a' || raw === 'b' || raw === 'c') return 'O';
  const upper = raw.toUpperCase();
  if (upper === 'O') return 'O';
  if (upper === 'X') return 'X';
  if (upper === 'TO') return 'TO';
  if (upper === 'TX') return 'TX';
  if (upper === 'TC') return 'TC';
  if (upper === 'RO') return 'RO';
  if (raw === '☆' || raw === '★' || upper === 'STAR' || raw === '별') return '☆';
  if (upper === 'B' || upper === 'BLANK' || raw === '빈칸') return 'B';
  if (!raw && String(rawInput ?? '').trim() === '미입력') return 'B';
  return null;
};

/** 답안 행의 채점 기호. 서술형 세부 오답(x, y, z, p, q)은 X로 봅니다. */
export const gradeOfAnswer = (rawCode: any): TextbookGradeSymbol | null => {
  if (['y', 'z', 'p', 'q'].includes(String(rawCode ?? '').trim())) return 'X';
  const grade = normalizeTextbookGradeCode(rawCode);
  return grade === 'O' ? null : grade;
};

/** 오답 기록의 현재 상태. 'O'는 채점 정정으로 정답 처리된 기록이므로 출제 대상이 아닙니다. */
export const gradeOfIncorrectRecord = (record: {
  status?: any;
  resolved_at?: any;
}): TextbookGradeSymbol | null => {
  const grade = normalizeTextbookGradeCode(record.status);
  if (grade === 'O') return null;
  if (grade === 'RO' || grade === 'TO' || grade === 'TC') return grade;
  if (record.resolved_at) return 'RO';
  return grade || 'X';
};

export interface CompletedAnswerRow {
  questionId: string;
  gradingCode: any;
  date: string;
}

/**
 * 오답 기록을 기준으로 문항별 상태를 만들고,
 * 오답 기록 없이 답안에만 남은 TO/RO/TC(예: 힌트를 받고 첫 시도에 맞힌 문항)를 보충합니다.
 */
export const buildWrongAnswerItems = (
  records: { question_id?: any; status?: any; resolved_at?: any; created_at?: any }[],
  completedAnswers: CompletedAnswerRow[],
  taxonomyByQid: Map<string, string>
): WrongAnswerItem[] => {
  const items = new Map<string, WrongAnswerItem>();
  const recordedQids = new Set<string>();

  const add = (key: string, questionId: string, grade: TextbookGradeSymbol, date: any) =>
    items.set(key, {
      questionId,
      grade,
      taxonomyId: taxonomyByQid.get(questionId) || '',
      date: String(date || ''),
    });

  records.forEach((r, idx) => {
    const qid = String(r.question_id || '').trim();
    if (!qid) return;
    recordedQids.add(qid);
    const grade = gradeOfIncorrectRecord(r);
    if (grade) add(`record_${idx}`, qid, grade, r.created_at);
  });

  completedAnswers.forEach(a => {
    if (!a.questionId || recordedQids.has(a.questionId)) return;
    const grade = gradeOfAnswer(a.gradingCode);
    if (grade === 'TO' || grade === 'RO' || grade === 'TC') add(`answer_${a.questionId}`, a.questionId, grade, a.date);
  });

  return Array.from(items.values());
};

/** 선택한 분류(또는 그 상위 분류)에 속하는 문항인지 확인합니다. */
export const isInSelectedTaxonomy = (taxonomyId: string, selectedIds: Set<string>): boolean => {
  if (!taxonomyId) return false;
  const parts = taxonomyId.split('-');
  return parts.some((_, i) => selectedIds.has(parts.slice(0, i + 1).join('-')));
};

export const uniqueQuestionIds = (items: { questionId: string }[]): string[] =>
  Array.from(new Set(items.map(i => i.questionId)));

/** 채점 기호별 문항 수 (같은 문항은 한 번만) */
export const countByGrade = (items: { questionId: string; grade: TextbookGradeSymbol }[]) => {
  const counts: Record<TextbookGradeSymbol, number> = { X: 0, TO: 0, TX: 0, TC: 0, RO: 0, '☆': 0, B: 0 };
  const seen = new Set<string>();
  items.forEach(i => {
    const key = `${i.grade}_${i.questionId}`;
    if (seen.has(key)) return;
    seen.add(key);
    counts[i.grade] += 1;
  });
  return counts;
};
