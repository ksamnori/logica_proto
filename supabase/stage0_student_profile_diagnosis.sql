-- ============================================================================
-- LOGICA V2.2 (로드맵 0단계): 학생 학습 프로필 집계 + 선생님 진단 검증 + 현장 문항 오류 제보
--
-- [핵심 설계 원칙]
-- 1) AI 호출 0회 (100% SQL 집계):
--    기존 시험 답안(student_answer) · 과제 답안(student_homework_answer) · 채점 기호(O/RO/TO/TX/TC/X/B) ·
--    보정 문항 난이도(solving_probability) · 실력 지수(student_ability_stat) · 손글씨 오답 로그를 결합해
--    유형별 숙달도, 반복 오답 습관, 힌트 의존도를 결정론적으로 산출합니다.
-- 2) 과잉 진단 방지 (3회 반복 게이트):
--    유형별 표본 3문항 미만은 무조건 판정 보류(HOLD_LOW_SAMPLE)로 격리하고,
--    취약(WEAK) 판정은 반드시 3회 이상 반복 오답(wrong_count >= 3)이 누적된 경우에만 부여합니다.
-- 3) 교직원 전용 노출 (학생·학부모 완전 차단):
--    0단계에서는 선생님 화면에서만 진단을 열람하고 "이 진단 맞나요?"(ACCURATE / PARTIAL / INACCURATE)
--    검증 피드백과 선생님 관찰 태그를 수집합니다. anon 및 일반 학부모 계정은 접근이 차단됩니다.
-- 4) 학원 현장 정답·문항 오류 제보 루프:
--    출판사 정답지가 사전 배포되지 않는 현장 특성에 맞춰, 선생님이 오답 증거를 검토하다가
--    문항 정답/분류 오류를 제보하면 question_field_dispute_report 및 answer_verification_queue로 직결됩니다.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 0. 순수 SQL 판별 헬퍼 (기존 보정 마이그레이션 미적용 환경에서도 단독 동작 보장)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.stage0_has_wrong_log(p_log jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $s0_wl$
  SELECT CASE
    WHEN p_log IS NULL OR jsonb_typeof(p_log) = 'null' THEN false
    WHEN jsonb_typeof(p_log) = 'array' THEN jsonb_array_length(p_log) > 0
    WHEN jsonb_typeof(p_log) = 'string' THEN
      btrim(p_log #>> '{}') NOT IN ('', '[]', 'null', 'NULL', '{}')
    ELSE false
  END;
$s0_wl$;

DROP FUNCTION IF EXISTS public.stage0_is_excluded_exam(text, text, text);

CREATE OR REPLACE FUNCTION public.stage0_is_excluded_exam(
  p_exam_type text,
  p_title text,
  p_admission_session_id text DEFAULT NULL,
  p_include_diagnostic boolean DEFAULT false
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
AS $s0_ex$
  SELECT
    (
      NOT coalesce(p_include_diagnostic, false)
      AND (
        (p_admission_session_id IS NOT NULL AND btrim(p_admission_session_id) <> '')
        OR coalesce(p_exam_type, '') ~* '(입학\s*테스트|진단\s*평가)'
        OR coalesce(p_title, '') ~* '(입학\s*테스트|진단\s*평가)'
      )
    )
    OR btrim(coalesce(p_exam_type, '')) IN ('오답프린트', '오답')
    OR (
      coalesce(p_title, '') ~ '([0-9xX]+\s*주차|주차)'
      AND coalesce(p_title, '') ~ '오답\s*(프린트)?'
    );
$s0_ex$;

-- ============================================================================
-- 1. 학생 종합 학습 프로필 요약 테이블 (public.student_profile_summary)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.student_profile_summary (
  student_id text PRIMARY KEY,
  tenant_id uuid,
  lookback_days integer NOT NULL DEFAULT 120,
  include_diagnostic boolean NOT NULL DEFAULT false,
  total_attempts integer NOT NULL DEFAULT 0,
  first_try_correct_count integer NOT NULL DEFAULT 0,
  first_try_rate numeric(5,1) NOT NULL DEFAULT 0,
  final_resolved_count integer NOT NULL DEFAULT 0,
  final_resolve_rate numeric(5,1) NOT NULL DEFAULT 0,
  first_wrong_count integer NOT NULL DEFAULT 0,
  self_fixed_ro_count integer NOT NULL DEFAULT 0,
  self_recovery_rate numeric(5,1) NOT NULL DEFAULT 0,
  hint_helped_to_count integer NOT NULL DEFAULT 0,
  hint_failed_tx_count integer NOT NULL DEFAULT 0,
  hint_dependency_rate numeric(5,1) NOT NULL DEFAULT 0,
  hint_effectiveness_rate numeric(5,1),
  teacher_coached_tc_count integer NOT NULL DEFAULT 0,
  teacher_intervention_rate numeric(5,1) NOT NULL DEFAULT 0,
  unresolved_x_count integer NOT NULL DEFAULT 0,
  blank_b_count integer NOT NULL DEFAULT 0,
  blank_giveup_rate numeric(5,1) NOT NULL DEFAULT 0,
  avg_expected_rate numeric(5,1) NOT NULL DEFAULT 50,
  theta_logit numeric(6,3) NOT NULL DEFAULT 0,
  visual_attempt_count integer NOT NULL DEFAULT 0,
  visual_first_try_rate numeric(5,1),
  non_visual_attempt_count integer NOT NULL DEFAULT 0,
  non_visual_first_try_rate numeric(5,1),
  easy_attempt_count integer NOT NULL DEFAULT 0,
  easy_slip_count integer NOT NULL DEFAULT 0,
  easy_slip_rate numeric(5,1),
  hard_attempt_count integer NOT NULL DEFAULT 0,
  hard_first_try_rate numeric(5,1),
  handwriting_error_counts jsonb NOT NULL DEFAULT '{}'::jsonb,
  habit_tags jsonb NOT NULL DEFAULT '[]'::jsonb,
  profile_confidence text NOT NULL DEFAULT 'INSUFFICIENT'
    CHECK (profile_confidence IN ('INSUFFICIENT', 'PROVISIONAL', 'CONFIDENT')),
  teacher_observation_tags text[] NOT NULL DEFAULT '{}',
  teacher_observation_memo text NOT NULL DEFAULT '',
  observation_updated_by uuid,
  observation_updated_by_name text,
  observation_updated_at timestamptz,
  computed_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.student_profile_summary IS '0단계 학생별 학습 지문(최초 정답률·자력 교정률·힌트 의존도·반복 오답 습관·선생님 관찰 태그)';

ALTER TABLE public.student_profile_summary
  ADD COLUMN IF NOT EXISTS include_diagnostic boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_student_profile_summary_tenant
  ON public.student_profile_summary (tenant_id, profile_confidence, computed_at DESC);

-- ============================================================================
-- 2. 학생별 교과·사고력 유형 숙달도 테이블 (public.student_node_mastery)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.student_node_mastery (
  student_id text NOT NULL,
  node_id text NOT NULL,
  tenant_id uuid,
  domain_track text NOT NULL CHECK (domain_track IN ('CURRICULUM', 'THINKING')),
  unit_title text NOT NULL DEFAULT '',
  node_title text NOT NULL DEFAULT '',
  attempt_count integer NOT NULL DEFAULT 0,
  first_try_correct_count integer NOT NULL DEFAULT 0,
  wrong_count integer NOT NULL DEFAULT 0,
  ro_count integer NOT NULL DEFAULT 0,
  to_count integer NOT NULL DEFAULT 0,
  tx_count integer NOT NULL DEFAULT 0,
  tc_count integer NOT NULL DEFAULT 0,
  x_b_count integer NOT NULL DEFAULT 0,
  first_try_rate numeric(5,1) NOT NULL DEFAULT 0,
  final_resolve_rate numeric(5,1) NOT NULL DEFAULT 0,
  avg_expected_rate numeric(5,1) NOT NULL DEFAULT 50,
  mastery_score numeric(5,1) NOT NULL DEFAULT 50,
  recent_30d_attempts integer NOT NULL DEFAULT 0,
  recent_30d_first_rate numeric(5,1),
  trend_delta numeric(5,1),
  diagnosis_status text NOT NULL DEFAULT 'HOLD_LOW_SAMPLE'
    CHECK (diagnosis_status IN ('MASTERED', 'STABLE', 'WATCH', 'WEAK', 'HOLD_LOW_SAMPLE')),
  prerequisite_node_id text,
  prerequisite_title text,
  evidence_question_ids text[] NOT NULL DEFAULT '{}',
  last_practiced_at timestamptz,
  last_wrong_at timestamptz,
  computed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (student_id, node_id)
);

COMMENT ON TABLE public.student_node_mastery IS '0단계 학생별 교과 단원·사고력 노드 숙달도 및 반복 취약 유형(1단계 자동 처방 원천)';

CREATE INDEX IF NOT EXISTS idx_student_node_mastery_status
  ON public.student_node_mastery (student_id, diagnosis_status, mastery_score ASC);

CREATE INDEX IF NOT EXISTS idx_student_node_mastery_review
  ON public.student_node_mastery (student_id, last_practiced_at ASC)
  WHERE diagnosis_status IN ('WEAK', 'WATCH', 'STABLE');

-- ============================================================================
-- 3. 선생님 진단 검증 피드백 원장 ("이 진단 맞나요?")
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.student_diagnosis_feedback (
  feedback_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id text NOT NULL,
  tenant_id uuid,
  target_scope text NOT NULL
    CHECK (target_scope IN ('OVERALL', 'NODE_MASTERY', 'ERROR_HABIT', 'HINT_ATTITUDE')),
  target_key text NOT NULL DEFAULT 'OVERALL',
  target_label text NOT NULL DEFAULT '',
  verdict text NOT NULL CHECK (verdict IN ('ACCURATE', 'PARTIAL', 'INACCURATE')),
  disagreement_reason text
    CHECK (
      disagreement_reason IS NULL OR disagreement_reason IN (
        'LOW_SAMPLE',
        'CALCULATION_SLIP_NOT_CONCEPT',
        'ALREADY_RESOLVED_OFFLINE',
        'QUESTION_OR_ANSWER_ERROR',
        'GRADING_CODE_NOISE',
        'OTHER'
      )
    ),
  suspect_question_id text,
  teacher_comment text,
  snapshot_metrics jsonb NOT NULL DEFAULT '{}'::jsonb,
  instructor_id uuid NOT NULL,
  instructor_name text NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_student_diagnosis_feedback UNIQUE (student_id, target_scope, target_key, instructor_id)
);

COMMENT ON TABLE public.student_diagnosis_feedback IS '0단계 선생님 진단 검증 피드백 원장 (합의율 측정 및 오진 원인 분석용)';

CREATE INDEX IF NOT EXISTS idx_student_diag_feedback_student
  ON public.student_diagnosis_feedback (student_id, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_student_diag_feedback_tenant
  ON public.student_diagnosis_feedback (tenant_id, verdict, updated_at DESC);

-- ============================================================================
-- 4. 학원 현장 문항 정답·분류·오탈자 제보 원장 (출판팀 검수 대기열 직결)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.question_field_dispute_report (
  report_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id text NOT NULL,
  student_id text,
  tenant_id uuid,
  issue_type text NOT NULL DEFAULT 'WRONG_ANSWER'
    CHECK (issue_type IN ('WRONG_ANSWER', 'TYPO_OR_IMAGE', 'WRONG_TAXONOMY', 'AMBIGUOUS_GRADING', 'OTHER')),
  current_db_answer text,
  suggested_answer text,
  report_note text NOT NULL DEFAULT '',
  status text NOT NULL DEFAULT 'OPEN'
    CHECK (status IN ('OPEN', 'CONFIRMED_FIXED', 'REJECTED')),
  reported_by uuid,
  reported_by_name text,
  resolved_by text,
  resolved_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.question_field_dispute_report IS '학원 현장 강사의 문항 정답 오류·분류 오류·오탈자 제보 원장 (사전 정답지 미배포 환경 대응)';

CREATE INDEX IF NOT EXISTS idx_q_field_dispute_status
  ON public.question_field_dispute_report (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_q_field_dispute_qid
  ON public.question_field_dispute_report (question_id);

-- ============================================================================
-- 5. RLS 보안 정책 (교직원 전용 — 학생 anon 및 일반 학부모 계정 접근 원천 차단)
-- ============================================================================

ALTER TABLE public.student_profile_summary ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_node_mastery ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_diagnosis_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_field_dispute_report ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.student_profile_summary FROM PUBLIC, anon;
REVOKE ALL ON public.student_node_mastery FROM PUBLIC, anon;
REVOKE ALL ON public.student_diagnosis_feedback FROM PUBLIC, anon;
REVOKE ALL ON public.question_field_dispute_report FROM PUBLIC, anon;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.student_profile_summary TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.student_node_mastery TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.student_diagnosis_feedback TO authenticated, service_role;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.question_field_dispute_report TO authenticated, service_role;

DROP POLICY IF EXISTS student_profile_summary_staff_policy ON public.student_profile_summary;
CREATE POLICY student_profile_summary_staff_policy
  ON public.student_profile_summary
  FOR ALL
  TO authenticated
  USING (
    public.is_super_or_hq_staff()
    OR (
      public.is_active_instructor()
      AND (tenant_id IS NULL OR tenant_id = public.current_instructor_tenant_id())
    )
  )
  WITH CHECK (
    public.is_super_or_hq_staff()
    OR (
      public.is_active_instructor()
      AND (tenant_id IS NULL OR tenant_id = public.current_instructor_tenant_id())
    )
  );

DROP POLICY IF EXISTS student_node_mastery_staff_policy ON public.student_node_mastery;
CREATE POLICY student_node_mastery_staff_policy
  ON public.student_node_mastery
  FOR ALL
  TO authenticated
  USING (
    public.is_super_or_hq_staff()
    OR (
      public.is_active_instructor()
      AND (tenant_id IS NULL OR tenant_id = public.current_instructor_tenant_id())
    )
  )
  WITH CHECK (
    public.is_super_or_hq_staff()
    OR (
      public.is_active_instructor()
      AND (tenant_id IS NULL OR tenant_id = public.current_instructor_tenant_id())
    )
  );

DROP POLICY IF EXISTS student_diagnosis_feedback_staff_policy ON public.student_diagnosis_feedback;
CREATE POLICY student_diagnosis_feedback_staff_policy
  ON public.student_diagnosis_feedback
  FOR ALL
  TO authenticated
  USING (
    public.is_super_or_hq_staff()
    OR (
      public.is_active_instructor()
      AND (tenant_id IS NULL OR tenant_id = public.current_instructor_tenant_id())
    )
  )
  WITH CHECK (
    public.is_super_or_hq_staff()
    OR (
      public.is_active_instructor()
      AND (tenant_id IS NULL OR tenant_id = public.current_instructor_tenant_id())
    )
  );

DROP POLICY IF EXISTS question_field_dispute_staff_policy ON public.question_field_dispute_report;
CREATE POLICY question_field_dispute_staff_policy
  ON public.question_field_dispute_report
  FOR ALL
  TO authenticated
  USING (public.is_super_or_hq_staff() OR public.is_active_instructor())
  WITH CHECK (public.is_super_or_hq_staff() OR public.is_active_instructor());

-- ============================================================================
-- 6. 핵심 SQL 집계 RPC: 단일 학생 프로필 & 유형 숙달도 즉시 계산/갱신
-- ============================================================================

DROP FUNCTION IF EXISTS public.refresh_student_learning_profile(text, integer);

CREATE OR REPLACE FUNCTION public.refresh_student_learning_profile(
  p_student_id text,
  p_lookback_days integer DEFAULT 120,
  p_include_diagnostic boolean DEFAULT false
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $s0_refresh$
DECLARE
  v_sid text := btrim(coalesce(p_student_id, ''));
  v_days integer := GREATEST(14, LEAST(730, coalesce(p_lookback_days, 120)));
  v_inc_diag boolean := coalesce(p_include_diagnostic, false);
  v_cutoff timestamptz := now() - make_interval(days => GREATEST(14, LEAST(730, coalesce(p_lookback_days, 120))));
  v_recent_cutoff timestamptz := now() - interval '30 days';
  v_tenant_id uuid;
  v_theta numeric(6,3) := 0;
  v_has_mistake_log boolean := to_regclass('public.student_mistake_log') IS NOT NULL;
  v_has_thk_cat boolean := to_regclass('public.thinking_category') IS NOT NULL;
  v_has_onto_edge boolean := to_regclass('public.math_ontology_edge') IS NOT NULL
                             AND to_regclass('public.math_ontology_node') IS NOT NULL;
  v_has_ability boolean := to_regclass('public.student_ability_stat') IS NOT NULL;
  v_has_visual_col boolean := EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'question_db' AND column_name = 'has_visual'
  );
  v_has_thk_col boolean := EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'question_db' AND column_name = 'thk_taxonomy_id'
  );
  v_hw_errors jsonb := '{}'::jsonb;
  v_total integer := 0;
  v_first_ok integer := 0;
  v_final_ok integer := 0;
  v_first_wrong integer := 0;
  v_ro integer := 0;
  v_to integer := 0;
  v_tx integer := 0;
  v_tc integer := 0;
  v_x integer := 0;
  v_b integer := 0;
  v_avg_exp numeric(5,1) := 50.0;
  v_vis_n integer := 0;
  v_vis_rate numeric(5,1);
  v_nonvis_n integer := 0;
  v_nonvis_rate numeric(5,1);
  v_easy_n integer := 0;
  v_easy_slip integer := 0;
  v_easy_slip_rate numeric(5,1);
  v_hard_n integer := 0;
  v_hard_rate numeric(5,1);
  v_first_rate numeric(5,1) := 0;
  v_final_rate numeric(5,1) := 0;
  v_self_rec_rate numeric(5,1) := 0;
  v_hint_dep_rate numeric(5,1) := 0;
  v_hint_eff_rate numeric(5,1);
  v_tc_rate numeric(5,1) := 0;
  v_blank_rate numeric(5,1) := 0;
  v_confidence text := 'INSUFFICIENT';
  v_habits jsonb := '[]'::jsonb;
  v_node_count integer := 0;
BEGIN
  IF v_sid = '' THEN
    RAISE EXCEPTION 'student_id가 비어 있습니다.';
  END IF;

  SELECT s.tenant_id
    INTO v_tenant_id
    FROM public.student s
   WHERE s.student_id::text = v_sid
   LIMIT 1;

  IF NOT FOUND THEN
    RAISE EXCEPTION '학생 정보를 찾을 수 없습니다.';
  END IF;

  -- 교직원 세션 직접 호출 시 소속 지점 권한 검증
  IF current_user NOT IN ('postgres', 'service_role', 'supabase_admin') THEN
    IF NOT (
      public.is_super_or_hq_staff()
      OR (
        public.is_active_instructor()
        AND (v_tenant_id IS NULL OR v_tenant_id = public.current_instructor_tenant_id())
      )
    ) THEN
      RAISE EXCEPTION '교직원 전용 진단 기능입니다.';
    END IF;
  END IF;

  -- 1) 기존 IRT 실력 지수 조회
  IF v_has_ability THEN
    EXECUTE 'SELECT coalesce(round(theta_logit::numeric, 3), 0) FROM public.student_ability_stat WHERE student_id = $1'
      INTO v_theta
      USING v_sid;
    v_theta := coalesce(v_theta, 0);
  END IF;

  -- 2) 손글씨 오답 원인 분포 집계 (V2 student_mistake_log 존재 시)
  IF v_has_mistake_log THEN
    EXECUTE $q_ml$
      SELECT coalesce(jsonb_object_agg(err_cat, cnt), '{}'::jsonb)
      FROM (
        SELECT error_category AS err_cat, count(*)::integer AS cnt
          FROM public.student_mistake_log
         WHERE student_id = $1
           AND created_at >= $2
         GROUP BY error_category
      ) sub
    $q_ml$
      INTO v_hw_errors
      USING v_sid, v_cutoff;
    v_hw_errors := coalesce(v_hw_errors, '{}'::jsonb);
  END IF;

  -- 3) 임시 테이블에 채점 완료 답안(시험 + 과제) 중복 제거 후 적재 (student_input 디토스트 완전 배제)
  CREATE TEMP TABLE IF NOT EXISTS pg_temp.tmp_s0_obs (
    source_key text,
    qid text,
    code text,
    first_ok boolean,
    final_ok boolean,
    credit double precision,
    expected_p double precision,
    diff_label text,
    is_visual boolean,
    taxonomy_id text,
    thk_id text,
    graded_at timestamptz
  ) ON COMMIT DROP;
  TRUNCATE TABLE pg_temp.tmp_s0_obs;

  INSERT INTO pg_temp.tmp_s0_obs (
    source_key, qid, code, first_ok, final_ok, credit,
    expected_p, diff_label, is_visual, taxonomy_id, thk_id, graded_at
  )
  WITH exam_dedup AS (
    SELECT DISTINCT ON (sa.exam_assignment_id, btrim(sa.question_id::text))
      'e_' || sa.exam_assignment_id::text AS source_key,
      btrim(sa.question_id::text) AS qid,
      btrim(coalesce(sa.grading_code, '')) AS code,
      (
        btrim(coalesce(sa.grading_code, '')) IN ('O', 'a', 'b', 'c')
        AND NOT public.stage0_has_wrong_log(to_jsonb(sa.wrong_attempts_log))
      ) AS first_ok,
      coalesce(sa.updated_at, ea.created_at, now()) AS graded_at
    FROM public.student_answer sa
    LEFT JOIN public.exam_assignment ea ON ea.assignment_id = sa.exam_assignment_id
    LEFT JOIN public.exam_master em ON em.exam_id = ea.exam_id
    WHERE sa.student_id::text = v_sid
      AND sa.question_id IS NOT NULL
      AND sa.grading_code IS NOT NULL
      AND btrim(sa.grading_code) <> ''
      AND coalesce(sa.updated_at, ea.created_at, now()) >= v_cutoff
      AND NOT public.stage0_is_excluded_exam(em.exam_type, em.title, ea.admission_session_id::text, v_inc_diag)
    ORDER BY
      sa.exam_assignment_id,
      btrim(sa.question_id::text),
      coalesce(sa.attempt_number, 1) DESC,
      sa.updated_at DESC NULLS LAST,
      sa.answer_id DESC
  ),
  hw_dedup AS (
    SELECT DISTINCT ON (
      sha.homework_id,
      coalesce(
        NULLIF(btrim(sha.question_id::text), ''),
        NULLIF(btrim(tq.question_id::text), ''),
        NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
      )
    )
      'h_' || sha.homework_id::text AS source_key,
      coalesce(
        NULLIF(btrim(sha.question_id::text), ''),
        NULLIF(btrim(tq.question_id::text), ''),
        NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
      ) AS qid,
      btrim(coalesce(sha.grading_code, '')) AS code,
      (
        btrim(coalesce(sha.grading_code, '')) IN ('O', 'a', 'b', 'c')
        AND NOT public.stage0_has_wrong_log(to_jsonb(sha.wrong_attempts_log))
      ) AS first_ok,
      coalesce(sha.updated_at, now()) AS graded_at
    FROM public.student_homework_answer sha
    LEFT JOIN public.textbook_question tq
      ON (sha.question_id IS NULL OR btrim(sha.question_id::text) = '')
     AND sha.tq_id IS NOT NULL
     AND tq.tq_id = sha.tq_id
    WHERE sha.student_id::text = v_sid
      AND sha.grading_code IS NOT NULL
      AND btrim(sha.grading_code) <> ''
      AND coalesce(sha.updated_at, now()) >= v_cutoff
      AND coalesce(
        NULLIF(btrim(sha.question_id::text), ''),
        NULLIF(btrim(tq.question_id::text), ''),
        NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
      ) IS NOT NULL
    ORDER BY
      sha.homework_id,
      coalesce(
        NULLIF(btrim(sha.question_id::text), ''),
        NULLIF(btrim(tq.question_id::text), ''),
        NULLIF(btrim(tq.raw_metadata->>'question_id'), '')
      ),
      sha.updated_at DESC NULLS LAST,
      sha.hw_answer_id DESC
  ),
  unioned AS (
    SELECT * FROM exam_dedup
    UNION ALL
    SELECT * FROM hw_dedup
  )
  SELECT
    u.source_key,
    u.qid,
    u.code,
    u.first_ok,
    (u.first_ok OR u.code IN ('RO', 'TO', 'TC', 'O', 'a', 'b', 'c')) AS final_ok,
    CASE
      WHEN u.first_ok THEN 1.00::double precision
      WHEN u.code = 'RO' THEN 0.55::double precision
      WHEN u.code = 'TO' THEN 0.30::double precision
      ELSE 0.00::double precision
    END AS credit,
    GREATEST(0.15::double precision, LEAST(0.95::double precision, coalesce(q.solving_probability, 50)::double precision / 100.0)) AS expected_p,
    coalesce(NULLIF(btrim(q.difficulty), ''), '중') AS diff_label,
    (
      (q.image_url IS NOT NULL AND btrim(q.image_url) NOT IN ('', 'null', '[]'))
      OR (CASE WHEN v_has_visual_col THEN coalesce((to_jsonb(q)->>'has_visual')::boolean, false) ELSE false END)
    ) AS is_visual,
    NULLIF(btrim(coalesce(q.taxonomy_id, '')), '미분류') AS taxonomy_id,
    CASE WHEN v_has_thk_col THEN NULLIF(btrim(coalesce(to_jsonb(q)->>'thk_taxonomy_id', '')), '') ELSE NULL END AS thk_id,
    u.graded_at
  FROM unioned u
  JOIN public.question_db q ON q.question_id::text = u.qid;

  -- 4) 전체 학습 태도·오답 습관 지표 계산
  SELECT
    count(*)::integer,
    count(*) FILTER (WHERE first_ok)::integer,
    count(*) FILTER (WHERE final_ok)::integer,
    count(*) FILTER (WHERE NOT first_ok)::integer,
    count(*) FILTER (WHERE NOT first_ok AND code = 'RO')::integer,
    count(*) FILTER (WHERE NOT first_ok AND code = 'TO')::integer,
    count(*) FILTER (WHERE NOT first_ok AND code = 'TX')::integer,
    count(*) FILTER (WHERE NOT first_ok AND code = 'TC')::integer,
    count(*) FILTER (WHERE NOT first_ok AND code IN ('X', '☆', 'q'))::integer,
    count(*) FILTER (WHERE NOT first_ok AND code = 'B')::integer,
    coalesce(round((avg(expected_p) * 100.0)::numeric, 1), 50.0),
    count(*) FILTER (WHERE is_visual)::integer,
    CASE WHEN count(*) FILTER (WHERE is_visual) > 0
      THEN round((count(*) FILTER (WHERE is_visual AND first_ok)::numeric * 100.0) / count(*) FILTER (WHERE is_visual), 1)
      ELSE NULL END,
    count(*) FILTER (WHERE NOT is_visual)::integer,
    CASE WHEN count(*) FILTER (WHERE NOT is_visual) > 0
      THEN round((count(*) FILTER (WHERE NOT is_visual AND first_ok)::numeric * 100.0) / count(*) FILTER (WHERE NOT is_visual), 1)
      ELSE NULL END,
    count(*) FILTER (WHERE diff_label IN ('최하', '하') OR expected_p >= 0.65)::integer,
    count(*) FILTER (WHERE (diff_label IN ('최하', '하') OR expected_p >= 0.65) AND NOT first_ok)::integer,
    count(*) FILTER (WHERE diff_label IN ('상', '최상') OR expected_p < 0.45)::integer,
    CASE WHEN count(*) FILTER (WHERE diff_label IN ('상', '최상') OR expected_p < 0.45) > 0
      THEN round((count(*) FILTER (WHERE (diff_label IN ('상', '최상') OR expected_p < 0.45) AND first_ok)::numeric * 100.0) / count(*) FILTER (WHERE diff_label IN ('상', '최상') OR expected_p < 0.45), 1)
      ELSE NULL END
  INTO
    v_total, v_first_ok, v_final_ok, v_first_wrong,
    v_ro, v_to, v_tx, v_tc, v_x, v_b,
    v_avg_exp,
    v_vis_n, v_vis_rate, v_nonvis_n, v_nonvis_rate,
    v_easy_n, v_easy_slip, v_hard_n, v_hard_rate
  FROM pg_temp.tmp_s0_obs;

  IF v_total > 0 THEN
    v_first_rate := round((v_first_ok::numeric * 100.0) / v_total, 1);
    v_final_rate := round((v_final_ok::numeric * 100.0) / v_total, 1);
    v_blank_rate := round((v_b::numeric * 100.0) / v_total, 1);
  END IF;

  IF v_first_wrong > 0 THEN
    v_self_rec_rate := round((v_ro::numeric * 100.0) / v_first_wrong, 1);
    v_hint_dep_rate := round(((v_to + v_tx)::numeric * 100.0) / v_first_wrong, 1);
    v_tc_rate := round((v_tc::numeric * 100.0) / v_first_wrong, 1);
  END IF;

  IF (v_to + v_tx) > 0 THEN
    v_hint_eff_rate := round((v_to::numeric * 100.0) / (v_to + v_tx), 1);
  END IF;

  IF v_easy_n > 0 THEN
    v_easy_slip_rate := round((v_easy_slip::numeric * 100.0) / v_easy_n, 1);
  END IF;

  v_confidence := CASE
    WHEN v_total >= 40 THEN 'CONFIDENT'
    WHEN v_total >= 15 THEN 'PROVISIONAL'
    ELSE 'INSUFFICIENT'
  END;

  -- 5) 반복 오답 습관 태그 결정론적 도출 (최소 3회 이상 반복 근거가 있을 때만 등재)
  v_habits := '[]'::jsonb;

  IF v_easy_n >= 8 AND v_easy_slip >= 3 AND v_easy_slip_rate >= 25.0 AND v_self_rec_rate >= 45.0 THEN
    v_habits := v_habits || jsonb_build_array(jsonb_build_object(
      'code', 'CAREFUL_SLIP',
      'severity', 'WARN',
      'title', '쉬운 문항 덜컥 실수형 (자력 교정 가능)',
      'evidence', format('하·최하 난이도 %s문항 중 %s회(%s%%) 초시 오답 후 스스로 고침(RO %s%%)', v_easy_n, v_easy_slip, v_easy_slip_rate, v_self_rec_rate)
    ));
  END IF;

  IF v_first_wrong >= 5 AND (v_to + v_tx) >= 3 AND v_hint_dep_rate >= 45.0 THEN
    v_habits := v_habits || jsonb_build_array(jsonb_build_object(
      'code', 'HINT_DEPENDENT',
      'severity', 'WARN',
      'title', '자력 재시도 전 힌트 의존 경향',
      'evidence', format('초시 오답 %s문항 중 %s문항(%s%%)에서 힌트 사용 (소화 성공률 %s%%)', v_first_wrong, v_to + v_tx, v_hint_dep_rate, coalesce(v_hint_eff_rate::text, '-'))
    ));
  END IF;

  IF v_vis_n >= 5 AND v_nonvis_n >= 5 AND (v_vis_n - round((v_vis_n * v_vis_rate) / 100.0)) >= 3 AND (v_nonvis_rate - v_vis_rate) >= 15.0 THEN
    v_habits := v_habits || jsonb_build_array(jsonb_build_object(
      'code', 'VISUAL_WEAK',
      'severity', 'WARN',
      'title', '도형·시각 자료 해석 취약',
      'evidence', format('그림·도형 문항 정답률 %s%% (%s문항) vs 텍스트 문항 %s%% (%s문항)', v_vis_rate, v_vis_n, v_nonvis_rate, v_nonvis_n)
    ));
  END IF;

  IF (v_tc + v_tx) >= 3 AND v_first_wrong >= 5 AND round(((v_tc + v_tx)::numeric * 100.0) / v_first_wrong, 1) >= 40.0 THEN
    v_habits := v_habits || jsonb_build_array(jsonb_build_object(
      'code', 'CONCEPT_COACH_NEEDED',
      'severity', 'ALERT',
      'title', '힌트만으로 돌파 어려운 개념 결손 (선생님 지도 집중)',
      'evidence', format('초시 오답 %s문항 중 선생님 직접 지도(TC %s건)·힌트 실패(TX %s건) 비중이 높음', v_first_wrong, v_tc, v_tx)
    ));
  END IF;

  IF v_b >= 3 AND v_blank_rate >= 12.0 THEN
    v_habits := v_habits || jsonb_build_array(jsonb_build_object(
      'code', 'BLANK_GIVEUP',
      'severity', 'ALERT',
      'title', '미입력·백지 포기 반복',
      'evidence', format('전체 %s문항 중 백지(B) %s건(%s%%) 발생', v_total, v_b, v_blank_rate)
    ));
  END IF;

  IF v_first_wrong >= 5 AND v_ro >= 4 AND v_self_rec_rate >= 60.0 AND v_hint_dep_rate < 25.0 THEN
    v_habits := v_habits || jsonb_build_array(jsonb_build_object(
      'code', 'SELF_RECOVERY_STRONG',
      'severity', 'GOOD',
      'title', '오답 자력 교정력 우수',
      'evidence', format('틀린 %s문항 중 %s문항(%s%%)을 힌트 없이 스스로 다시 풀어 해결', v_first_wrong, v_ro, v_self_rec_rate)
    ));
  END IF;

  -- V2 손글씨 오답 원인 중 3회 이상 누적된 항목 자동 병합
  IF coalesce((v_hw_errors->>'CALCULATION_SLIP')::integer, 0) >= 3 THEN
    v_habits := v_habits || jsonb_build_array(jsonb_build_object(
      'code', 'HW_CALCULATION_SLIP',
      'severity', 'WARN',
      'title', '손글씨 풀이 중간 연산 실수 반복',
      'evidence', format('최근 손글씨 오답 판독에서 연산·부호 실수 %s회 누적', (v_hw_errors->>'CALCULATION_SLIP'))
    ));
  END IF;

  IF coalesce((v_hw_errors->>'CONDITION_MISSED')::integer, 0) >= 3 THEN
    v_habits := v_habits || jsonb_build_array(jsonb_build_object(
      'code', 'HW_CONDITION_MISSED',
      'severity', 'WARN',
      'title', '문제 조건·단위 누락 반복',
      'evidence', format('최근 손글씨 오답 판독에서 마지막 질문 조건·단위 누락 %s회 누적', (v_hw_errors->>'CONDITION_MISSED'))
    ));
  END IF;

  -- 6) 종합 요약 UPSERT (기존 선생님 관찰 태그·메모는 절대 덮어쓰지 않고 보존!)
  INSERT INTO public.student_profile_summary (
    student_id, tenant_id, lookback_days, include_diagnostic,
    total_attempts, first_try_correct_count, first_try_rate,
    final_resolved_count, final_resolve_rate, first_wrong_count,
    self_fixed_ro_count, self_recovery_rate,
    hint_helped_to_count, hint_failed_tx_count, hint_dependency_rate, hint_effectiveness_rate,
    teacher_coached_tc_count, teacher_intervention_rate,
    unresolved_x_count, blank_b_count, blank_giveup_rate,
    avg_expected_rate, theta_logit,
    visual_attempt_count, visual_first_try_rate,
    non_visual_attempt_count, non_visual_first_try_rate,
    easy_attempt_count, easy_slip_count, easy_slip_rate,
    hard_attempt_count, hard_first_try_rate,
    handwriting_error_counts, habit_tags, profile_confidence, computed_at
  ) VALUES (
    v_sid, v_tenant_id, v_days, v_inc_diag,
    v_total, v_first_ok, v_first_rate,
    v_final_ok, v_final_rate, v_first_wrong,
    v_ro, v_self_rec_rate,
    v_to, v_tx, v_hint_dep_rate, v_hint_eff_rate,
    v_tc, v_tc_rate,
    v_x, v_b, v_blank_rate,
    v_avg_exp, v_theta,
    v_vis_n, v_vis_rate,
    v_nonvis_n, v_nonvis_rate,
    v_easy_n, v_easy_slip, v_easy_slip_rate,
    v_hard_n, v_hard_rate,
    v_hw_errors, v_habits, v_confidence, now()
  )
  ON CONFLICT (student_id) DO UPDATE SET
    tenant_id = EXCLUDED.tenant_id,
    lookback_days = EXCLUDED.lookback_days,
    include_diagnostic = EXCLUDED.include_diagnostic,
    total_attempts = EXCLUDED.total_attempts,
    first_try_correct_count = EXCLUDED.first_try_correct_count,
    first_try_rate = EXCLUDED.first_try_rate,
    final_resolved_count = EXCLUDED.final_resolved_count,
    final_resolve_rate = EXCLUDED.final_resolve_rate,
    first_wrong_count = EXCLUDED.first_wrong_count,
    self_fixed_ro_count = EXCLUDED.self_fixed_ro_count,
    self_recovery_rate = EXCLUDED.self_recovery_rate,
    hint_helped_to_count = EXCLUDED.hint_helped_to_count,
    hint_failed_tx_count = EXCLUDED.hint_failed_tx_count,
    hint_dependency_rate = EXCLUDED.hint_dependency_rate,
    hint_effectiveness_rate = EXCLUDED.hint_effectiveness_rate,
    teacher_coached_tc_count = EXCLUDED.teacher_coached_tc_count,
    teacher_intervention_rate = EXCLUDED.teacher_intervention_rate,
    unresolved_x_count = EXCLUDED.unresolved_x_count,
    blank_b_count = EXCLUDED.blank_b_count,
    blank_giveup_rate = EXCLUDED.blank_giveup_rate,
    avg_expected_rate = EXCLUDED.avg_expected_rate,
    theta_logit = EXCLUDED.theta_logit,
    visual_attempt_count = EXCLUDED.visual_attempt_count,
    visual_first_try_rate = EXCLUDED.visual_first_try_rate,
    non_visual_attempt_count = EXCLUDED.non_visual_attempt_count,
    non_visual_first_try_rate = EXCLUDED.non_visual_first_try_rate,
    easy_attempt_count = EXCLUDED.easy_attempt_count,
    easy_slip_count = EXCLUDED.easy_slip_count,
    easy_slip_rate = EXCLUDED.easy_slip_rate,
    hard_attempt_count = EXCLUDED.hard_attempt_count,
    hard_first_try_rate = EXCLUDED.hard_first_try_rate,
    handwriting_error_counts = EXCLUDED.handwriting_error_counts,
    habit_tags = EXCLUDED.habit_tags,
    profile_confidence = EXCLUDED.profile_confidence,
    computed_at = now();

  -- 7) 유형별 숙달도 재산출 (교과 master_category + 사고력 thinking_category 통합)
  DELETE FROM public.student_node_mastery WHERE student_id = v_sid;

  CREATE TEMP TABLE IF NOT EXISTS pg_temp.tmp_s0_node_obs (
    node_id text,
    domain_track text,
    unit_title text,
    node_title text,
    qid text,
    code text,
    first_ok boolean,
    final_ok boolean,
    credit double precision,
    expected_p double precision,
    graded_at timestamptz
  ) ON COMMIT DROP;
  TRUNCATE TABLE pg_temp.tmp_s0_node_obs;

  -- 7-A. 교과 단원·유형 매핑 (master_item -> master_category)
  IF to_regclass('public.master_category') IS NOT NULL THEN
    INSERT INTO pg_temp.tmp_s0_node_obs (
      node_id, domain_track, unit_title, node_title,
      qid, code, first_ok, final_ok, credit, expected_p, graded_at
    )
    SELECT
      mc.category_id AS node_id,
      'CURRICULUM' AS domain_track,
      concat_ws(' · ', NULLIF(btrim(mc.depth2), ''), COALESCE(NULLIF(btrim(mc.depth4), ''), NULLIF(btrim(mc.depth3), ''), '교과 단원')) AS unit_title,
      COALESCE(NULLIF(btrim(mc.depth7), ''), NULLIF(btrim(mc.depth6), ''), NULLIF(btrim(mc.depth5), ''), mc.category_id) AS node_title,
      o.qid, o.code, o.first_ok, o.final_ok, o.credit, o.expected_p, o.graded_at
    FROM pg_temp.tmp_s0_obs o
    LEFT JOIN public.master_item mi ON o.taxonomy_id IS NOT NULL AND mi.item_id = o.taxonomy_id
    JOIN public.master_category mc ON mc.category_id = COALESCE(mi.category_id, o.taxonomy_id)
    WHERE o.taxonomy_id IS NOT NULL AND o.taxonomy_id <> '';
  END IF;

  -- 7-B. 사고력 98개 유형 매핑 (thk_taxonomy_id -> thinking_category)
  IF v_has_thk_cat THEN
    INSERT INTO pg_temp.tmp_s0_node_obs (
      node_id, domain_track, unit_title, node_title,
      qid, code, first_ok, final_ok, credit, expected_p, graded_at
    )
    SELECT
      tc.category_id AS node_id,
      'THINKING' AS domain_track,
      concat_ws(' > ', NULLIF(btrim(tc.depth1), ''), NULLIF(btrim(tc.depth2), '')) AS unit_title,
      tc.depth3 AS node_title,
      o.qid, o.code, o.first_ok, o.final_ok, o.credit, o.expected_p, o.graded_at
    FROM pg_temp.tmp_s0_obs o
    JOIN public.thinking_category tc ON tc.category_id = o.thk_id
    WHERE o.thk_id IS NOT NULL AND o.thk_id <> '';
  END IF;

  WITH node_agg AS (
    SELECT
      no.node_id,
      max(no.domain_track) AS domain_track,
      max(no.unit_title) AS unit_title,
      max(no.node_title) AS node_title,
      count(*)::integer AS n_cnt,
      count(*) FILTER (WHERE no.first_ok)::integer AS first_cnt,
      count(*) FILTER (WHERE NOT no.first_ok)::integer AS wrong_cnt,
      count(*) FILTER (WHERE NOT no.first_ok AND no.code = 'RO')::integer AS ro_cnt,
      count(*) FILTER (WHERE NOT no.first_ok AND no.code = 'TO')::integer AS to_cnt,
      count(*) FILTER (WHERE NOT no.first_ok AND no.code = 'TX')::integer AS tx_cnt,
      count(*) FILTER (WHERE NOT no.first_ok AND no.code = 'TC')::integer AS tc_cnt,
      count(*) FILTER (WHERE NOT no.first_ok AND no.code IN ('X', 'B', '☆', 'q'))::integer AS xb_cnt,
      round((count(*) FILTER (WHERE no.first_ok)::numeric * 100.0) / count(*), 1) AS first_rate,
      round((count(*) FILTER (WHERE no.final_ok)::numeric * 100.0) / count(*), 1) AS final_rate,
      round((avg(no.expected_p) * 100.0)::numeric, 1) AS avg_exp_rate,
      avg(no.expected_p) AS avg_exp_p,
      sum(no.credit) AS credit_sum,
      count(*) FILTER (WHERE no.graded_at >= v_recent_cutoff)::integer AS rec_n,
      CASE WHEN count(*) FILTER (WHERE no.graded_at >= v_recent_cutoff) > 0
        THEN round((count(*) FILTER (WHERE no.graded_at >= v_recent_cutoff AND no.first_ok)::numeric * 100.0)
                   / count(*) FILTER (WHERE no.graded_at >= v_recent_cutoff), 1)
        ELSE NULL END AS rec_rate,
      CASE WHEN count(*) FILTER (WHERE no.graded_at < v_recent_cutoff) > 0
        THEN round((count(*) FILTER (WHERE no.graded_at < v_recent_cutoff AND no.first_ok)::numeric * 100.0)
                   / count(*) FILTER (WHERE no.graded_at < v_recent_cutoff), 1)
        ELSE NULL END AS prev_rate,
      coalesce(
        (
          SELECT array_agg(sub.qid ORDER BY sub.latest_wrong DESC)
          FROM (
            SELECT DISTINCT ON (w.qid) w.qid, w.graded_at AS latest_wrong
            FROM pg_temp.tmp_s0_node_obs w
            WHERE w.node_id = no.node_id AND NOT w.first_ok
            ORDER BY w.qid, w.graded_at DESC
            LIMIT 4
          ) sub
        ),
        ARRAY[]::text[]
      ) AS evidence_qids,
      max(no.graded_at) AS last_prac,
      max(no.graded_at) FILTER (WHERE NOT no.first_ok) AS last_wrong
    FROM pg_temp.tmp_s0_node_obs no
    GROUP BY no.node_id
  ),
  scored AS (
    SELECT
      na.*,
      round(
        (
          100.0 * LEAST(
            0.99::double precision,
            GREATEST(
              0.02::double precision,
              ((na.credit_sum + 3.0 * na.avg_exp_p) / (na.n_cnt + 3.0))
              + 0.35 * (((na.credit_sum + 3.0 * na.avg_exp_p) / (na.n_cnt + 3.0)) - na.avg_exp_p)
            )
          )
        )::numeric,
        1
      ) AS m_score
    FROM node_agg na
  )
  INSERT INTO public.student_node_mastery (
    student_id, node_id, tenant_id, domain_track, unit_title, node_title,
    attempt_count, first_try_correct_count, wrong_count,
    ro_count, to_count, tx_count, tc_count, x_b_count,
    first_try_rate, final_resolve_rate, avg_expected_rate, mastery_score,
    recent_30d_attempts, recent_30d_first_rate, trend_delta,
    diagnosis_status, evidence_question_ids, last_practiced_at, last_wrong_at, computed_at
  )
  SELECT
    v_sid,
    sc.node_id,
    v_tenant_id,
    sc.domain_track,
    sc.unit_title,
    sc.node_title,
    sc.n_cnt,
    sc.first_cnt,
    sc.wrong_cnt,
    sc.ro_cnt,
    sc.to_cnt,
    sc.tx_cnt,
    sc.tc_cnt,
    sc.xb_cnt,
    sc.first_rate,
    sc.final_rate,
    sc.avg_exp_rate,
    sc.m_score,
    sc.rec_n,
    sc.rec_rate,
    CASE
      WHEN sc.rec_rate IS NOT NULL AND sc.prev_rate IS NOT NULL
      THEN round(sc.rec_rate - sc.prev_rate, 1)
      ELSE NULL
    END AS trend_delta,
    CASE
      WHEN sc.n_cnt < 3 THEN 'HOLD_LOW_SAMPLE'
      WHEN sc.wrong_cnt >= 3 AND (sc.m_score < 48.0 OR sc.first_rate < 50.0) THEN 'WEAK'
      WHEN sc.n_cnt >= 5 AND sc.m_score >= 78.0 AND sc.first_rate >= 80.0 THEN 'MASTERED'
      WHEN sc.m_score < 60.0 OR sc.first_rate < 65.0 THEN 'WATCH'
      ELSE 'STABLE'
    END AS diagnosis_status,
    sc.evidence_qids,
    sc.last_prac,
    sc.last_wrong,
    now()
  FROM scored sc;

  GET DIAGNOSTICS v_node_count = ROW_COUNT;

  -- 7-C. 온톨로지 선수 유형(PREREQUISITE) 연결선이 있으면 자동 매핑
  IF v_has_onto_edge AND v_node_count > 0 THEN
    EXECUTE $q_edge$
      UPDATE public.student_node_mastery snm
         SET prerequisite_node_id = sub.from_node_id,
             prerequisite_title = sub.prereq_title
        FROM (
          SELECT DISTINCT ON (e.to_node_id)
            e.to_node_id,
            e.from_node_id,
            n.title AS prereq_title
          FROM public.math_ontology_edge e
          JOIN public.math_ontology_node n ON n.node_id = e.from_node_id
          WHERE e.relation_type IN ('PREREQUISITE', 'CURRICULUM_BRIDGE')
          ORDER BY e.to_node_id, e.expert_weight DESC
        ) sub
       WHERE snm.student_id = $1
         AND snm.node_id = sub.to_node_id
    $q_edge$
    USING v_sid;
  END IF;

  RETURN jsonb_build_object(
    'student_id', v_sid,
    'include_diagnostic', v_inc_diag,
    'total_attempts', v_total,
    'node_count', v_node_count,
    'profile_confidence', v_confidence,
    'computed_at', now()
  );
