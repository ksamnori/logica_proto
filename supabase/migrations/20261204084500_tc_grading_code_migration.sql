-- ============================================================================
-- TC('선생님과 고침') 채점 기호 신설 + is_completed 정규화 + 기존 TX 기록 일괄 TC 전환
-- ============================================================================

BEGIN;

ALTER TABLE public.master_grading_code
  ADD COLUMN IF NOT EXISTS is_completed boolean NOT NULL DEFAULT false;

INSERT INTO public.master_grading_code (code, description, is_correct, score_ratio, admission_ratio, is_completed)
VALUES ('TC', '선생님과 고침', false, 0.00, 0, true)
ON CONFLICT (code) DO UPDATE
SET
  description = EXCLUDED.description,
  is_correct = EXCLUDED.is_correct,
  score_ratio = EXCLUDED.score_ratio,
  admission_ratio = EXCLUDED.admission_ratio,
  is_completed = EXCLUDED.is_completed;

INSERT INTO public.master_grading_code (code, description, is_correct, score_ratio, admission_ratio, is_completed)
VALUES ('TX', '힌트 후 오답', false, 0.00, 0, false)
ON CONFLICT (code) DO UPDATE
SET
  description = '힌트 후 오답',
  is_correct = false,
  score_ratio = 0.00,
  admission_ratio = 0,
  is_completed = false;

UPDATE public.master_grading_code
SET is_completed = true
WHERE code IN ('O', 'RO', 'TO', 'TC', 'a', 'b', 'c');

UPDATE public.master_grading_code
SET is_completed = false
WHERE code NOT IN ('O', 'RO', 'TO', 'TC', 'a', 'b', 'c');

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_sa_realtime_calibrate_upd'
      AND tgrelid = 'public.student_answer'::regclass
  ) THEN
    EXECUTE 'ALTER TABLE public.student_answer DISABLE TRIGGER trg_sa_realtime_calibrate_upd';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_sha_realtime_calibrate_upd'
      AND tgrelid = 'public.student_homework_answer'::regclass
  ) THEN
    EXECUTE 'ALTER TABLE public.student_homework_answer DISABLE TRIGGER trg_sha_realtime_calibrate_upd';
  END IF;
END $$;

UPDATE public.student_answer
SET
  grading_code = 'TC',
  is_correct = false,
  earned_score = 0
WHERE grading_code = 'TX';

UPDATE public.student_homework_answer
SET
  grading_code = 'TC',
  is_correct = false,
  earned_score = 0
WHERE grading_code = 'TX';

UPDATE public.student_incorrect_record
SET
  status = 'TC',
  resolved_at = COALESCE(resolved_at, now())
WHERE status = 'TX';

UPDATE public.student_incorrect_record sir
SET
  status = 'TC',
  resolved_at = COALESCE(sir.resolved_at, now())
WHERE sir.resolved_at IS NULL
  AND (
    EXISTS (
      SELECT 1
      FROM public.student_homework_answer sha
      WHERE sha.student_id = sir.student_id
        AND sha.tq_id IS NOT NULL
        AND sir.tq_id IS NOT NULL
        AND sha.tq_id::text = sir.tq_id::text
        AND sha.grading_code = 'TC'
    )
    OR EXISTS (
      SELECT 1
      FROM public.student_answer sa
      WHERE sa.student_id = sir.student_id
        AND sa.question_id IS NOT NULL
        AND sir.question_id IS NOT NULL
        AND sa.question_id::text = sir.question_id::text
        AND sa.grading_code = 'TC'
    )
  );

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_sa_realtime_calibrate_upd'
      AND tgrelid = 'public.student_answer'::regclass
  ) THEN
    EXECUTE 'ALTER TABLE public.student_answer ENABLE TRIGGER trg_sa_realtime_calibrate_upd';
  END IF;

  IF EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgname = 'trg_sha_realtime_calibrate_upd'
      AND tgrelid = 'public.student_homework_answer'::regclass
  ) THEN
    EXECUTE 'ALTER TABLE public.student_homework_answer ENABLE TRIGGER trg_sha_realtime_calibrate_upd';
  END IF;
