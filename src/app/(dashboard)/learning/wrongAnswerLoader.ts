// src/app/(dashboard)/learning/wrongAnswerLoader.ts
import { supabase } from '@/lib/supabase';
import { shouldPreferAnswerCandidate } from '@/lib/gradingCodes';
import {
  isConfidentialExamText,
  isConfidentialIncorrectRecord,
  isConfidentialQuestionObj,
} from '@/lib/confidentialExamGuard';
import {
  buildWrongAnswerItems,
  gradeOfAnswer,
  type TextbookGradeSymbol,
  type WrongAnswerItem,
} from './wrongAnswerItems';

export interface WorksheetAnswerItem {
  /** 타임라인 항목 id (예: exam_123, hw_45) */
  blockId: string;
  questionId: string;
  grade: TextbookGradeSymbol;
}

const unwrap = (v: any) => (Array.isArray(v) ? v[0] : v);

const fetchAllPaged = async (buildQuery: () => any, pageSize = 1000): Promise<any[]> => {
  const rows: any[] = [];
  for (let from = 0; ; from += pageSize) {
    const { data, error } = await buildQuery().range(from, from + pageSize - 1);
    if (error) throw error;
    rows.push(...(data || []));
    if (!data || data.length < pageSize) return rows;
  }
};

const fetchInChunks = async (ids: any[], buildQuery: (chunk: any[]) => any): Promise<any[]> => {
  const chunks: any[][] = [];
  for (let i = 0; i < ids.length; i += 300) chunks.push(ids.slice(i, i + 300));
  const results = await Promise.all(chunks.map(c => buildQuery(c)));
  return results.flatMap((r: any) => {
    if (r.error) throw r.error;
    return r.data || [];
  });
};

const fetchQidByTqId = async (tqIds: any[]): Promise<Map<number, string>> => {
  const ids = Array.from(new Set(tqIds.map(Number).filter(n => !isNaN(n) && n > 0)));
  const rows = await fetchInChunks(ids, chunk =>
    supabase.from('textbook_question').select('tq_id, question_id').in('tq_id', chunk)
  );
  return new Map(rows.filter(t => t.question_id).map(t => [Number(t.tq_id), String(t.question_id).trim()]));
};

/** 유형별·기간별 탭: 학생의 모든 문항을 현재 채점 상태와 함께 불러옵니다. */
export const loadStudentWrongAnswerItems = async (studentId: string): Promise<WrongAnswerItem[]> => {
  const completedCodes = ['TO', 'RO', 'TC'];
  const [records, examAnswers, hwAnswers] = await Promise.all([
    fetchAllPaged(() =>
      supabase
        .from('student_incorrect_record')
        .select('record_id, question_id, tq_id, status, resolved_at, created_at, source_type')
        .eq('student_id', studentId)
        .order('record_id', { ascending: true })
    ),
    fetchAllPaged(() =>
      supabase
        .from('student_answer')
        .select('answer_id, question_id, grading_code, exam_assignment(created_at, exam_master(exam_type, title))')
        .eq('student_id', studentId)
        .in('grading_code', completedCodes)
        .order('answer_id', { ascending: true })
    ),
    fetchAllPaged(() =>
      supabase
        .from('student_homework_answer')
        .select('hw_answer_id, tq_id, grading_code, homework_assignment(created_at)')
        .eq('student_id', studentId)
        .in('grading_code', completedCodes)
        .order('hw_answer_id', { ascending: true })
    ),
  ]);

  const qidByTqId = await fetchQidByTqId(
    [...records.filter(r => !r.question_id), ...hwAnswers].map(r => r.tq_id).filter(Boolean)
  );

  const safeRecords = records
    .filter(r => !isConfidentialIncorrectRecord(r))
    .map(r => ({ ...r, question_id: r.question_id || qidByTqId.get(Number(r.tq_id)) }));

  const completedAnswers = [
    ...examAnswers
      .filter(a => {
        const master = unwrap(unwrap(a.exam_assignment)?.exam_master);
        return !isConfidentialExamText(master?.exam_type) && !isConfidentialExamText(master?.title);
      })
      .map(a => ({
        questionId: String(a.question_id || '').trim(),
        gradingCode: a.grading_code,
        date: String(unwrap(a.exam_assignment)?.created_at || ''),
      })),
    ...hwAnswers.map(a => ({
      questionId: qidByTqId.get(Number(a.tq_id)) || '',
      gradingCode: a.grading_code,
      date: String(unwrap(a.homework_assignment)?.created_at || ''),
    })),
  ];

  const allQids = Array.from(
    new Set(
      [...safeRecords.map(r => String(r.question_id || '').trim()), ...completedAnswers.map(a => a.questionId)].filter(Boolean)
    )
  );
  const questionRows = await fetchInChunks(allQids, chunk =>
    supabase
      .from('question_db')
      .select('question_id, taxonomy_id, sub_taxonomy_id, source_book_name, book_name, pdf_source')
      .in('question_id', chunk)
  );
  const taxonomyByQid = new Map<string, string>();
  const confidentialQids = new Set<string>();
  questionRows.forEach(q => {
    const qid = String(q.question_id).trim();
    if (isConfidentialQuestionObj(q)) confidentialQids.add(qid);
    taxonomyByQid.set(qid, String(q.taxonomy_id || q.sub_taxonomy_id || '').trim());
  });

  return buildWrongAnswerItems(safeRecords, completedAnswers, taxonomyByQid).filter(
    i => !confidentialQids.has(i.questionId)
  );
};

