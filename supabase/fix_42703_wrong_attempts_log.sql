-- ============================================================================
-- LOGICA 42703 (column wrong_attempts_log does not exist) 긴급 핫픽스 SQL
-- Supabase Dashboard -> SQL Editor 에 붙여넣기 후 Run 실행 (약 0.1초 내 즉시 완료)
--
-- [해결 내역]
-- 1) public.student_answer 및 public.student_homework_answer 테이블에
--    wrong_attempts_log jsonb 컬럼 보장 (메타데이터 전용 즉시 추가, 테이블 락 없음)
-- 2) 실시간 보정 트리거 9종(sa / sha / sir 의 ins·upd·del) 전체 본문을
--    BEGIN ... EXCEPTION WHEN OTHERS 블록으로 감싸, 향후 어떠한 통계/스키마 예외가
--    발생하더라도 학생 답안 제출 및 선생님 채점 저장(INSERT/UPDATE/DELETE)은
--    절대 롤백되지 않도록 완벽 격리
-- 3) PostgREST 스키마 캐시 즉시 리로드 (NOTIFY pgrst, 'reload schema')
-- ============================================================================

-- 1. 누락 컬럼 보장 (nullable jsonb 추가는 PostgreSQL 카탈로그 메타데이터 작업으로 즉시 완료됨)
ALTER TABLE public.student_answer
  ADD COLUMN IF NOT EXISTS wrong_attempts_log jsonb;

ALTER TABLE public.student_homework_answer
  ADD COLUMN IF NOT EXISTS wrong_attempts_log jsonb;

-- 2. 실시간 자동 보정 트리거 함수 9종: 전체 본문 예외 격리 + 800ms lock_timeout 보호막
CREATE OR REPLACE FUNCTION public.trg_fn_sa_realtime_calibrate_ins()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t1$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    SELECT
      array_agg(DISTINCT nr.student_id::text) FILTER (WHERE nr.student_id IS NOT NULL),
      array_agg(DISTINCT btrim(nr.question_id::text)) FILTER (WHERE nr.question_id IS NOT NULL AND btrim(nr.question_id::text) <> '')
    INTO v_sids, v_qids
    FROM new_rows nr
    WHERE public.qcal_has_grade(nr.grading_code, nr.is_correct);

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sa_ins skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t1$;

CREATE OR REPLACE FUNCTION public.trg_fn_sa_realtime_calibrate_upd()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t2$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    WITH meaningful_diff AS (
      SELECT
        nr.student_id::text AS new_sid,
        orw.student_id::text AS old_sid,
        btrim(nr.question_id::text) AS new_qid,
        btrim(orw.question_id::text) AS old_qid
      FROM new_rows nr
      JOIN old_rows orw ON orw.answer_id = nr.answer_id
      WHERE nr.grading_code IS DISTINCT FROM orw.grading_code
         OR nr.is_correct IS DISTINCT FROM orw.is_correct
         OR nr.question_id IS DISTINCT FROM orw.question_id
         OR nr.student_id IS DISTINCT FROM orw.student_id
         OR to_jsonb(nr.wrong_attempts_log) IS DISTINCT FROM to_jsonb(orw.wrong_attempts_log)
    ),
    changed AS (
      SELECT new_sid AS sid, new_qid AS qid FROM meaningful_diff
      UNION
      SELECT old_sid AS sid, old_qid AS qid FROM meaningful_diff
    )
    SELECT
      array_agg(DISTINCT sid) FILTER (WHERE sid IS NOT NULL AND sid <> ''),
      array_agg(DISTINCT qid) FILTER (WHERE qid IS NOT NULL AND qid <> '')
    INTO v_sids, v_qids
    FROM changed;

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sa_upd skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t2$;

CREATE OR REPLACE FUNCTION public.trg_fn_sa_realtime_calibrate_del()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t3$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    SELECT
      array_agg(DISTINCT orw.student_id::text) FILTER (WHERE orw.student_id IS NOT NULL),
      array_agg(DISTINCT btrim(orw.question_id::text)) FILTER (WHERE orw.question_id IS NOT NULL AND btrim(orw.question_id::text) <> '')
    INTO v_sids, v_qids
    FROM old_rows orw
    WHERE public.qcal_has_grade(orw.grading_code, orw.is_correct);

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sa_del skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t3$;

