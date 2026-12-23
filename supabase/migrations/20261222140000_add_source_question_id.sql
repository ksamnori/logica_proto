-- ============================================================================
-- public.question_db 출처 원본 문항 추적 컬럼(source_question_id) 및 부분 B-Tree 색인 추가
--
-- 목적:
-- 1) 직접 복제(CLONE) · 수동 크롭 추가(HUMAN_CROP) · AI 쌍둥이/유사 생성(AI_GENERATED) 시
--    참조한 최초 원본 문항의 question_id 를 단일 정규 컬럼(source_question_id)에 기록합니다.
-- 2) 기존 컬럼과의 역할 분리:
--    - origin_question_id : 교재 판본 개편 시 구판 문항을 대체(REVISION_OF -> 구판 자동 숨김)하는 계보 전용
--    - parent_question_id : 1-(1), 1-(2) 등 공통 발문/이미지 하위 소문항 묶음 전용
--    - source_question_id : 복제·쌍둥이·유사 파생 문항의 출처 원본 문항 추적 전용 (원본/파생 모두 독립 노출)
-- 3) 원본 문항이 추후 숨김/폐기/삭제되더라도 이미 검수·축적된 파생 문항 자산이 연쇄 삭제되거나
--    외래키 오류(23503)로 막히지 않도록 CASCADE / RESTRICT 하드 FK 제약을 두지 않습니다.
-- ============================================================================

BEGIN;

-- 1) 컬럼 추가 (멱등 실행 보장)
ALTER TABLE public.question_db
  ADD COLUMN IF NOT EXISTS source_question_id text,
  ADD COLUMN IF NOT EXISTS item_id text,
  ADD COLUMN IF NOT EXISTS target_grade_code text;

COMMENT ON COLUMN public.question_db.source_question_id IS
  '직접 복제·수동 크롭·AI 파생(쌍둥이/유사) 생성 시 참조한 최초 원본 문항 ID (구판 대체용 origin_question_id 및 소문항 묶음용 parent_question_id 와 분리, 연쇄 삭제 방지를 위해 하드 FK 미설정)';

-- 2) 기존 AI 생성·수동 크롭·복제 파생 문항의 source_question_id 안전 백필 및 루트 평탄화(Root Flattening)
DO $backfill$
DECLARE
  v_pass integer;
BEGIN
  -- 잠금 가드 트리거 우회 및 불필요한 백필 감사 로그 생성 억제
  PERFORM set_config('logica.allow_locked_edit', 'on', true);
  PERFORM set_config('logica.skip_trigger_revision_log', 'on', true);

  -- 2-1) raw_source_tags.generated_from.question_id 에 명시된 출처 ID 백필
  UPDATE public.question_db AS q
  SET source_question_id = REGEXP_REPLACE(
        BTRIM(q.raw_source_tags->'generated_from'->>'question_id'),
        '_added_[0-9]+$',
        ''
      )
  WHERE q.source_question_id IS NULL
    AND q.raw_source_tags IS NOT NULL
    AND jsonb_typeof(q.raw_source_tags) = 'object'
    AND q.raw_source_tags ? 'generated_from'
    AND jsonb_typeof(q.raw_source_tags->'generated_from') = 'object'
    AND COALESCE(BTRIM(q.raw_source_tags->'generated_from'->>'question_id'), '') <> ''
    AND LOWER(BTRIM(q.raw_source_tags->'generated_from'->>'question_id')) NOT IN ('null', 'undefined', 'none')
    AND REGEXP_REPLACE(
          BTRIM(q.raw_source_tags->'generated_from'->>'question_id'),
          '_added_[0-9]+$',
          ''
        ) <> q.question_id::text;

  -- 2-2) question_relation 테이블(TWIN_OF / SIMILAR_TO 중 LEGACY_BACKFILL 제외) 보조 백필
  IF to_regclass('public.question_relation') IS NOT NULL THEN
    UPDATE public.question_db AS q
    SET source_question_id = rel.to_question_id
    FROM (
      SELECT DISTINCT ON (r.from_question_id)
        r.from_question_id,
        BTRIM(r.to_question_id) AS to_question_id
      FROM public.question_relation AS r
      WHERE r.relation_type IN ('TWIN_OF', 'SIMILAR_TO')
        AND COALESCE(UPPER(BTRIM(r.source)), '') <> 'LEGACY_BACKFILL'
        AND COALESCE(BTRIM(r.from_question_id), '') <> ''
        AND COALESCE(BTRIM(r.to_question_id), '') <> ''
        AND BTRIM(r.from_question_id) <> BTRIM(r.to_question_id)
      ORDER BY r.from_question_id,
               CASE WHEN r.relation_type = 'TWIN_OF' THEN 0 ELSE 1 END,
               r.created_at ASC NULLS LAST
    ) AS rel
    WHERE q.source_question_id IS NULL
      AND q.question_id::text = rel.from_question_id
      AND rel.to_question_id <> q.question_id::text;
  END IF;

  -- 2-3) 다단계 파생 체인(A -> A' -> A'')을 최초 루트 원본(A)으로 최대 3단계 평탄화 (순환 참조 원천 차단)
  FOR v_pass IN 1..3 LOOP
    UPDATE public.question_db AS c
    SET source_question_id = BTRIM(p.source_question_id)
    FROM public.question_db AS p
    WHERE c.source_question_id IS NOT NULL
      AND p.question_id::text = c.source_question_id
      AND p.source_question_id IS NOT NULL
      AND BTRIM(p.source_question_id) <> ''
      AND BTRIM(p.source_question_id) <> c.question_id::text
      AND BTRIM(p.source_question_id) <> c.source_question_id;
    EXIT WHEN NOT FOUND;
  END LOOP;

  -- 혹시 모를 자기참조(source_question_id = question_id) 방어 정리
  UPDATE public.question_db
  SET source_question_id = NULL
  WHERE source_question_id IS NOT NULL
    AND (
      BTRIM(source_question_id) = ''
      OR LOWER(BTRIM(source_question_id)) IN ('null', 'undefined', 'none')
      OR BTRIM(source_question_id) = question_id::text
    );

  PERFORM set_config('logica.allow_locked_edit', 'off', true);
  PERFORM set_config('logica.skip_trigger_revision_log', 'off', true);
END;
$backfill$;

-- 3) 파생 문항 역추적용 부분 B-Tree 색인 (원본 교재 문항은 NULL 이므로 인덱스 크기 최소화 + 모든 = / IN 쿼리 적중)
CREATE INDEX IF NOT EXISTS idx_question_db_source_question_id
  ON public.question_db (source_question_id)
  WHERE source_question_id IS NOT NULL;