END;
$s0_refresh$;

REVOKE ALL ON FUNCTION public.refresh_student_learning_profile(text, integer, boolean) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.refresh_student_learning_profile(text, integer, boolean) TO authenticated, service_role;

-- ============================================================================
-- 7. 교직원용 학생 진단 개요 뷰 & "이 진단 맞나요?" 검증 합의율 통계 뷰
-- ============================================================================

CREATE OR REPLACE VIEW public.v_student_diagnosis_overview
WITH (security_invoker = true)
AS
SELECT
  s.student_id::text AS student_id,
  s.tenant_id,
  s.name AS student_name,
  s.grade,
  s.status AS student_status,
  sps.profile_confidence,
  sps.total_attempts,
  sps.first_try_rate,
  sps.final_resolve_rate,
  sps.self_recovery_rate,
  sps.hint_dependency_rate,
  sps.hint_effectiveness_rate,
  sps.teacher_intervention_rate,
  sps.theta_logit,
  sps.habit_tags,
  sps.teacher_observation_tags,
  sps.teacher_observation_memo,
  coalesce(nm.weak_node_count, 0) AS weak_node_count,
  coalesce(nm.mastered_node_count, 0) AS mastered_node_count,
  fb.latest_verdict,
  fb.latest_verdict_by,
  fb.latest_verdict_at,
  sps.computed_at