CREATE OR REPLACE FUNCTION public.trg_fn_sha_realtime_calibrate_ins()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t4$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    SELECT
      array_agg(DISTINCT nr.student_id::text) FILTER (WHERE nr.student_id IS NOT NULL),
      array_agg(
        DISTINCT btrim(
          coalesce(
            NULLIF(btrim(nr.question_id::text), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
          )
        )
      ) FILTER (
        WHERE coalesce(
          NULLIF(btrim(nr.question_id::text), ''),
          NULLIF(btrim(tq.question_id::text), ''),
          NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
        ) IS NOT NULL
      )
    INTO v_sids, v_qids
    FROM new_rows nr
    LEFT JOIN public.textbook_question tq
      ON (nr.question_id IS NULL OR btrim(nr.question_id::text) = '') AND nr.tq_id IS NOT NULL AND tq.tq_id = nr.tq_id
    WHERE public.qcal_has_grade(nr.grading_code, nr.is_correct);

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sha_ins skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t4$;

CREATE OR REPLACE FUNCTION public.trg_fn_sha_realtime_calibrate_upd()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t5$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    WITH meaningful_diff AS (
      SELECT
        nr.student_id::text AS new_sid,
        orw.student_id::text AS old_sid,
        nr.question_id::text AS new_qid,
        orw.question_id::text AS old_qid,
        nr.tq_id AS new_tqid,
        orw.tq_id AS old_tqid
      FROM new_rows nr
      JOIN old_rows orw ON orw.hw_answer_id = nr.hw_answer_id
      WHERE nr.grading_code IS DISTINCT FROM orw.grading_code
         OR nr.is_correct IS DISTINCT FROM orw.is_correct
         OR nr.question_id IS DISTINCT FROM orw.question_id
         OR nr.tq_id IS DISTINCT FROM orw.tq_id
         OR nr.student_id IS DISTINCT FROM orw.student_id
         OR to_jsonb(nr.wrong_attempts_log) IS DISTINCT FROM to_jsonb(orw.wrong_attempts_log)
    ),
    raw_changed AS (
      SELECT new_sid AS sid, new_qid AS raw_qid, new_tqid AS tq_id FROM meaningful_diff
      UNION
      SELECT old_sid AS sid, old_qid AS raw_qid, old_tqid AS tq_id FROM meaningful_diff
    )
    SELECT
      array_agg(DISTINCT rc.sid) FILTER (WHERE rc.sid IS NOT NULL AND rc.sid <> ''),
      array_agg(
        DISTINCT btrim(
          coalesce(
            NULLIF(btrim(rc.raw_qid), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
          )
        )
      ) FILTER (
        WHERE coalesce(
          NULLIF(btrim(rc.raw_qid), ''),
          NULLIF(btrim(tq.question_id::text), ''),
          NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
        ) IS NOT NULL
      )
    INTO v_sids, v_qids
    FROM raw_changed rc
    LEFT JOIN public.textbook_question tq
      ON (rc.raw_qid IS NULL OR btrim(rc.raw_qid) = '') AND rc.tq_id IS NOT NULL AND tq.tq_id = rc.tq_id;

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sha_upd skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t5$;

CREATE OR REPLACE FUNCTION public.trg_fn_sha_realtime_calibrate_del()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t6$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    SELECT
      array_agg(DISTINCT orw.student_id::text) FILTER (WHERE orw.student_id IS NOT NULL),
      array_agg(
        DISTINCT btrim(
          coalesce(
            NULLIF(btrim(orw.question_id::text), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
          )
        )
      ) FILTER (
        WHERE coalesce(
          NULLIF(btrim(orw.question_id::text), ''),
          NULLIF(btrim(tq.question_id::text), ''),
          NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
        ) IS NOT NULL
      )
    INTO v_sids, v_qids
    FROM old_rows orw
    LEFT JOIN public.textbook_question tq
      ON (orw.question_id IS NULL OR btrim(orw.question_id::text) = '') AND orw.tq_id IS NOT NULL AND tq.tq_id = orw.tq_id
    WHERE public.qcal_has_grade(orw.grading_code, orw.is_correct);

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sha_del skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t6$;

CREATE OR REPLACE FUNCTION public.trg_fn_sir_realtime_calibrate_ins()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t7$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    SELECT
      array_agg(DISTINCT nr.student_id::text) FILTER (WHERE nr.student_id IS NOT NULL),
      array_agg(
        DISTINCT btrim(
          coalesce(
            NULLIF(btrim(nr.question_id::text), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
            CASE WHEN nr.tq_id::text ~ '-' THEN btrim(nr.tq_id::text) ELSE NULL END
          )
        )
      ) FILTER (
        WHERE coalesce(
          NULLIF(btrim(nr.question_id::text), ''),
          NULLIF(btrim(tq.question_id::text), ''),
          NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
          CASE WHEN nr.tq_id::text ~ '-' THEN btrim(nr.tq_id::text) ELSE NULL END
        ) IS NOT NULL
      )
    INTO v_sids, v_qids
    FROM new_rows nr
    LEFT JOIN public.textbook_question tq
      ON (nr.question_id IS NULL OR btrim(nr.question_id::text) = '')
     AND nr.tq_id IS NOT NULL AND nr.tq_id::text !~ '-' AND tq.tq_id::text = nr.tq_id::text
    WHERE NOT public.qcal_is_confidential_text(nr.source_type);

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sir_ins skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t7$;

CREATE OR REPLACE FUNCTION public.trg_fn_sir_realtime_calibrate_upd()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t8$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    WITH meaningful_diff AS (
      SELECT
        nr.student_id::text AS new_sid,
        orw.student_id::text AS old_sid,
        nr.question_id::text AS new_qid,
        orw.question_id::text AS old_qid,
        nr.tq_id::text AS new_tqid,
        orw.tq_id::text AS old_tqid
      FROM new_rows nr
      JOIN old_rows orw ON orw.record_id = nr.record_id
      WHERE nr.question_id IS DISTINCT FROM orw.question_id
         OR nr.tq_id IS DISTINCT FROM orw.tq_id
         OR nr.student_id IS DISTINCT FROM orw.student_id
         OR nr.source_type IS DISTINCT FROM orw.source_type
    ),
    raw_changed AS (
      SELECT new_sid AS sid, new_qid AS raw_qid, new_tqid AS raw_tqid FROM meaningful_diff
      UNION
      SELECT old_sid AS sid, old_qid AS raw_qid, old_tqid AS raw_tqid FROM meaningful_diff
    )
    SELECT
      array_agg(DISTINCT rc.sid) FILTER (WHERE rc.sid IS NOT NULL AND rc.sid <> ''),
      array_agg(
        DISTINCT btrim(
          coalesce(
            NULLIF(btrim(rc.raw_qid), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
            CASE WHEN rc.raw_tqid ~ '-' THEN btrim(rc.raw_tqid) ELSE NULL END
          )
        )
      ) FILTER (
        WHERE coalesce(
          NULLIF(rc.raw_qid, ''),
          NULLIF(btrim(tq.question_id::text), ''),
          NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
          CASE WHEN rc.raw_tqid ~ '-' THEN btrim(rc.raw_tqid) ELSE NULL END
        ) IS NOT NULL
      )
    INTO v_sids, v_qids
    FROM raw_changed rc
    LEFT JOIN public.textbook_question tq
      ON (rc.raw_qid IS NULL OR btrim(rc.raw_qid) = '')
     AND rc.raw_tqid IS NOT NULL AND rc.raw_tqid !~ '-' AND tq.tq_id::text = rc.raw_tqid;

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sir_upd skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t8$;

CREATE OR REPLACE FUNCTION public.trg_fn_sir_realtime_calibrate_del()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $qcal_t9$
DECLARE
  v_sids text[];
  v_qids text[];
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  IF pg_trigger_depth() > 1 THEN RETURN NULL; END IF;

  BEGIN
    SELECT
      array_agg(DISTINCT orw.student_id::text) FILTER (WHERE orw.student_id IS NOT NULL),
      array_agg(
        DISTINCT btrim(
          coalesce(
            NULLIF(btrim(orw.question_id::text), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
            CASE WHEN orw.tq_id::text ~ '-' THEN btrim(orw.tq_id::text) ELSE NULL END
          )
        )
      ) FILTER (
        WHERE coalesce(
          NULLIF(btrim(orw.question_id::text), ''),
          NULLIF(btrim(tq.question_id::text), ''),
          NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
          CASE WHEN orw.tq_id::text ~ '-' THEN btrim(orw.tq_id::text) ELSE NULL END
        ) IS NOT NULL
      )
    INTO v_sids, v_qids
    FROM old_rows orw
    LEFT JOIN public.textbook_question tq
      ON (orw.question_id IS NULL OR btrim(orw.question_id::text) = '')
     AND orw.tq_id IS NOT NULL AND orw.tq_id::text !~ '-' AND tq.tq_id::text = orw.tq_id::text
    WHERE NOT public.qcal_is_confidential_text(orw.source_type);

    IF coalesce(array_length(v_sids, 1), 0) = 0 AND coalesce(array_length(v_qids, 1), 0) = 0 THEN
      RETURN NULL;
    END IF;

    PERFORM set_config('lock_timeout', '800ms', true);
    IF coalesce(array_length(v_sids, 1), 0) > 0 THEN PERFORM public.refresh_student_ability_stats(v_sids); END IF;
    IF coalesce(array_length(v_qids, 1), 0) > 0 THEN PERFORM public.recalibrate_questions_by_ids(v_qids); END IF;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING '[qcal sir_del skipped] %', SQLERRM;
  END;

  RETURN NULL;
END;
$qcal_t9$;

-- 3. PostgREST 스키마 캐시 즉시 갱신 (API SELECT 시 student_answer.wrong_attempts_log 즉시 인식)
NOTIFY pgrst, 'reload schema';
