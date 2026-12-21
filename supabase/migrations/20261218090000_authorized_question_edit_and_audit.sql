-- ============================================================================
-- 권한 보유 교직원 인플레이스 문항 수정 및 최고관리자 무로그 지원 RPC (선택 적용 · 멱등)
-- - 권한(action_edit_question 또는 최고관리자)이 서버에서 검증된 요청에 대해,
--   잠긴 문항(content_locked=true)도 새 문항 복제 없이 제자리에서 모든 컬럼(이미지 비움 포함)을
--   안전하게 수정할 수 있도록 지원합니다.
-- - 감사 이력(question_revision_log)은 서버 애플리케이션 계층(questionMutationAuditServer.ts)이
--   누가·언제·어디서·무엇을·어떻게 고쳤는지 상세 비교 정보와 함께 단일 행으로 기록하며,
--   최고관리자(SUPER_ADMIN)의 수정은 트리거 로그를 포함해 어떤 이력도 남기지 않습니다.
-- ============================================================================

BEGIN;

-- 1) 잠금 보호 트리거 보강: 서버가 logica.skip_trigger_revision_log = 'on' 을 설정한 경우
--    트리거 내부의 중복 IMAGE_SWAP 자동 로그 삽입을 생략합니다.
CREATE OR REPLACE FUNCTION public.trg_fn_question_db_lock_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $guard$
DECLARE
  v_bypass boolean := coalesce(current_setting('logica.allow_locked_edit', true), '') = 'on';
  v_skip_log boolean := coalesce(current_setting('logica.skip_trigger_revision_log', true), '') = 'on';
  v_img_changed boolean;
BEGIN
  IF NOT coalesce(OLD.content_locked, false) THEN
    IF NEW.question IS DISTINCT FROM OLD.question THEN
      NEW.text_fingerprint := public.compute_question_text_fingerprint(NEW.question);
    END IF;
    RETURN NEW;
  END IF;

  IF NOT coalesce(NEW.content_locked, false) AND NOT v_bypass THEN
    RAISE EXCEPTION '잠긴 문항(%)은 직접 잠금 해제할 수 없습니다. 정정이 필요하면 correct_locked_question() 을 사용하세요.', OLD.question_id
      USING ERRCODE = 'P0001';
  END IF;

  IF (NEW.question IS DISTINCT FROM OLD.question
      OR NEW.answer IS DISTINCT FROM OLD.answer
      OR NEW.options IS DISTINCT FROM OLD.options)
     AND NOT v_bypass THEN
    RAISE EXCEPTION '학생 기록 또는 출간본에 연결된 잠긴 문항(%)입니다. 본문/정답을 바꾸려면 새 문항으로 만들고 REVISION_OF 로 연결하세요.', OLD.question_id
      USING ERRCODE = 'P0001';
  END IF;

  IF NEW.question IS DISTINCT FROM OLD.question THEN
    NEW.text_fingerprint := public.compute_question_text_fingerprint(NEW.question);
  END IF;

  v_img_changed := (NEW.image_url IS DISTINCT FROM OLD.image_url)
                OR (NEW.image_2_url IS DISTINCT FROM OLD.image_2_url);
  IF v_img_changed THEN
    IF NOT v_bypass
       AND OLD.visual_fingerprint IS NOT NULL
       AND NEW.visual_fingerprint IS NOT NULL
       AND NEW.visual_fingerprint <> OLD.visual_fingerprint THEN
      RAISE EXCEPTION '잠긴 문항(%)의 그림 구성이 다릅니다. 같은 그림의 화질 개선만 교체할 수 있습니다.', OLD.question_id
        USING ERRCODE = 'P0001';
    END IF;
    IF NOT v_bypass
       AND coalesce(btrim(OLD.image_url), '') <> ''
       AND coalesce(btrim(NEW.image_url), '') = '' THEN
      RAISE EXCEPTION '잠긴 문항(%)의 이미지를 비울 수 없습니다.', OLD.question_id
        USING ERRCODE = 'P0001';
    END IF;
    NEW.image_revision := coalesce(OLD.image_revision, 1) + 1;
    IF NOT v_skip_log THEN
      INSERT INTO public.question_revision_log (question_id, change_kind, old_values, new_values, reason)
      VALUES (
        OLD.question_id::text,
        'IMAGE_SWAP',
        jsonb_build_object('image_url', OLD.image_url, 'image_2_url', OLD.image_2_url, 'image_revision', OLD.image_revision),
        jsonb_build_object('image_url', NEW.image_url, 'image_2_url', NEW.image_2_url, 'image_revision', NEW.image_revision),
        'same visual_fingerprint image upgrade'
      );
    END IF;
  END IF;

  RETURN NEW;
END;
$guard$;

-- 2) 권한 검증 완료된 서버 전용 인플레이스 패치 RPC (이미지 삭제·본문·정답 통합 지원)
--    public.question_db 의 실제 컬럼 타입(final_printed_page: varchar, solving_probability: integer,
--    image_2_box: text, image_box/answer_image_box/options/raw_source_tags: jsonb 등)과 1:1 일치합니다.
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
      taxonomy_name       = CASE WHEN p_patch ? 'taxonomy_name'       THEN p_patch->>'taxonomy_name'       ELSE taxonomy_name END,
      sub_taxonomy_id     = CASE WHEN p_patch ? 'sub_taxonomy_id'     THEN p_patch->>'sub_taxonomy_id'     ELSE sub_taxonomy_id END,
      sub_taxonomy_name   = CASE WHEN p_patch ? 'sub_taxonomy_name'   THEN p_patch->>'sub_taxonomy_name'   ELSE sub_taxonomy_name END,
      thk_taxonomy_id     = CASE WHEN p_patch ? 'thk_taxonomy_id'     THEN p_patch->>'thk_taxonomy_id'     ELSE thk_taxonomy_id END,
      thk_taxonomy_name   = CASE WHEN p_patch ? 'thk_taxonomy_name'   THEN p_patch->>'thk_taxonomy_name'   ELSE thk_taxonomy_name END,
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