-- 4) 권한 검증 완료된 서버 전용 인플레이스 패치 RPC 최신화
--    (기존 컬럼 100% 유지 + item_id, target_grade_code, source_question_id 통합 지원)
CREATE OR REPLACE FUNCTION public.authorized_apply_question_patch(
  p_question_id text,
  p_patch jsonb
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $authpatch$
BEGIN
  PERFORM set_config('logica.allow_locked_edit', 'on', true);
  PERFORM set_config('logica.skip_trigger_revision_log', 'on', true);

  UPDATE public.question_db
  SET question            = CASE WHEN p_patch ? 'question'            THEN p_patch->>'question'            ELSE question END,
      question_2          = CASE WHEN p_patch ? 'question_2'          THEN p_patch->>'question_2'          ELSE question_2 END,
      answer              = CASE WHEN p_patch ? 'answer'              THEN p_patch->>'answer'              ELSE answer END,
      options             = CASE WHEN p_patch ? 'options'             THEN CASE WHEN jsonb_typeof(p_patch->'options') = 'null' THEN NULL::jsonb ELSE p_patch->'options' END ELSE options END,
      explanation         = CASE WHEN p_patch ? 'explanation'         THEN p_patch->>'explanation'         ELSE explanation END,
      solution            = CASE WHEN p_patch ? 'solution'            THEN p_patch->>'solution'            ELSE solution END,
      step_1_concept      = CASE WHEN p_patch ? 'step_1_concept'      THEN p_patch->>'step_1_concept'      ELSE step_1_concept END,
      step_2_approach     = CASE WHEN p_patch ? 'step_2_approach'     THEN p_patch->>'step_2_approach'     ELSE step_2_approach END,
      step_3_process      = CASE WHEN p_patch ? 'step_3_process'      THEN p_patch->>'step_3_process'      ELSE step_3_process END,
      step_4_conclusion   = CASE WHEN p_patch ? 'step_4_conclusion'   THEN p_patch->>'step_4_conclusion'   ELSE step_4_conclusion END,
      image_url           = CASE WHEN p_patch ? 'image_url'           THEN p_patch->>'image_url'           ELSE image_url END,
      image_2_url         = CASE WHEN p_patch ? 'image_2_url'         THEN p_patch->>'image_2_url'         ELSE image_2_url END,
      answer_image_url    = CASE WHEN p_patch ? 'answer_image_url'    THEN p_patch->>'answer_image_url'    ELSE answer_image_url END,
      answer_image_2_url  = CASE WHEN p_patch ? 'answer_image_2_url'  THEN p_patch->>'answer_image_2_url'  ELSE answer_image_2_url END,
      image_box           = CASE WHEN p_patch ? 'image_box'           THEN CASE WHEN jsonb_typeof(p_patch->'image_box') = 'null' THEN NULL::jsonb ELSE p_patch->'image_box' END ELSE image_box END,
      image_2_box         = CASE WHEN p_patch ? 'image_2_box'         THEN p_patch->>'image_2_box'         ELSE image_2_box END,
      answer_image_box    = CASE WHEN p_patch ? 'answer_image_box'    THEN CASE WHEN jsonb_typeof(p_patch->'answer_image_box') = 'null' THEN NULL::jsonb ELSE p_patch->'answer_image_box' END ELSE answer_image_box END,
      has_visual          = CASE WHEN p_patch ? 'has_visual'          THEN COALESCE(NULLIF(BTRIM(p_patch->>'has_visual'), '')::boolean, false) ELSE has_visual END,
      visual_desc         = CASE WHEN p_patch ? 'visual_desc'         THEN p_patch->>'visual_desc'         ELSE visual_desc END,
      difficulty          = CASE WHEN p_patch ? 'difficulty'          THEN p_patch->>'difficulty'          ELSE difficulty END,
      solving_probability = CASE WHEN p_patch ? 'solving_probability' THEN ROUND(NULLIF(BTRIM(p_patch->>'solving_probability'), '')::numeric)::integer ELSE solving_probability END,
      final_printed_page  = CASE WHEN p_patch ? 'final_printed_page'  THEN NULLIF(BTRIM(p_patch->>'final_printed_page'), '') ELSE final_printed_page END,
      detected_page_num   = CASE WHEN p_patch ? 'detected_page_num'   THEN NULLIF(BTRIM(p_patch->>'detected_page_num'), '')::integer ELSE detected_page_num END,
      question_number     = CASE WHEN p_patch ? 'question_number'     THEN p_patch->>'question_number'     ELSE question_number END,
      sub_num             = CASE WHEN p_patch ? 'sub_num'             THEN COALESCE(NULLIF(BTRIM(p_patch->>'sub_num'), '')::integer, 0) ELSE sub_num END,
      sub_sub_num         = CASE WHEN p_patch ? 'sub_sub_num'         THEN NULLIF(BTRIM(p_patch->>'sub_sub_num'), '')::integer ELSE sub_sub_num END,
      taxonomy_id         = CASE WHEN p_patch ? 'taxonomy_id'         THEN p_patch->>'taxonomy_id'         ELSE taxonomy_id END,
      item_id             = CASE WHEN p_patch ? 'item_id'             THEN NULLIF(BTRIM(p_patch->>'item_id'), '')             ELSE item_id END,
      taxonomy_name       = CASE WHEN p_patch ? 'taxonomy_name'       THEN p_patch->>'taxonomy_name'       ELSE taxonomy_name END,
      sub_taxonomy_id     = CASE WHEN p_patch ? 'sub_taxonomy_id'     THEN p_patch->>'sub_taxonomy_id'     ELSE sub_taxonomy_id END,
      sub_taxonomy_name   = CASE WHEN p_patch ? 'sub_taxonomy_name'   THEN p_patch->>'sub_taxonomy_name'   ELSE sub_taxonomy_name END,
      thk_taxonomy_id     = CASE WHEN p_patch ? 'thk_taxonomy_id'     THEN p_patch->>'thk_taxonomy_id'     ELSE thk_taxonomy_id END,
      thk_taxonomy_name   = CASE WHEN p_patch ? 'thk_taxonomy_name'   THEN p_patch->>'thk_taxonomy_name'   ELSE thk_taxonomy_name END,
      target_grade_code   = CASE WHEN p_patch ? 'target_grade_code'   THEN NULLIF(BTRIM(p_patch->>'target_grade_code'), '')   ELSE target_grade_code END,
      source_question_id  = CASE WHEN p_patch ? 'source_question_id'  THEN NULLIF(BTRIM(p_patch->>'source_question_id'), '')  ELSE source_question_id END,
      book_name           = CASE WHEN p_patch ? 'book_name'           THEN p_patch->>'book_name'           ELSE book_name END,
      source_book_name    = CASE WHEN p_patch ? 'source_book_name'    THEN p_patch->>'source_book_name'    ELSE source_book_name END,
      is_hidden           = CASE WHEN p_patch ? 'is_hidden'           THEN COALESCE(NULLIF(BTRIM(p_patch->>'is_hidden'), '')::boolean, false) ELSE is_hidden END,
      is_human_verified   = CASE WHEN p_patch ? 'is_human_verified'   THEN COALESCE(NULLIF(BTRIM(p_patch->>'is_human_verified'), '')::boolean, false) ELSE is_human_verified END,
      raw_source_tags     = CASE WHEN p_patch ? 'raw_source_tags'     THEN CASE WHEN jsonb_typeof(p_patch->'raw_source_tags') = 'null' THEN NULL::jsonb ELSE p_patch->'raw_source_tags' END ELSE raw_source_tags END,
      updated_at          = now()
  WHERE question_id::text = p_question_id;

  PERFORM set_config('logica.allow_locked_edit', 'off', true);
  PERFORM set_config('logica.skip_trigger_revision_log', 'off', true);
END;
$authpatch$;

REVOKE ALL ON FUNCTION public.authorized_apply_question_patch(text, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.authorized_apply_question_patch(text, jsonb) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
