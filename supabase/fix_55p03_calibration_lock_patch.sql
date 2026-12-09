-- ============================================================================
-- LOGICA 채점·조회 55P03 (lock_not_available / 8초 타임아웃) 무중단 근본 해결 패치 SQL (V2)
-- Supabase Dashboard -> SQL Editor 에 전체 붙여넣기 후 Run 실행 (수업 중 실행해도 무락·무중단)
--
-- [핵심 개선 사항]
-- 1) 무락(Zero-AccessExclusiveLock) 스키마·인덱스·트리거 점검:
--    이미 존재하는 컬럼/인덱스/트리거에 대해 불필요한 ALTER TABLE, DROP TRIGGER 를 실행하지 않아
--    수업 중 실행해도 일반 SELECT/PATCH 쿼리가 BIND 단계에서 55P03으로 막히지 않습니다.
-- 2) PL/pgSQL Generic Plan 풀스캔 함정 완전 제거 + student((student_id::text)) 인덱스 추가:
--    refresh_student_ability_stats 내부의 `p_student_ids IS NULL OR ...` 조건을 단건 경로와
--    일괄 경로 2개의 독립 SQL로 완전 분리하여, 커넥션 풀 재사용(5회 이상 호출) 이후에도
--    전체 테이블 풀스캔으로 전환되지 않고 항상 수 ms 내 인덱스 스캔만 수행합니다.
-- 3) 학생·문항 단위 무대기 트랜잭션 Advisory Lock (pg_try_advisory_xact_lock):
--    동일 학생이나 동일 문항에 대해 동시 보정이 겹칠 경우 행/인덱스 락을 기다리지 않고
--    0ms 만에 즉시 스킵하여 student_ability_stat / question_db 락 대기를 원천 차단합니다.
-- 4) RPC 함수 자체 800ms lock_timeout + 예외 격리 및 트리거 감지 헬퍼 RPC 추가:
--    트리거뿐만 아니라 PostgREST RPC 직접 호출 시에도 55P03 에러가 전파되지 않으며,
--    웹 서버가 qcal_are_triggers_installed() 로 DB 트리거 활성 여부를 감지해 중복 RPC 호출을 생략합니다.
-- ============================================================================

