-- ============================================================================
-- LOGICA V2.1: 보안 잠금 + 공식 정답지 대조 검증 스키마
--
-- [1] 보안: 오답 기록·보상 환류 RPC를 서버(service_role) 전용으로 잠금
--     - PostgreSQL 함수는 기본적으로 PUBLIC에 EXECUTE 권한이 열려 있으므로 PUBLIC부터 회수
--     - 학생 패드는 Supabase 익명 키(anon)로 접속하므로, anon 실행 허용 시 누구나 오답 로그를 위조·도배 가능했음
-- [2] 플레이북 시행 횟수 원자적 증가 RPC (읽고-더하고-쓰기 경합 제거)
-- [3] 공식 정답지 대조 검증 컬럼 · 검토 대기열 뷰 · 대조 배치 기록 테이블
--
-- 선행 조건: 20261209150500_ai_tutor_and_edition_v2.sql 적용 후 실행
-- 100% 멱등성: 중복 실행 안전
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. 오답 기록 / 보상 환류 RPC 권한 잠금 (service_role 전용)
-- ============================================================================

DO $$
BEGIN
  IF to_regprocedure('public.log_student_mistake_and_match_pattern(text, text, text, text, text, text, bigint, text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.log_student_mistake_and_match_pattern(text, text, text, text, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.log_student_mistake_and_match_pattern(text, text, text, text, text, text, bigint, text) TO service_role;
  END IF;

  IF to_regprocedure('public.record_tutor_outcome(text, text, text)') IS NOT NULL THEN
    REVOKE ALL ON FUNCTION public.record_tutor_outcome(text, text, text) FROM PUBLIC, anon, authenticated;
    GRANT EXECUTE ON FUNCTION public.record_tutor_outcome(text, text, text) TO service_role;
  END IF;
END $$;

-- ============================================================================
-- 2. 힌트 제공 기록 원자적 RPC (플레이북 시행 횟수 +1 및 최근 오답 로그에 플레이북 연결)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.attach_hint_to_latest_mistake(
  p_student_id text,
  p_question_id text,
  p_playbook_id uuid,
  p_hint_stage integer DEFAULT 1
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $attach_hint$
DECLARE
  v_mistake_id bigint;
BEGIN
  IF p_playbook_id IS NOT NULL THEN
    UPDATE public.tutor_playbook
       SET total_trials = total_trials + 1,
           updated_at = now()
     WHERE playbook_id = p_playbook_id;
  END IF;

  IF p_student_id IS NOT NULL AND btrim(p_student_id) <> ''
     AND p_question_id IS NOT NULL AND btrim(p_question_id) <> '' THEN
    UPDATE public.student_mistake_log sml
       SET playbook_id_used = COALESCE(p_playbook_id, sml.playbook_id_used),
           hint_stage_shown = GREATEST(sml.hint_stage_shown, COALESCE(p_hint_stage, 1))
     WHERE sml.mistake_id = (
       SELECT s2.mistake_id
         FROM public.student_mistake_log s2
        WHERE s2.student_id = btrim(p_student_id)
          AND s2.question_id = btrim(p_question_id)
          AND s2.resolution_code IS NULL
        ORDER BY s2.created_at DESC
        LIMIT 1
     )
    RETURNING sml.mistake_id INTO v_mistake_id;
  END IF;

  RETURN jsonb_build_object('attached', v_mistake_id IS NOT NULL, 'mistake_id', v_mistake_id);
END;
$attach_hint$;

REVOKE ALL ON FUNCTION public.attach_hint_to_latest_mistake(text, text, uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.attach_hint_to_latest_mistake(text, text, uuid, integer) TO service_role;

-- ============================================================================
-- 3. 공식 정답지 대조 검증 컬럼 (question_db)
-- ============================================================================
--  official_answer             : 출판사 공식 정답지에서 가져온 정답 (최우선 기준)
--  ai_answer                   : AI가 풀어서 낸 정답 (감사·비교용 보존)
--  answer_source               : 현재 answer 컬럼 값의 출처
--  answer_verification_status  : 대조 결과
--      UNVERIFIED       아직 대조하지 않음 (기존 문항 기본값)
--      MATCH_EXACT      AI 정답 = 공식 정답 (문자 그대로 일치)
--      MATCH_EQUIVALENT 표기만 다르고 수학적으로 같음 (1/2 = 0.5 = \frac{1}{2})
--      MISMATCH         AI 정답 ≠ 공식 정답 → 해설·힌트 재생성 대상
--      NEEDS_HUMAN      서술형·작도·"풀이 참조" 등 자동 비교 불가
--      NO_OFFICIAL      공식 정답지에서 해당 문항을 찾지 못함
--      HUMAN_RESOLVED   검수자가 최종 확인 완료
--  solution_grounded           : 해설·힌트가 공식 정답을 기준으로 작성(또는 재생성)되었는지

ALTER TABLE public.question_db
  ADD COLUMN IF NOT EXISTS official_answer text,
  ADD COLUMN IF NOT EXISTS ai_answer text,
  ADD COLUMN IF NOT EXISTS answer_source text,
  ADD COLUMN IF NOT EXISTS answer_verification_status text NOT NULL DEFAULT 'UNVERIFIED',
  ADD COLUMN IF NOT EXISTS answer_verification_note text,
  ADD COLUMN IF NOT EXISTS answer_verified_at timestamptz,
  ADD COLUMN IF NOT EXISTS answer_verified_by text,
  ADD COLUMN IF NOT EXISTS solution_grounded boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_question_db_answer_verification_status'
  ) THEN
    ALTER TABLE public.question_db
      ADD CONSTRAINT chk_question_db_answer_verification_status
      CHECK (answer_verification_status IN (
        'UNVERIFIED', 'MATCH_EXACT', 'MATCH_EQUIVALENT', 'MISMATCH',
        'NEEDS_HUMAN', 'NO_OFFICIAL', 'HUMAN_RESOLVED'
      ));
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_question_db_answer_source'
  ) THEN
    ALTER TABLE public.question_db
      ADD CONSTRAINT chk_question_db_answer_source
      CHECK (answer_source IS NULL OR answer_source IN ('OFFICIAL_KEY', 'AI', 'TEACHER'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_question_db_answer_verification
  ON public.question_db (answer_verification_status)
  WHERE answer_verification_status IN ('MISMATCH', 'NEEDS_HUMAN', 'NO_OFFICIAL', 'UNVERIFIED');

-- ============================================================================
-- 4. 공식 정답지 대조 배치 기록 (어떤 정답지 파일로 언제 몇 건을 대조했는지 감사 추적)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.answer_key_batch (
  batch_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  book_name text NOT NULL,
  edition_code text,
  answer_key_source text NOT NULL,
  total_count integer NOT NULL DEFAULT 0,
  match_exact_count integer NOT NULL DEFAULT 0,
  match_equivalent_count integer NOT NULL DEFAULT 0,
  mismatch_count integer NOT NULL DEFAULT 0,
  needs_human_count integer NOT NULL DEFAULT 0,
  no_official_count integer NOT NULL DEFAULT 0,
  regenerated_count integer NOT NULL DEFAULT 0,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.answer_key_batch IS '공식 정답지 대조 검증 배치 이력 (교재·판본·정답지 파일 단위 통계)';

ALTER TABLE public.answer_key_batch ENABLE ROW LEVEL SECURITY;
GRANT SELECT, INSERT, UPDATE ON public.answer_key_batch TO authenticated, service_role;

DROP POLICY IF EXISTS answer_key_batch_staff_all ON public.answer_key_batch;
CREATE POLICY answer_key_batch_staff_all
  ON public.answer_key_batch
  FOR ALL
  TO authenticated
  USING (public.is_super_or_hq_staff() OR public.is_active_instructor())
  WITH CHECK (public.is_super_or_hq_staff() OR public.is_active_instructor());

-- ============================================================================
-- 5. 검수 대기열 뷰 (불일치 · 사람 확인 필요 · 공식 정답 누락 문항만 모아보기)
-- ============================================================================

CREATE OR REPLACE VIEW public.answer_verification_queue
WITH (security_invoker = true)
AS
SELECT
  q.question_id,
  coalesce(q.book_name, q.source_book_name) AS book_name,
  q.final_printed_page,
  q.question_number,
  q.sub_num,
  q.question,
  q.official_answer,
  q.ai_answer,
  q.answer,
  q.answer_verification_status,
  q.answer_verification_note,
  q.solution_grounded,
  q.image_url,
  q.updated_at
FROM public.question_db q
WHERE q.answer_verification_status IN ('MISMATCH', 'NEEDS_HUMAN', 'NO_OFFICIAL');

GRANT SELECT ON public.answer_verification_queue TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
