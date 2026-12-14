-- ============================================================================
-- 인디자인/PDF 300dpi 신규 크롭 이미지 우선 덮어쓰기 RPC (service_role 전용)
-- - 구버전 저해상도 크롭 또는 이전 인제스트 크롭이 연결된 잠긴 문항(content_locked=true)에 대해,
--   본문/정답/보기는 절대 건드리지 않고 이미지 슬롯(image_url, image_2_url, visual_desc 등)만
--   새로 크롭된 고해상도 이미지로 교체하며 question_revision_log 에 이력을 남깁니다.
-- ============================================================================

CREATE OR REPLACE FUNCTION public.overwrite_question_images_from_ingest(
  p_question_id text,
  p_patch jsonb,
  p_changed_by text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $imgovw$
DECLARE
  v_old record;
  v_new_rev integer;
BEGIN
  IF coalesce(btrim(p_patch->>'image_url'), '') = '' THEN
    RAISE EXCEPTION '새 이미지 URL(image_url)이 비어 있어 덮어쓸 수 없습니다.';
  END IF;

  SELECT image_url, image_2_url, image_revision, visual_fingerprint
  INTO v_old
  FROM public.question_db
  WHERE question_id::text = p_question_id;

  IF NOT FOUND THEN
    RAISE EXCEPTION '문항(%)을 찾을 수 없습니다.', p_question_id;
  END IF;

  v_new_rev := coalesce(v_old.image_revision, 1) + 1;

  PERFORM set_config('logica.allow_locked_edit', 'on', true);

  UPDATE public.question_db
  SET has_visual         = true,
      image_url          = p_patch->>'image_url',
      image_box          = CASE WHEN p_patch ? 'image_box' THEN p_patch->'image_box' ELSE image_box END,
      image_type         = CASE WHEN p_patch ? 'image_type' THEN p_patch->>'image_type' ELSE image_type END,
      image_2_url        = CASE WHEN p_patch ? 'image_2_url' THEN NULLIF(btrim(coalesce(p_patch->>'image_2_url', '')), '') ELSE image_2_url END,
      image_2_box        = CASE WHEN p_patch ? 'image_2_box' THEN p_patch->'image_2_box' ELSE image_2_box END,
      image_2_type       = CASE WHEN p_patch ? 'image_2_type' THEN NULLIF(btrim(coalesce(p_patch->>'image_2_type', '')), '') ELSE image_2_type END,
      visual_desc        = CASE WHEN coalesce(btrim(p_patch->>'visual_desc'), '') <> '' THEN p_patch->>'visual_desc' ELSE visual_desc END,
      visual_fingerprint = CASE WHEN coalesce(btrim(p_patch->>'visual_fingerprint'), '') <> '' THEN p_patch->>'visual_fingerprint' ELSE visual_fingerprint END,
      source_fingerprint = CASE WHEN coalesce(btrim(p_patch->>'source_fingerprint'), '') <> '' THEN p_patch->>'source_fingerprint' ELSE source_fingerprint END,
      image_revision     = v_new_rev,
      updated_at         = now()
  WHERE question_id::text = p_question_id;

  PERFORM set_config('logica.allow_locked_edit', 'off', true);

  INSERT INTO public.question_revision_log (question_id, change_kind, old_values, new_values, reason, changed_by)
  VALUES (
    p_question_id,
    'IMAGE_SWAP',
    jsonb_build_object(
      'image_url', v_old.image_url,
      'image_2_url', v_old.image_2_url,
      'image_revision', v_old.image_revision,
      'visual_fingerprint', v_old.visual_fingerprint
    ),
    jsonb_build_object(
      'image_url', p_patch->>'image_url',
      'image_2_url', p_patch->>'image_2_url',
      'image_revision', v_new_rev,
      'visual_fingerprint', p_patch->>'visual_fingerprint'
    ),
    'manuscript ingest 300dpi image priority overwrite',
    p_changed_by
  );
END;
$imgovw$;

REVOKE ALL ON FUNCTION public.overwrite_question_images_from_ingest(text, jsonb, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.overwrite_question_images_from_ingest(text, jsonb, text) TO service_role;