-- 1. 무락(Zero-DDL-Lock) 누락 컬럼 및 표현식 인덱스 보강
DO $qcal_ddl$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'student_answer' AND column_name = 'wrong_attempts_log'
  ) THEN
    ALTER TABLE public.student_answer ADD COLUMN IF NOT EXISTS wrong_attempts_log jsonb;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'student_homework_answer' AND column_name = 'wrong_attempts_log'
  ) THEN
    ALTER TABLE public.student_homework_answer ADD COLUMN IF NOT EXISTS wrong_attempts_log jsonb;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'question_db' AND column_name = 'ai_solving_probability'
  ) THEN
    ALTER TABLE public.question_db ADD COLUMN IF NOT EXISTS ai_solving_probability integer;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'question_db' AND column_name = 'ai_difficulty'
  ) THEN
    ALTER TABLE public.question_db ADD COLUMN IF NOT EXISTS ai_difficulty text;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'question_db' AND column_name = 'calibrated_sample_count'
  ) THEN
    ALTER TABLE public.question_db ADD COLUMN IF NOT EXISTS calibrated_sample_count integer NOT NULL DEFAULT 0;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'question_db' AND column_name = 'calibrated_at'
  ) THEN
    ALTER TABLE public.question_db ADD COLUMN IF NOT EXISTS calibrated_at timestamptz;
  END IF;

  IF to_regclass('public.idx_qcal_student_id_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_student_id_txt
      ON public.student ((student_id::text));
  END IF;

  IF to_regclass('public.idx_qcal_question_db_qid_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_question_db_qid_txt
      ON public.question_db ((question_id::text));
  END IF;

  IF to_regclass('public.idx_qcal_tq_qid_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_tq_qid_txt
      ON public.textbook_question ((question_id::text))
      WHERE question_id IS NOT NULL;
  END IF;

  IF to_regclass('public.idx_qcal_tq_rawmeta_qid') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_tq_rawmeta_qid
      ON public.textbook_question ((raw_metadata->>'question_id'))
      WHERE question_id IS NULL AND raw_metadata IS NOT NULL;
  END IF;

  IF to_regclass('public.idx_qcal_exam_item_qid_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_exam_item_qid_txt
      ON public.exam_item ((question_id::text))
      WHERE question_id IS NOT NULL;
  END IF;

  IF to_regclass('public.idx_qcal_sa_qid_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_sa_qid_txt
      ON public.student_answer ((question_id::text));
  END IF;

  IF to_regclass('public.idx_qcal_sa_student_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_sa_student_txt
      ON public.student_answer ((student_id::text));
  END IF;

  IF to_regclass('public.idx_qcal_sha_qid_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_sha_qid_txt
      ON public.student_homework_answer ((question_id::text))
      WHERE question_id IS NOT NULL;
  END IF;

  IF to_regclass('public.idx_qcal_sha_tqid') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_sha_tqid
      ON public.student_homework_answer (tq_id)
      WHERE tq_id IS NOT NULL;
  END IF;

  IF to_regclass('public.idx_qcal_sha_student_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_sha_student_txt
      ON public.student_homework_answer ((student_id::text));
  END IF;

  IF to_regclass('public.idx_qcal_sir_qid_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_sir_qid_txt
      ON public.student_incorrect_record ((question_id::text))
      WHERE question_id IS NOT NULL;
  END IF;

  IF to_regclass('public.idx_qcal_sir_tqid_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_sir_tqid_txt
      ON public.student_incorrect_record ((tq_id::text))
      WHERE tq_id IS NOT NULL;
  END IF;

  IF to_regclass('public.idx_qcal_sir_student_txt') IS NULL THEN
    CREATE INDEX IF NOT EXISTS idx_qcal_sir_student_txt
      ON public.student_incorrect_record ((student_id::text));
  END IF;
END;
$qcal_ddl$;

-- 2. 웹 서버 중복 RPC 방지용 DB 실시간 트리거 활성 확인 헬퍼 RPC
CREATE OR REPLACE FUNCTION public.qcal_are_triggers_installed()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $qcal_trg_chk$
  SELECT EXISTS (
    SELECT 1
    FROM pg_trigger t
    JOIN pg_class c ON c.oid = t.tgrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname = 'student_answer'
      AND t.tgname = 'trg_sa_realtime_calibrate_upd'
      AND NOT t.tgisinternal
      AND t.tgenabled <> 'D'
  );
$qcal_trg_chk$;

GRANT EXECUTE ON FUNCTION public.qcal_are_triggers_installed() TO authenticated, service_role;

-- 3. 학생 실력(Theta) 갱신 함수 (쿼리 플랜 완전 분리 + 무대기 Advisory Lock + 자체 800ms 타임아웃 격리)
CREATE OR REPLACE FUNCTION public.refresh_student_ability_stats(p_student_ids text[] DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $qcal_stu$
DECLARE
  v_clean_sids text[];
  v_locked_sids text[];
  v_sid text;
  v_upserted integer := 0;
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  -- [경로 A] 특정 학생 단건/소수 실시간 갱신 (Generic Plan 풀스캔 원천 차단용 전용 쿼리)
  IF p_student_ids IS NOT NULL THEN
    SELECT coalesce(array_agg(DISTINCT btrim(x) ORDER BY btrim(x)), ARRAY[]::text[])
    INTO v_clean_sids
    FROM unnest(p_student_ids) AS x
    WHERE x IS NOT NULL AND btrim(x) <> '';

    IF coalesce(array_length(v_clean_sids, 1), 0) = 0 THEN
      RETURN 0;
    END IF;

    -- 학생별 무대기 Advisory Lock: 이미 다른 트랜잭션이 같은 학생 통계를 갱신 중이면 0ms 즉시 스킵
    IF array_length(v_clean_sids, 1) <= 64 THEN
      v_locked_sids := ARRAY[]::text[];
      FOREACH v_sid IN ARRAY v_clean_sids LOOP
        IF pg_try_advisory_xact_lock(2147410001, hashtext(v_sid)) THEN
          v_locked_sids := array_append(v_locked_sids, v_sid);
        END IF;
      END LOOP;

      IF coalesce(array_length(v_locked_sids, 1), 0) = 0 THEN
        RETURN 0;
      END IF;
    ELSE
      IF NOT pg_try_advisory_xact_lock(2147410000, 1) THEN
        RETURN 0;
      END IF;
      v_locked_sids := v_clean_sids;
    END IF;

    BEGIN
      PERFORM set_config('lock_timeout', '800ms', true);

      WITH target_students AS (
        SELECT s.student_id::text AS student_id_txt
        FROM public.student s
        WHERE s.student_id::text = ANY(v_locked_sids)
          AND regexp_replace(coalesce(s.name, ''), '\s+', '', 'g') !~ '(테스트|선생님)'
      ),
      raw_obs AS (
        SELECT
          sa.student_id::text AS sid,
          btrim(sa.question_id::text) AS qid,
          public.qcal_first_try_score(sa.grading_code, sa.is_correct, to_jsonb(sa.wrong_attempts_log)) AS score
        FROM public.student_answer sa
        JOIN target_students ts ON sa.student_id::text = ts.student_id_txt
        LEFT JOIN public.exam_assignment ea ON ea.assignment_id = sa.exam_assignment_id
        LEFT JOIN public.exam_master em ON em.exam_id = ea.exam_id
        WHERE sa.student_id::text = ANY(v_locked_sids)
          AND sa.question_id IS NOT NULL
          AND public.qcal_has_grade(sa.grading_code, sa.is_correct)
          AND (ea.assignment_id IS NULL OR ea.admission_session_id IS NULL)
          AND NOT public.qcal_is_confidential_text(em.exam_type)
          AND NOT public.qcal_is_confidential_text(em.title)
          AND NOT public.qcal_is_wrong_review_exam(em.exam_type, em.title)
        UNION ALL
        SELECT
          sha.student_id::text AS sid,
          btrim(
            coalesce(
              NULLIF(btrim(sha.question_id::text), ''),
              NULLIF(btrim(tq.question_id::text), ''),
              NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
            )
          ) AS qid,
          public.qcal_first_try_score(sha.grading_code, sha.is_correct, to_jsonb(sha.wrong_attempts_log)) AS score
        FROM public.student_homework_answer sha
        JOIN target_students ts ON sha.student_id::text = ts.student_id_txt
        LEFT JOIN public.textbook_question tq
          ON (sha.question_id IS NULL OR btrim(sha.question_id::text) = '')
         AND sha.tq_id IS NOT NULL AND tq.tq_id = sha.tq_id
        WHERE sha.student_id::text = ANY(v_locked_sids)
          AND public.qcal_has_grade(sha.grading_code, sha.is_correct)
          AND coalesce(
            NULLIF(btrim(sha.question_id::text), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
          ) IS NOT NULL
        UNION ALL
        SELECT
          sir.student_id::text AS sid,
          btrim(
            coalesce(
              NULLIF(btrim(sir.question_id::text), ''),
              NULLIF(btrim(tq.question_id::text), ''),
              NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
              CASE WHEN sir.tq_id::text ~ '-' THEN btrim(sir.tq_id::text) ELSE NULL END
            )
          ) AS qid,
          0.0::double precision AS score
        FROM public.student_incorrect_record sir
        JOIN target_students ts ON sir.student_id::text = ts.student_id_txt
        LEFT JOIN public.textbook_question tq
          ON (sir.question_id IS NULL OR btrim(sir.question_id::text) = '')
         AND sir.tq_id IS NOT NULL
         AND sir.tq_id::text !~ '-'
         AND tq.tq_id::text = sir.tq_id::text
        WHERE sir.student_id::text = ANY(v_locked_sids)
          AND NOT public.qcal_is_confidential_text(sir.source_type)
          AND coalesce(
            NULLIF(btrim(sir.question_id::text), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
            CASE WHEN sir.tq_id::text ~ '-' THEN btrim(sir.tq_id::text) ELSE NULL END
          ) IS NOT NULL
      ),
      dedup_candidates AS (
        SELECT
          r.sid,
          r.qid,
          MIN(r.score)::double precision AS score
        FROM raw_obs r
        WHERE r.qid <> ''
        GROUP BY r.sid, r.qid
      ),
      agg AS (
        SELECT
          d.sid,
          count(*)::integer AS n_cnt,
          sum(d.score)::double precision AS c_sum,
          sum(
            public.qcal_spread_around_50(
              public.qcal_resolve_pre_spread_prior(
                q.question_id::text,
                q.ai_solving_probability,
                q.ai_difficulty,
                q.question_number,
                coalesce(q.book_name, q.source_book_name, q.pdf_source, ''),
                q.cognitive_level,
                q.problem_type
              )
            ) / 100.0
          )::double precision AS e_sum
        FROM dedup_candidates d
        JOIN public.question_db q ON q.question_id::text = d.qid
        WHERE NOT public.qcal_is_confidential_text(q.source_book_name)
          AND NOT public.qcal_is_confidential_text(q.book_name)
          AND NOT public.qcal_is_confidential_text(q.pdf_source)
          AND NOT public.qcal_is_confidential_text(q.raw_source_tags::text)
          AND NOT EXISTS (
            SELECT 1
            FROM public.exam_item ei
            JOIN public.exam_master em ON em.exam_id = ei.exam_id
            WHERE ei.question_id IS NOT NULL
              AND ei.question_id::text = q.question_id::text
              AND (public.qcal_is_confidential_text(em.exam_type) OR public.qcal_is_confidential_text(em.title))
          )
        GROUP BY d.sid
      ),
      computed AS (
        SELECT
          ts.student_id_txt AS sid,
          coalesce(a.n_cnt, 0) AS n_cnt,
          coalesce(a.c_sum, 0.0) AS c_sum,
          coalesce(a.e_sum, 0.0) AS e_sum,
          CASE
            WHEN coalesce(a.n_cnt, 0) <= 0 THEN 0.0::double precision
            ELSE GREATEST(
              -1.5::double precision,
              LEAST(
                1.5::double precision,
                public.qcal_logit(
                  (15.0 * GREATEST(0.15, LEAST(0.90, a.e_sum / a.n_cnt::double precision)) + a.c_sum)
                  / (15.0 + a.n_cnt::double precision)
                )
                - public.qcal_logit(GREATEST(0.15, LEAST(0.90, a.e_sum / a.n_cnt::double precision)))
              )
            )
          END AS theta
        FROM target_students ts
        LEFT JOIN agg a ON a.sid = ts.student_id_txt
        ORDER BY ts.student_id_txt
      )
      INSERT INTO public.student_ability_stat (
        student_id, solved_count, correct_sum, expected_sum, theta_logit, updated_at
      )
      SELECT sid, n_cnt, c_sum, e_sum, theta, now()
      FROM computed
      ON CONFLICT (student_id) DO UPDATE SET
        solved_count = EXCLUDED.solved_count,
        correct_sum = EXCLUDED.correct_sum,
        expected_sum = EXCLUDED.expected_sum,
        theta_logit = EXCLUDED.theta_logit,
        updated_at = now()
      WHERE public.student_ability_stat.solved_count IS DISTINCT FROM EXCLUDED.solved_count
         OR public.student_ability_stat.correct_sum IS DISTINCT FROM EXCLUDED.correct_sum
         OR abs(public.student_ability_stat.theta_logit - EXCLUDED.theta_logit) > 0.0001;

      GET DIAGNOSTICS v_upserted = ROW_COUNT;
      PERFORM set_config('lock_timeout', v_prev_lock, true);
      RETURN v_upserted;
    EXCEPTION WHEN OTHERS THEN
      PERFORM set_config('lock_timeout', v_prev_lock, true);
      RAISE WARNING '[qcal refresh_student_ability_stats(ids) skipped] %', SQLERRM;
      RETURN 0;
    END;
  END IF;

  -- [경로 B] 전체 학생 일괄 갱신 (관리자 일괄 재보정 실행 시 p_student_ids IS NULL)
  IF NOT pg_try_advisory_xact_lock(2147410000, 1) THEN
    RETURN 0;
  END IF;

  BEGIN
    PERFORM set_config('lock_timeout', '2500ms', true);

    WITH target_students AS (
      SELECT s.student_id::text AS student_id_txt
      FROM public.student s
      WHERE regexp_replace(coalesce(s.name, ''), '\s+', '', 'g') !~ '(테스트|선생님)'
    ),
    raw_obs AS (
      SELECT
        sa.student_id::text AS sid,
        btrim(sa.question_id::text) AS qid,
        public.qcal_first_try_score(sa.grading_code, sa.is_correct, to_jsonb(sa.wrong_attempts_log)) AS score
      FROM public.student_answer sa
      JOIN target_students ts ON sa.student_id::text = ts.student_id_txt
      LEFT JOIN public.exam_assignment ea ON ea.assignment_id = sa.exam_assignment_id
      LEFT JOIN public.exam_master em ON em.exam_id = ea.exam_id
      WHERE sa.question_id IS NOT NULL
        AND public.qcal_has_grade(sa.grading_code, sa.is_correct)
        AND (ea.assignment_id IS NULL OR ea.admission_session_id IS NULL)
        AND NOT public.qcal_is_confidential_text(em.exam_type)
        AND NOT public.qcal_is_confidential_text(em.title)
        AND NOT public.qcal_is_wrong_review_exam(em.exam_type, em.title)
      UNION ALL
      SELECT
        sha.student_id::text AS sid,
        btrim(
          coalesce(
            NULLIF(btrim(sha.question_id::text), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
          )
        ) AS qid,
        public.qcal_first_try_score(sha.grading_code, sha.is_correct, to_jsonb(sha.wrong_attempts_log)) AS score
      FROM public.student_homework_answer sha
      JOIN target_students ts ON sha.student_id::text = ts.student_id_txt
      LEFT JOIN public.textbook_question tq
        ON (sha.question_id IS NULL OR btrim(sha.question_id::text) = '')
       AND sha.tq_id IS NOT NULL AND tq.tq_id = sha.tq_id
      WHERE public.qcal_has_grade(sha.grading_code, sha.is_correct)
        AND coalesce(
          NULLIF(btrim(sha.question_id::text), ''),
          NULLIF(btrim(tq.question_id::text), ''),
          NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
        ) IS NOT NULL
      UNION ALL
      SELECT
        sir.student_id::text AS sid,
        btrim(
          coalesce(
            NULLIF(btrim(sir.question_id::text), ''),
            NULLIF(btrim(tq.question_id::text), ''),
            NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
            CASE WHEN sir.tq_id::text ~ '-' THEN btrim(sir.tq_id::text) ELSE NULL END
          )
        ) AS qid,
        0.0::double precision AS score
      FROM public.student_incorrect_record sir
      JOIN target_students ts ON sir.student_id::text = ts.student_id_txt
      LEFT JOIN public.textbook_question tq
        ON (sir.question_id IS NULL OR btrim(sir.question_id::text) = '')
       AND sir.tq_id IS NOT NULL
       AND sir.tq_id::text !~ '-'
       AND tq.tq_id::text = sir.tq_id::text
      WHERE NOT public.qcal_is_confidential_text(sir.source_type)
        AND coalesce(
          NULLIF(btrim(sir.question_id::text), ''),
          NULLIF(btrim(tq.question_id::text), ''),
          NULLIF(btrim(tq.raw_metadata->>'question_id'), ''),
          CASE WHEN sir.tq_id::text ~ '-' THEN btrim(sir.tq_id::text) ELSE NULL END
        ) IS NOT NULL
    ),
    dedup_candidates AS (
      SELECT
        r.sid,
        r.qid,
        MIN(r.score)::double precision AS score
      FROM raw_obs r
      WHERE r.qid <> ''
      GROUP BY r.sid, r.qid
    ),
    agg AS (
      SELECT
        d.sid,
        count(*)::integer AS n_cnt,
        sum(d.score)::double precision AS c_sum,
        sum(
          public.qcal_spread_around_50(
            public.qcal_resolve_pre_spread_prior(
              q.question_id::text,
              q.ai_solving_probability,
              q.ai_difficulty,
              q.question_number,
              coalesce(q.book_name, q.source_book_name, q.pdf_source, ''),
              q.cognitive_level,
              q.problem_type
            )
          ) / 100.0
        )::double precision AS e_sum
      FROM dedup_candidates d
      JOIN public.question_db q ON q.question_id::text = d.qid
      WHERE NOT public.qcal_is_confidential_text(q.source_book_name)
        AND NOT public.qcal_is_confidential_text(q.book_name)
        AND NOT public.qcal_is_confidential_text(q.pdf_source)
        AND NOT public.qcal_is_confidential_text(q.raw_source_tags::text)
        AND NOT EXISTS (
          SELECT 1
          FROM public.exam_item ei
          JOIN public.exam_master em ON em.exam_id = ei.exam_id
          WHERE ei.question_id IS NOT NULL
            AND ei.question_id::text = q.question_id::text
            AND (public.qcal_is_confidential_text(em.exam_type) OR public.qcal_is_confidential_text(em.title))
        )
      GROUP BY d.sid
    ),
    computed AS (
      SELECT
        ts.student_id_txt AS sid,
        coalesce(a.n_cnt, 0) AS n_cnt,
        coalesce(a.c_sum, 0.0) AS c_sum,
        coalesce(a.e_sum, 0.0) AS e_sum,
        CASE
          WHEN coalesce(a.n_cnt, 0) <= 0 THEN 0.0::double precision
          ELSE GREATEST(
            -1.5::double precision,
            LEAST(
              1.5::double precision,
              public.qcal_logit(
                (15.0 * GREATEST(0.15, LEAST(0.90, a.e_sum / a.n_cnt::double precision)) + a.c_sum)
                / (15.0 + a.n_cnt::double precision)
              )
              - public.qcal_logit(GREATEST(0.15, LEAST(0.90, a.e_sum / a.n_cnt::double precision)))
            )
          )
        END AS theta
      FROM target_students ts
      LEFT JOIN agg a ON a.sid = ts.student_id_txt
      WHERE coalesce(a.n_cnt, 0) > 0
      ORDER BY ts.student_id_txt
    )
    INSERT INTO public.student_ability_stat (
      student_id, solved_count, correct_sum, expected_sum, theta_logit, updated_at
    )
    SELECT sid, n_cnt, c_sum, e_sum, theta, now()
    FROM computed
    ON CONFLICT (student_id) DO UPDATE SET
      solved_count = EXCLUDED.solved_count,
      correct_sum = EXCLUDED.correct_sum,
      expected_sum = EXCLUDED.expected_sum,
      theta_logit = EXCLUDED.theta_logit,
      updated_at = now()
    WHERE public.student_ability_stat.solved_count IS DISTINCT FROM EXCLUDED.solved_count
       OR public.student_ability_stat.correct_sum IS DISTINCT FROM EXCLUDED.correct_sum
       OR abs(public.student_ability_stat.theta_logit - EXCLUDED.theta_logit) > 0.0001;

    GET DIAGNOSTICS v_upserted = ROW_COUNT;
    PERFORM set_config('lock_timeout', v_prev_lock, true);
    RETURN v_upserted;
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('lock_timeout', v_prev_lock, true);
    RAISE WARNING '[qcal refresh_student_ability_stats(all) skipped] %', SQLERRM;
    RETURN 0;
  END;
END;
$qcal_stu$;

-- 4. 문항 ID별 즉시 보정 함수 (문항별 무대기 Advisory Lock + 자체 타임아웃 격리 + 표현식 인덱스 일치화)
CREATE OR REPLACE FUNCTION public.recalibrate_questions_by_ids(p_question_ids text[])
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $qcal_qids$
DECLARE
  v_clean_ids text[];
  v_locked_ids text[];
  v_qid text;
  v_is_batch boolean := false;
  v_updated_count integer := 0;
  v_reverted_count integer := 0;
  v_prev_lock text := coalesce(NULLIF(current_setting('lock_timeout', true), ''), '0');
BEGIN
  SELECT coalesce(array_agg(DISTINCT btrim(x) ORDER BY btrim(x)), ARRAY[]::text[])
  INTO v_clean_ids
  FROM unnest(coalesce(p_question_ids, ARRAY[]::text[])) AS x
  WHERE x IS NOT NULL AND btrim(x) <> '';

  IF coalesce(array_length(v_clean_ids, 1), 0) = 0 THEN
    RETURN jsonb_build_object('updatedCount', 0, 'revertedCount', 0);
  END IF;

  -- 문항별 무대기 Advisory Lock: 동시 제출로 같은 문항 보정이 겹치면 대기 없이 0ms 즉시 스킵
  IF array_length(v_clean_ids, 1) <= 64 THEN
    v_locked_ids := ARRAY[]::text[];
    FOREACH v_qid IN ARRAY v_clean_ids LOOP
      IF pg_try_advisory_xact_lock(2147410002, hashtext(v_qid)) THEN
        v_locked_ids := array_append(v_locked_ids, v_qid);
      END IF;
    END LOOP;

    IF coalesce(array_length(v_locked_ids, 1), 0) = 0 THEN
      RETURN jsonb_build_object('updatedCount', 0, 'revertedCount', 0, 'skippedLocked', true);
    END IF;
  ELSE
    v_is_batch := true;
    IF NOT pg_try_advisory_xact_lock(2147410000, 2) THEN
      RETURN jsonb_build_object('updatedCount', 0, 'revertedCount', 0, 'skippedLocked', true);
    END IF;
    v_locked_ids := v_clean_ids;
  END IF;

  BEGIN
    PERFORM set_config('lock_timeout', CASE WHEN v_is_batch THEN '2500ms' ELSE '800ms' END, true);

    UPDATE public.question_db q
    SET
      ai_solving_probability = CASE
        WHEN q.ai_solving_probability IS NULL
          AND q.solving_probability IS NOT NULL
          AND q.solving_probability <> 50
          AND coalesce(q.calibrated_sample_count, 0) = 0 THEN q.solving_probability
        ELSE q.ai_solving_probability
      END,
      ai_difficulty = CASE
        WHEN q.ai_difficulty IS NULL AND coalesce(q.calibrated_sample_count, 0) = 0 THEN q.difficulty
        ELSE q.ai_difficulty
      END
    WHERE q.question_id::text = ANY(v_locked_ids)
      AND coalesce(q.calibrated_sample_count, 0) = 0
      AND (
        (q.ai_solving_probability IS NULL AND q.solving_probability IS NOT NULL AND q.solving_probability <> 50)
        OR (q.ai_difficulty IS NULL AND q.difficulty IS NOT NULL)
      );

    WITH eligible_questions AS (
      SELECT
        q.question_id::text AS qid,
        q.ai_solving_probability,
        public.qcal_resolve_pre_spread_prior(
          q.question_id::text,
          q.ai_solving_probability,
          q.ai_difficulty,
          q.question_number,
          coalesce(q.book_name, q.source_book_name, q.pdf_source, ''),
          q.cognitive_level,
          q.problem_type
        ) AS pre_prior
      FROM public.question_db q
      WHERE q.question_id::text = ANY(v_locked_ids)
        AND NOT public.qcal_is_confidential_text(q.source_book_name)
        AND NOT public.qcal_is_confidential_text(q.book_name)
        AND NOT public.qcal_is_confidential_text(q.pdf_source)
        AND NOT public.qcal_is_confidential_text(q.raw_source_tags::text)
        AND NOT EXISTS (
          SELECT 1
          FROM public.exam_item ei
          JOIN public.exam_master em ON em.exam_id = ei.exam_id
          WHERE ei.question_id IS NOT NULL
            AND ei.question_id::text = q.question_id::text
            AND (public.qcal_is_confidential_text(em.exam_type) OR public.qcal_is_confidential_text(em.title))
        )
    ),
    matching_tqs AS (
      SELECT
        tq.tq_id,
        tq.tq_id::text AS tq_id_txt,
        eq.qid
      FROM public.textbook_question tq
      JOIN eligible_questions eq
        ON tq.question_id IS NOT NULL AND tq.question_id::text = eq.qid
      UNION
      SELECT
        tq.tq_id,
        tq.tq_id::text AS tq_id_txt,
        eq.qid
      FROM public.textbook_question tq
      JOIN eligible_questions eq
        ON tq.question_id IS NULL
       AND tq.raw_metadata IS NOT NULL
       AND (tq.raw_metadata->>'question_id') = eq.qid
    ),
    dedup_obs AS (
      SELECT
        u.sid,
        u.qid,
        MIN(u.score)::double precision AS score
      FROM (
        SELECT
          sa.student_id::text AS sid,
          eq.qid,
          public.qcal_first_try_score(sa.grading_code, sa.is_correct, to_jsonb(sa.wrong_attempts_log)) AS score
        FROM public.student_answer sa
        JOIN eligible_questions eq ON sa.question_id::text = eq.qid
        LEFT JOIN public.student s ON s.student_id = sa.student_id
        LEFT JOIN public.exam_assignment ea ON ea.assignment_id = sa.exam_assignment_id
        LEFT JOIN public.exam_master em ON em.exam_id = ea.exam_id
        WHERE public.qcal_has_grade(sa.grading_code, sa.is_correct)
          AND regexp_replace(coalesce(s.name, ''), '\s+', '', 'g') !~ '(테스트|선생님)'
          AND (ea.assignment_id IS NULL OR ea.admission_session_id IS NULL)
          AND NOT public.qcal_is_confidential_text(em.exam_type)
          AND NOT public.qcal_is_confidential_text(em.title)
          AND NOT public.qcal_is_wrong_review_exam(em.exam_type, em.title)
        UNION ALL
        SELECT
          sha.student_id::text AS sid,
          eq.qid,
          public.qcal_first_try_score(sha.grading_code, sha.is_correct, to_jsonb(sha.wrong_attempts_log)) AS score
        FROM public.student_homework_answer sha
        JOIN eligible_questions eq ON sha.question_id IS NOT NULL AND sha.question_id::text = eq.qid
        LEFT JOIN public.student s ON s.student_id = sha.student_id
        WHERE public.qcal_has_grade(sha.grading_code, sha.is_correct)
          AND regexp_replace(coalesce(s.name, ''), '\s+', '', 'g') !~ '(테스트|선생님)'
        UNION ALL
        SELECT
          sha.student_id::text AS sid,
          mt.qid,
          public.qcal_first_try_score(sha.grading_code, sha.is_correct, to_jsonb(sha.wrong_attempts_log)) AS score
        FROM public.student_homework_answer sha
        JOIN matching_tqs mt ON sha.tq_id IS NOT NULL AND sha.tq_id = mt.tq_id
        LEFT JOIN public.student s ON s.student_id = sha.student_id
        WHERE (sha.question_id IS NULL OR btrim(sha.question_id::text) = '')
          AND public.qcal_has_grade(sha.grading_code, sha.is_correct)
          AND regexp_replace(coalesce(s.name, ''), '\s+', '', 'g') !~ '(테스트|선생님)'
        UNION ALL
        SELECT
          sir.student_id::text AS sid,
          eq.qid,
          0.0::double precision AS score
        FROM public.student_incorrect_record sir
        JOIN eligible_questions eq ON sir.question_id IS NOT NULL AND sir.question_id::text = eq.qid
        LEFT JOIN public.student s ON s.student_id = sir.student_id
        WHERE NOT public.qcal_is_confidential_text(sir.source_type)
          AND regexp_replace(coalesce(s.name, ''), '\s+', '', 'g') !~ '(테스트|선생님)'
        UNION ALL
        SELECT
          sir.student_id::text AS sid,
          mt.qid,
          0.0::double precision AS score
        FROM public.student_incorrect_record sir
        JOIN matching_tqs mt ON sir.tq_id IS NOT NULL AND sir.tq_id::text = mt.tq_id_txt
        LEFT JOIN public.student s ON s.student_id = sir.student_id
        WHERE (sir.question_id IS NULL OR btrim(sir.question_id::text) = '')
          AND NOT public.qcal_is_confidential_text(sir.source_type)
          AND regexp_replace(coalesce(s.name, ''), '\s+', '', 'g') !~ '(테스트|선생님)'
        UNION ALL
        SELECT
          sir.student_id::text AS sid,
          eq2.qid,
          0.0::double precision AS score
        FROM public.student_incorrect_record sir
        JOIN eligible_questions eq2 ON sir.tq_id IS NOT NULL AND sir.tq_id::text = eq2.qid
        LEFT JOIN public.student s ON s.student_id = sir.student_id
        WHERE (sir.question_id IS NULL OR btrim(sir.question_id::text) = '')
          AND NOT public.qcal_is_confidential_text(sir.source_type)
          AND regexp_replace(coalesce(s.name, ''), '\s+', '', 'g') !~ '(테스트|선생님)'
      ) u
      GROUP BY u.sid, u.qid
    ),
    q_agg AS (
      SELECT
        d.qid,
        count(*)::integer AS n_cnt,
        sum(d.score)::double precision AS c_sum,
        avg(coalesce(st.theta_logit, 0.0))::double precision AS avg_theta
      FROM dedup_obs d
      LEFT JOIN public.student_ability_stat st ON st.student_id = d.sid
      GROUP BY d.qid
    ),
    calibrated_rows AS (
      SELECT
        eq.qid,
        qa.n_cnt,
        qa.c_sum,
        round((qa.c_sum / qa.n_cnt::double precision * 100.0)::numeric, 1) AS raw_pct,
        round(qa.avg_theta::numeric, 3) AS avg_theta_num,
        calc.prior_rate,
        calc.prior_is_null,
        calc.irt_rate,
        calc.final_rate,
        calc.final_difficulty
      FROM eligible_questions eq
      JOIN q_agg qa ON qa.qid = eq.qid
      CROSS JOIN LATERAL public.qcal_compute_calibrated_rate(
        eq.pre_prior, eq.ai_solving_probability, qa.n_cnt, qa.c_sum, qa.avg_theta
      ) calc
      WHERE qa.n_cnt > 0
      ORDER BY eq.qid
    ),
    upsert_stat AS (
      INSERT INTO public.question_calibration_stat (
        question_id, prior_rate, prior_is_null, sample_count, correct_sum,
        raw_rate, avg_student_theta, irt_adjusted_rate, calibrated_rate,
        calibrated_difficulty, updated_at
      )
      SELECT
        qid, prior_rate, prior_is_null, n_cnt, c_sum,
        raw_pct, avg_theta_num, irt_rate, final_rate, final_difficulty, now()
      FROM calibrated_rows
      ON CONFLICT (question_id) DO UPDATE SET
        prior_rate = EXCLUDED.prior_rate,
        prior_is_null = EXCLUDED.prior_is_null,
        sample_count = EXCLUDED.sample_count,
        correct_sum = EXCLUDED.correct_sum,
        raw_rate = EXCLUDED.raw_rate,
        avg_student_theta = EXCLUDED.avg_student_theta,
        irt_adjusted_rate = EXCLUDED.irt_adjusted_rate,
        calibrated_rate = EXCLUDED.calibrated_rate,
        calibrated_difficulty = EXCLUDED.calibrated_difficulty,
        updated_at = now()
      RETURNING question_id
    ),
    upd_qdb AS (
      UPDATE public.question_db q
      SET
        solving_probability = cr.final_rate,
        difficulty = cr.final_difficulty,
        calibrated_sample_count = cr.n_cnt,
        calibrated_at = now(),
        updated_at = CASE
          WHEN q.solving_probability IS DISTINCT FROM cr.final_rate
            OR q.difficulty IS DISTINCT FROM cr.final_difficulty THEN now()
          ELSE q.updated_at
        END
      FROM calibrated_rows cr
      WHERE q.question_id::text = cr.qid
        AND (
          q.solving_probability IS DISTINCT FROM cr.final_rate
          OR q.difficulty IS DISTINCT FROM cr.final_difficulty
          OR q.calibrated_sample_count IS DISTINCT FROM cr.n_cnt
        )
      RETURNING q.question_id::text AS qid, cr.final_difficulty AS new_diff
    ),
    upd_tq AS (
      UPDATE public.textbook_question tq
      SET difficulty = uq.new_diff
      FROM upd_qdb uq
      JOIN matching_tqs mt ON mt.qid = uq.qid
      WHERE tq.tq_id = mt.tq_id
        AND tq.difficulty IS DISTINCT FROM uq.new_diff
      RETURNING tq.tq_id
    )
    SELECT count(*)::integer INTO v_updated_count FROM upd_qdb;

    -- 마지막 채점/오답 이력이 취소·삭제되어 표본 수가 0건으로 돌아간 문항만 원상 복구
    WITH candidate_reverts AS (
      SELECT q.question_id::text AS qid
      FROM public.question_db q
      WHERE q.question_id::text = ANY(v_locked_ids)
        AND coalesce(q.calibrated_sample_count, 0) > 0
        AND NOT EXISTS (
          SELECT 1 FROM public.question_calibration_stat s
          WHERE s.question_id = q.question_id::text
            AND s.updated_at >= now() - interval '2 seconds'
        )
    ),
    revert_tqs AS (
      SELECT tq.tq_id, tq.tq_id::text AS tq_id_txt, cr.qid
      FROM public.textbook_question tq
      JOIN candidate_reverts cr ON tq.question_id IS NOT NULL AND tq.question_id::text = cr.qid
      UNION
      SELECT tq.tq_id, tq.tq_id::text AS tq_id_txt, cr.qid
      FROM public.textbook_question tq
      JOIN candidate_reverts cr
        ON tq.question_id IS NULL
       AND tq.raw_metadata IS NOT NULL
       AND (tq.raw_metadata->>'question_id') = cr.qid
    ),
    zero_now AS (
      SELECT
        q.question_id::text AS qid,
        GREATEST(
          15,
          LEAST(
            95,
            round(
              public.qcal_spread_around_50(
                public.qcal_resolve_pre_spread_prior(
                  q.question_id::text,
                  q.ai_solving_probability,
                  q.ai_difficulty,
                  q.question_number,
                  coalesce(q.book_name, q.source_book_name, q.pdf_source, ''),
                  q.cognitive_level,
                  q.problem_type
                )
              )
            )::integer
          )
        ) AS rev_prob
      FROM public.question_db q
      JOIN candidate_reverts cr ON q.question_id::text = cr.qid
      WHERE NOT EXISTS (
          SELECT 1
          FROM public.student_answer sa
          LEFT JOIN public.exam_assignment ea ON ea.assignment_id = sa.exam_assignment_id
          LEFT JOIN public.exam_master em ON em.exam_id = ea.exam_id
          WHERE sa.question_id::text = cr.qid
            AND public.qcal_has_grade(sa.grading_code, sa.is_correct)
            AND (ea.assignment_id IS NULL OR ea.admission_session_id IS NULL)
            AND NOT public.qcal_is_confidential_text(em.exam_type)
            AND NOT public.qcal_is_confidential_text(em.title)
            AND NOT public.qcal_is_wrong_review_exam(em.exam_type, em.title)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.student_homework_answer sha
          WHERE sha.question_id IS NOT NULL
            AND sha.question_id::text = cr.qid
            AND public.qcal_has_grade(sha.grading_code, sha.is_correct)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.student_homework_answer sha
          JOIN revert_tqs rt ON rt.qid = cr.qid AND sha.tq_id = rt.tq_id
          WHERE (sha.question_id IS NULL OR btrim(sha.question_id::text) = '')
            AND public.qcal_has_grade(sha.grading_code, sha.is_correct)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.student_incorrect_record sir
          WHERE sir.question_id IS NOT NULL
            AND sir.question_id::text = cr.qid
            AND NOT public.qcal_is_confidential_text(sir.source_type)
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.student_incorrect_record sir
          LEFT JOIN revert_tqs rt ON rt.qid = cr.qid AND sir.tq_id::text = rt.tq_id_txt
          WHERE (sir.question_id IS NULL OR btrim(sir.question_id::text) = '')
            AND sir.tq_id IS NOT NULL
            AND (rt.tq_id IS NOT NULL OR sir.tq_id::text = cr.qid)
            AND NOT public.qcal_is_confidential_text(sir.source_type)
        )
    ),
    del_stat AS (
      DELETE FROM public.question_calibration_stat s USING zero_now z WHERE s.question_id = z.qid
    ),
    rev_qdb AS (
      UPDATE public.question_db q
      SET
        solving_probability = z.rev_prob,
        difficulty = public.qcal_diff_label_by_rate(z.rev_prob),
        calibrated_sample_count = 0,
        calibrated_at = NULL,
        updated_at = now()
      FROM zero_now z
      WHERE q.question_id::text = z.qid
      RETURNING q.question_id::text AS qid, public.qcal_diff_label_by_rate(z.rev_prob) AS orig_diff
    ),
    rev_tq AS (
      UPDATE public.textbook_question tq
      SET difficulty = rq.orig_diff
      FROM rev_qdb rq
      JOIN revert_tqs rt ON rt.qid = rq.qid
      WHERE tq.tq_id = rt.tq_id
        AND tq.difficulty IS DISTINCT FROM rq.orig_diff
    )
    SELECT count(*)::integer INTO v_reverted_count FROM rev_qdb;

    PERFORM set_config('lock_timeout', v_prev_lock, true);
    RETURN jsonb_build_object('updatedCount', v_updated_count, 'revertedCount', v_reverted_count);
  EXCEPTION WHEN OTHERS THEN
    PERFORM set_config('lock_timeout', v_prev_lock, true);
    RAISE WARNING '[qcal recalibrate_questions_by_ids skipped] %', SQLERRM;
    RETURN jsonb_build_object('updatedCount', 0, 'revertedCount', 0, 'skippedLock', true);
  END;
END;
$qcal_qids$;

GRANT EXECUTE ON FUNCTION public.refresh_student_ability_stats(text[]) TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.recalibrate_questions_by_ids(text[]) TO authenticated, service_role;

-- 5. 실시간 트리거 함수 9종 (CREATE OR REPLACE FUNCTION 으로 무락 교체)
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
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

  -- student_input(손글씨 이미지)이나 grading_status만 수정된 경우는 보정 대상에서 완전 제외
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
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
    PERFORM set_config('lock_timeout', v_prev_lock, true);
    RAISE WARNING '[qcal sir_del skipped] %', SQLERRM;
  END;
  RETURN NULL;
END;
$qcal_t9$;

-- 6. 트리거 미설치 환경에서만 무락(Zero-DROP)으로 트리거 생성
--    이미 트리거가 존재하는 운영 환경에서는 DROP/CREATE TRIGGER 를 전혀 실행하지 않아 AccessExclusiveLock 이 발생하지 않습니다.
DO $qcal_trgs$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_answer'::regclass AND tgname = 'trg_sa_realtime_calibrate_ins' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sa_realtime_calibrate_ins AFTER INSERT ON public.student_answer
      REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sa_realtime_calibrate_ins();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_answer'::regclass AND tgname = 'trg_sa_realtime_calibrate_upd' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sa_realtime_calibrate_upd AFTER UPDATE ON public.student_answer
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sa_realtime_calibrate_upd();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_answer'::regclass AND tgname = 'trg_sa_realtime_calibrate_del' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sa_realtime_calibrate_del AFTER DELETE ON public.student_answer
      REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sa_realtime_calibrate_del();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_homework_answer'::regclass AND tgname = 'trg_sha_realtime_calibrate_ins' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sha_realtime_calibrate_ins AFTER INSERT ON public.student_homework_answer
      REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sha_realtime_calibrate_ins();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_homework_answer'::regclass AND tgname = 'trg_sha_realtime_calibrate_upd' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sha_realtime_calibrate_upd AFTER UPDATE ON public.student_homework_answer
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sha_realtime_calibrate_upd();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_homework_answer'::regclass AND tgname = 'trg_sha_realtime_calibrate_del' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sha_realtime_calibrate_del AFTER DELETE ON public.student_homework_answer
      REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sha_realtime_calibrate_del();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_incorrect_record'::regclass AND tgname = 'trg_sir_realtime_calibrate_ins' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sir_realtime_calibrate_ins AFTER INSERT ON public.student_incorrect_record
      REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sir_realtime_calibrate_ins();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_incorrect_record'::regclass AND tgname = 'trg_sir_realtime_calibrate_upd' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sir_realtime_calibrate_upd AFTER UPDATE ON public.student_incorrect_record
      REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sir_realtime_calibrate_upd();
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_trigger
    WHERE tgrelid = 'public.student_incorrect_record'::regclass AND tgname = 'trg_sir_realtime_calibrate_del' AND NOT tgisinternal
  ) THEN
    CREATE TRIGGER trg_sir_realtime_calibrate_del AFTER DELETE ON public.student_incorrect_record
      REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION public.trg_fn_sir_realtime_calibrate_del();
  END IF;
END;
$qcal_trgs$;

NOTIFY pgrst, 'reload schema';