FROM public.student s
JOIN public.student_profile_summary sps ON sps.student_id = s.student_id::text
LEFT JOIN (
  SELECT
    student_id,
    count(*) FILTER (WHERE diagnosis_status = 'WEAK')::integer AS weak_node_count,
    count(*) FILTER (WHERE diagnosis_status = 'MASTERED')::integer AS mastered_node_count
  FROM public.student_node_mastery
  GROUP BY student_id
) nm ON nm.student_id = sps.student_id
LEFT JOIN LATERAL (
  SELECT
    f.verdict AS latest_verdict,
    f.instructor_name AS latest_verdict_by,
    f.updated_at AS latest_verdict_at
  FROM public.student_diagnosis_feedback f
  WHERE f.student_id = sps.student_id
    AND f.target_scope = 'OVERALL'
  ORDER BY f.updated_at DESC
  LIMIT 1
) fb ON true;

CREATE OR REPLACE VIEW public.v_stage0_validation_metrics
WITH (security_invoker = true)
AS
SELECT
  f.tenant_id,
  count(*)::integer AS total_feedback_count,
  count(DISTINCT f.student_id)::integer AS validated_student_count,
  count(*) FILTER (WHERE f.verdict = 'ACCURATE')::integer AS accurate_count,
  count(*) FILTER (WHERE f.verdict = 'PARTIAL')::integer AS partial_count,
  count(*) FILTER (WHERE f.verdict = 'INACCURATE')::integer AS inaccurate_count,
  CASE WHEN count(*) > 0
    THEN round((count(*) FILTER (WHERE f.verdict = 'ACCURATE')::numeric * 100.0) / count(*), 1)
    ELSE NULL END AS exact_agreement_pct,
  CASE WHEN count(*) > 0
    THEN round(((count(*) FILTER (WHERE f.verdict = 'ACCURATE')::numeric + 0.5 * count(*) FILTER (WHERE f.verdict = 'PARTIAL')::numeric) * 100.0) / count(*), 1)
    ELSE NULL END AS weighted_agreement_pct,
  count(*) FILTER (WHERE f.disagreement_reason = 'QUESTION_OR_ANSWER_ERROR')::integer AS answer_error_feedback_count
FROM public.student_diagnosis_feedback f
GROUP BY f.tenant_id;

REVOKE ALL ON public.v_student_diagnosis_overview FROM PUBLIC, anon;
REVOKE ALL ON public.v_stage0_validation_metrics FROM PUBLIC, anon;
GRANT SELECT ON public.v_student_diagnosis_overview TO authenticated, service_role;
GRANT SELECT ON public.v_stage0_validation_metrics TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