END $$;

WITH hw_ans_agg AS (
  SELECT
    sha.homework_id,
    sha.student_id,
    array_agg(DISTINCT sha.tq_id) FILTER (
      WHERE sha.tq_id IS NOT NULL AND sha.grading_code IN ('O', 'RO', 'TO', 'TC', 'a', 'b', 'c')
    ) AS done_tqs,
    array_agg(DISTINCT sha.tq_id) FILTER (
      WHERE sha.tq_id IS NOT NULL AND sha.grading_code IN ('X', 'TX', '☆', 'B', 'x', 'y', 'z', 'p', 'q')
    ) AS wrong_tqs,
    bool_or(sha.grading_code = 'TC') AS has_tc
  FROM public.student_homework_answer sha
  GROUP BY sha.homework_id, sha.student_id
)
UPDATE public.student_homework_result shr
SET
  completed_tq_ids = to_jsonb(COALESCE(agg.done_tqs, ARRAY[]::bigint[])),
  status = CASE
    WHEN COALESCE(array_length(agg.wrong_tqs, 1), 0) = 0
         AND COALESCE(array_length(agg.done_tqs, 1), 0) > 0
         AND jsonb_typeof(ha.target_questions::jsonb) = 'array'
         AND COALESCE(array_length(agg.done_tqs, 1), 0) >= jsonb_array_length(ha.target_questions::jsonb)
         AND shr.status NOT IN ('채점완료', '제출완료', '완료', '최종완료')
      THEN '채점완료'
    ELSE shr.status
  END
FROM hw_ans_agg agg
JOIN public.homework_assignment ha ON ha.homework_id = agg.homework_id
WHERE shr.homework_id = agg.homework_id
  AND shr.student_id = agg.student_id
  AND agg.has_tc = true;

WITH best_ans AS (
  SELECT DISTINCT ON (sa.exam_assignment_id, sa.question_id::text)
    sa.exam_assignment_id,
    sa.question_id::text AS qid,
    btrim(COALESCE(sa.grading_code, '')) AS code
  FROM public.student_answer sa
  WHERE sa.exam_assignment_id IS NOT NULL
    AND sa.question_id IS NOT NULL
  ORDER BY
    sa.exam_assignment_id,
    sa.question_id::text,
    COALESCE(sa.earned_score, 0) DESC,
    CASE WHEN btrim(COALESCE(sa.grading_code, '')) IN ('O', 'RO', 'TO', 'TC', 'a', 'b', 'c') THEN 1 ELSE 0 END DESC,
    COALESCE(sa.attempt_number, 0) DESC,
    sa.answer_id DESC
),
exam_progress AS (
  SELECT
    ea.assignment_id,
    COUNT(DISTINCT ei.question_id::text) AS item_cnt,
    COUNT(DISTINCT ba.qid) FILTER (WHERE ba.code IN ('O', 'RO', 'TO', 'TC', 'a', 'b', 'c')) AS done_cnt,
    COUNT(DISTINCT ba.qid) FILTER (WHERE ba.code NOT IN ('', 'O', 'RO', 'TO', 'TC', 'a', 'b', 'c')) AS inc_cnt
  FROM public.exam_assignment ea
  JOIN public.exam_item ei ON ei.exam_id = ea.exam_id
  LEFT JOIN best_ans ba
    ON ba.exam_assignment_id = ea.assignment_id
   AND ba.qid = ei.question_id::text
  WHERE ea.status = '채점확정'
  GROUP BY ea.assignment_id
)
UPDATE public.exam_assignment ea
SET status = '최종완료'
FROM exam_progress ep
WHERE ea.assignment_id = ep.assignment_id
  AND ep.item_cnt > 0
  AND ep.done_cnt >= ep.item_cnt
  AND ep.inc_cnt = 0;

COMMIT;