/** 학습지별 탭: 선택한 학습지·과제에 채점된 결과를 불러옵니다. */
export const loadWorksheetAnswerItems = async (
  studentId: string,
  blocks: { id: string; type: string; realId: any }[]
): Promise<WorksheetAnswerItem[]> => {
  const examTypes = ['exam', 'quarterly', 'hw_exam', 'print', 'similar', 'overdue'];
  const examBlocks = blocks.filter(b => examTypes.includes(b.type));
  const hwBlocks = blocks.filter(b => !examTypes.includes(b.type) && b.type.includes('hw'));

  const loadBlock = async (block: { id: string; realId: any }, isHomework: boolean) => {
    const rows = await fetchAllPaged(() =>
      isHomework
        ? supabase
            .from('student_homework_answer')
            .select('hw_answer_id, tq_id, grading_code, earned_score, is_correct')
            .eq('homework_id', block.realId)
            .eq('student_id', studentId)
            .order('hw_answer_id', { ascending: true })
        : supabase
            .from('student_answer')
            .select('answer_id, question_id, grading_code, earned_score, is_correct')
            .eq('exam_assignment_id', block.realId)
            .order('answer_id', { ascending: true })
    );
    // 1차 오답과 재도전 결과가 함께 있으면 타임라인 집계와 같은 기준으로 하나만 채택
    const best = new Map<string, any>();
    rows.forEach(r => {
      const key = String((isHomework ? r.tq_id : r.question_id) || '').trim();
      if (key && shouldPreferAnswerCandidate(best.get(key), r)) best.set(key, r);
    });
    return Array.from(best, ([key, row]) => ({ blockId: block.id, key, row, isHomework }));
  };

  const answers = (
    await Promise.all([...examBlocks.map(b => loadBlock(b, false)), ...hwBlocks.map(b => loadBlock(b, true))])
  ).flat();
  const qidByTqId = await fetchQidByTqId(answers.filter(a => a.isHomework).map(a => a.key));

  return answers.flatMap(a => {
    const questionId = a.isHomework ? qidByTqId.get(Number(a.key)) : a.key;
    const grade = gradeOfAnswer(a.row.grading_code);
    return questionId && grade ? [{ blockId: a.blockId, questionId, grade }] : [];
  });
};
