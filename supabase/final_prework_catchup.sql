-- ============================================================================
-- LOGICA 사전 정비 미반영 항목 일괄 동기화 + 즉시 검증 통합 SQL
-- 파일: supabase/final_prework_catchup.sql
--
-- [안전성 보장]
-- 이미 적용된 m09(RLS 1차), m10(RLS 2차), m12(비동기 큐), m13(2계층 멀티테넌트 분양)의
-- 최신 보안/권한 함수(is_super_or_hq_staff, resolve_hq_caller_context 2인자 버전)를
-- 절대 구버전으로 덮어쓰지 않고, 누락 가능 항목(m08 Rate Limit, m11 HQ 원자적 KV, m14 보드 SSO 브리지)만
-- 멱등(Idempotent)하게 보충한 뒤 맨 마지막 줄에서 7개 항목 전체 적용 결과를 즉시 반환합니다.
-- ============================================================================

BEGIN;

-- ============================================================================
-- [m08 보충] 분산 Rate Limit 전용 UNLOGGED 버킷 및 원자적 판정 RPC
-- ============================================================================
CREATE UNLOGGED TABLE IF NOT EXISTS public.api_rate_limit_bucket (
  bucket_key text PRIMARY KEY,
  hit_count integer NOT NULL DEFAULT 1,
  reset_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_api_rate_limit_reset_at
  ON public.api_rate_limit_bucket (reset_at);

ALTER TABLE public.api_rate_limit_bucket ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.api_rate_limit_bucket FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.api_rate_limit_bucket TO service_role;

CREATE OR REPLACE FUNCTION public.check_distributed_rate_limit(
  p_bucket_key text,
  p_max_requests integer,
  p_window_sec integer
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $rl_fn$
DECLARE
  v_now timestamptz := clock_timestamp();
  v_win interval := make_interval(secs => GREATEST(1, coalesce(p_window_sec, 60)));
  v_count integer;
  v_reset timestamptz;
  v_retry integer;
BEGIN
  IF random() < 0.01 THEN
    DELETE FROM public.api_rate_limit_bucket
    WHERE reset_at < v_now - interval '5 minutes';
  END IF;

  INSERT INTO public.api_rate_limit_bucket (bucket_key, hit_count, reset_at)
  VALUES (p_bucket_key, 1, v_now + v_win)
  ON CONFLICT (bucket_key) DO UPDATE SET
    hit_count = CASE
      WHEN public.api_rate_limit_bucket.reset_at <= v_now THEN 1
      ELSE public.api_rate_limit_bucket.hit_count + 1
    END,
    reset_at = CASE
      WHEN public.api_rate_limit_bucket.reset_at <= v_now THEN v_now + v_win
      ELSE public.api_rate_limit_bucket.reset_at
    END
  RETURNING hit_count, reset_at INTO v_count, v_reset;

  IF v_count > GREATEST(1, coalesce(p_max_requests, 60)) THEN
    v_retry := GREATEST(1, ceil(extract(epoch FROM (v_reset - v_now)))::integer);
    RETURN jsonb_build_object(
      'allowed', false,
      'retryAfterSec', v_retry,
      'count', v_count
    );
  END IF;

  RETURN jsonb_build_object(
    'allowed', true,
    'retryAfterSec', 0,
    'count', v_count
  );
END;
$rl_fn$;

REVOKE ALL ON FUNCTION public.check_distributed_rate_limit(text, integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.check_distributed_rate_limit(text, integer, integer) TO service_role;

-- ============================================================================
-- [m11 보충] 본부(HQ) hq_company_settings 원자적 JSONB KV RPC 4종 (m13 멀티테넌트 인증 보존)
-- ============================================================================
ALTER TABLE public.hq_company_settings
  ADD COLUMN IF NOT EXISTS kv_version bigint NOT NULL DEFAULT 1;

CREATE OR REPLACE FUNCTION public.trg_fn_hq_company_settings_bump_version()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.kv_version IS NOT DISTINCT FROM OLD.kv_version THEN
    NEW.kv_version := coalesce(OLD.kv_version, 0) + 1;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_hq_company_settings_bump_version ON public.hq_company_settings;
CREATE TRIGGER trg_hq_company_settings_bump_version
  BEFORE UPDATE ON public.hq_company_settings
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_hq_company_settings_bump_version();

CREATE UNLOGGED TABLE IF NOT EXISTS public.hq_active_chat_viewer (
  member_id text PRIMARY KEY,
  room_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_hq_active_chat_viewer_room_updated
  ON public.hq_active_chat_viewer (room_id, updated_at DESC);

ALTER TABLE public.hq_active_chat_viewer ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.hq_active_chat_viewer FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.hq_active_chat_viewer TO service_role;

CREATE OR REPLACE FUNCTION public.hq_upsert_active_chat_viewer(
  p_member_id text,
  p_room_id text DEFAULT NULL,
  p_ttl_seconds integer DEFAULT 120
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_member text := btrim(coalesce(p_member_id, ''));
  v_room text := btrim(coalesce(p_room_id, ''));
BEGIN
  IF v_member = '' THEN
    RETURN;
  END IF;

  IF v_room = '' THEN
    DELETE FROM public.hq_active_chat_viewer WHERE member_id = v_member;
  ELSE
    INSERT INTO public.hq_active_chat_viewer (member_id, room_id, updated_at)
    VALUES (v_member, v_room, now())
    ON CONFLICT (member_id) DO UPDATE
      SET room_id = EXCLUDED.room_id,
          updated_at = now();
  END IF;

  IF random() < 0.05 THEN
    DELETE FROM public.hq_active_chat_viewer
    WHERE updated_at < (now() - make_interval(secs => greatest(30, coalesce(p_ttl_seconds, 120)) * 2));
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.hq_upsert_active_chat_viewer(text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hq_upsert_active_chat_viewer(text, text, integer) TO service_role;

CREATE OR REPLACE FUNCTION public.hq_kv_cas_write(
  p_setting_key text,
  p_expected_version bigint,
  p_payload jsonb
)
RETURNS TABLE (
  applied boolean,
  current_version bigint,
  current_payload jsonb
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_new_ver bigint;
  v_cur_ver bigint;
  v_cur_extra jsonb;
  v_envelope jsonb := jsonb_build_object('__hq_kv', true, 'payload', p_payload);
BEGIN
  IF coalesce(p_expected_version, 0) <= 0 THEN
    INSERT INTO public.hq_company_settings (setting_key, extra_settings, kv_version, updated_at)
    VALUES (p_setting_key, v_envelope, 1, now())
    ON CONFLICT (setting_key) DO NOTHING
    RETURNING kv_version INTO v_new_ver;

    IF v_new_ver IS NOT NULL THEN
      RETURN QUERY SELECT true, v_new_ver, p_payload;
      RETURN;
    END IF;
  ELSE
    UPDATE public.hq_company_settings AS s
       SET extra_settings = v_envelope,
           kv_version = s.kv_version + 1,
           updated_at = now()
     WHERE s.setting_key = p_setting_key
       AND s.kv_version = p_expected_version
    RETURNING s.kv_version INTO v_new_ver;

    IF v_new_ver IS NOT NULL THEN
      RETURN QUERY SELECT true, v_new_ver, p_payload;
      RETURN;
    END IF;
  END IF;

  SELECT s.kv_version, s.extra_settings
    INTO v_cur_ver, v_cur_extra
    FROM public.hq_company_settings AS s
   WHERE s.setting_key = p_setting_key;

  IF v_cur_ver IS NULL THEN
    RETURN QUERY SELECT false, 0::bigint, NULL::jsonb;
  ELSE
    RETURN QUERY SELECT
      false,
      v_cur_ver,
      CASE
        WHEN v_cur_extra IS NOT NULL AND (v_cur_extra->>'__hq_kv') = 'true'
          THEN v_cur_extra->'payload'
        ELSE NULL::jsonb
      END;
  END IF;
END;
$$;

REVOKE ALL ON FUNCTION public.hq_kv_cas_write(text, bigint, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hq_kv_cas_write(text, bigint, jsonb) TO service_role;

CREATE OR REPLACE FUNCTION public.hq_kv_patch_map(
  p_setting_key text,
  p_sub_key text DEFAULT NULL,
  p_set_entries jsonb DEFAULT '{}'::jsonb,
  p_delete_keys text[] DEFAULT ARRAY[]::text[]
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_clean_set jsonb := CASE WHEN jsonb_typeof(p_set_entries) = 'object' THEN p_set_entries ELSE '{}'::jsonb END;
  v_del text[] := coalesce(p_delete_keys, ARRAY[]::text[]);
  v_initial_payload jsonb;
  v_result jsonb;
BEGIN
  IF p_sub_key IS NULL OR btrim(p_sub_key) = '' THEN
    v_initial_payload := v_clean_set - v_del;

    INSERT INTO public.hq_company_settings AS s (setting_key, extra_settings, kv_version, updated_at)
    VALUES (
      p_setting_key,
      jsonb_build_object('__hq_kv', true, 'payload', v_initial_payload),
      1,
      now()
    )
    ON CONFLICT (setting_key) DO UPDATE
      SET extra_settings = jsonb_build_object(
            '__hq_kv',
            true,
            'payload',
            (
              (
                CASE
                  WHEN jsonb_typeof(s.extra_settings->'payload') = 'object'
                    THEN s.extra_settings->'payload'
                  ELSE '{}'::jsonb
                END
              ) - v_del
            ) || v_clean_set
          ),
          kv_version = s.kv_version + 1,
          updated_at = now()
    RETURNING (s.extra_settings->'payload') INTO v_result;
  ELSE
    v_initial_payload := jsonb_build_object(p_sub_key, v_clean_set - v_del);

    INSERT INTO public.hq_company_settings AS s (setting_key, extra_settings, kv_version, updated_at)
    VALUES (
      p_setting_key,
      jsonb_build_object('__hq_kv', true, 'payload', v_initial_payload),
      1,
      now()
    )
    ON CONFLICT (setting_key) DO UPDATE
      SET extra_settings = jsonb_build_object(
            '__hq_kv',
            true,
            'payload',
            jsonb_set(
              CASE
                WHEN jsonb_typeof(s.extra_settings->'payload') = 'object'
                  THEN s.extra_settings->'payload'
                ELSE '{}'::jsonb
              END,
              ARRAY[p_sub_key],
              (
                (
                  CASE
                    WHEN jsonb_typeof(s.extra_settings #> ARRAY['payload', p_sub_key]) = 'object'
                      THEN s.extra_settings #> ARRAY['payload', p_sub_key]
                    ELSE '{}'::jsonb
                  END
                ) - v_del
              ) || v_clean_set,
              true
            )
          ),
          kv_version = s.kv_version + 1,
          updated_at = now()
    RETURNING (s.extra_settings->'payload') INTO v_result;
  END IF;

  RETURN v_result;
END;
$$;

REVOKE ALL ON FUNCTION public.hq_kv_patch_map(text, text, jsonb, text[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hq_kv_patch_map(text, text, jsonb, text[]) TO service_role;

CREATE OR REPLACE FUNCTION public.hq_kv_prepend_array(
  p_setting_key text,
  p_new_item jsonb,
  p_max_items integer DEFAULT 500
)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_limit integer := greatest(1, coalesce(p_max_items, 500));
  v_len integer;
BEGIN
  INSERT INTO public.hq_company_settings AS s (setting_key, extra_settings, kv_version, updated_at)
  VALUES (
    p_setting_key,
    jsonb_build_object('__hq_kv', true, 'payload', jsonb_build_array(p_new_item)),
    1,
    now()
  )
  ON CONFLICT (setting_key) DO UPDATE
    SET extra_settings = jsonb_build_object(
          '__hq_kv',
          true,
          'payload',
          (
            SELECT coalesce(jsonb_agg(t.elem ORDER BY t.ord), '[]'::jsonb)
            FROM jsonb_array_elements(
              jsonb_build_array(p_new_item) ||
              CASE
                WHEN jsonb_typeof(s.extra_settings->'payload') = 'array'
                  THEN s.extra_settings->'payload'
                ELSE '[]'::jsonb
              END
            ) WITH ORDINALITY AS t(elem, ord)
            WHERE t.ord <= v_limit
          )
        ),
        kv_version = s.kv_version + 1,
        updated_at = now()
  RETURNING jsonb_array_length(s.extra_settings->'payload') INTO v_len;

  RETURN coalesce(v_len, 1);
END;
$$;

REVOKE ALL ON FUNCTION public.hq_kv_prepend_array(text, jsonb, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.hq_kv_prepend_array(text, jsonb, integer) TO service_role;

-- ============================================================================
-- [m14 신규] logica_board <-> logica-admin 서명 SSO 논스 및 테넌트 브리지 스키마
-- ============================================================================
ALTER TABLE public.academy_tenant
  ADD COLUMN IF NOT EXISTS board_academy_id text,
  ADD COLUMN IF NOT EXISTS business_number_digits text;

UPDATE public.academy_tenant
   SET business_number_digits = NULLIF(regexp_replace(coalesce(business_number, ''), '[^0-9]', '', 'g'), '')
 WHERE business_number_digits IS DISTINCT FROM NULLIF(regexp_replace(coalesce(business_number, ''), '[^0-9]', '', 'g'), '');

CREATE OR REPLACE FUNCTION public.trg_fn_academy_tenant_bizno_digits()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.business_number_digits := NULLIF(regexp_replace(coalesce(NEW.business_number, ''), '[^0-9]', '', 'g'), '');
  IF NEW.board_academy_id IS NOT NULL THEN
    NEW.board_academy_id := NULLIF(btrim(NEW.board_academy_id), '');
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_academy_tenant_bizno_digits ON public.academy_tenant;
CREATE TRIGGER trg_academy_tenant_bizno_digits
  BEFORE INSERT OR UPDATE OF business_number, board_academy_id ON public.academy_tenant
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_academy_tenant_bizno_digits();

CREATE UNIQUE INDEX IF NOT EXISTS idx_academy_tenant_board_academy_id_uniq
  ON public.academy_tenant (board_academy_id)
  WHERE board_academy_id IS NOT NULL AND btrim(board_academy_id) <> '';

CREATE INDEX IF NOT EXISTS idx_academy_tenant_business_number_digits
  ON public.academy_tenant (business_number_digits)
  WHERE business_number_digits IS NOT NULL AND business_number_digits <> '';

CREATE TABLE IF NOT EXISTS public.bridge_sso_nonce (
  jti text PRIMARY KEY,
  instructor_id uuid NOT NULL,
  tenant_id uuid,
  target_app text NOT NULL DEFAULT 'logica_board',
  issued_ip text,
  consumed_ip text,
  issued_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz
);

CREATE INDEX IF NOT EXISTS idx_bridge_sso_nonce_expires_at
  ON public.bridge_sso_nonce (expires_at);

ALTER TABLE public.bridge_sso_nonce ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bridge_sso_nonce FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.bridge_sso_nonce TO service_role;

CREATE OR REPLACE FUNCTION public.consume_bridge_sso_nonce(
  p_jti text,
  p_consumed_ip text DEFAULT NULL
)
RETURNS TABLE (
  ok boolean,
  reason text,
  instructor_id uuid,
  tenant_id uuid
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_row public.bridge_sso_nonce%ROWTYPE;
BEGIN
  DELETE FROM public.bridge_sso_nonce
   WHERE expires_at < now() - interval '24 hours';

  SELECT *
    INTO v_row
    FROM public.bridge_sso_nonce n
   WHERE n.jti = btrim(coalesce(p_jti, ''))
   FOR UPDATE;

  IF NOT FOUND THEN
    RETURN QUERY SELECT false, 'NONCE_NOT_FOUND'::text, NULL::uuid, NULL::uuid;
    RETURN;
  END IF;

  IF v_row.consumed_at IS NOT NULL THEN
    RETURN QUERY SELECT false, 'NONCE_ALREADY_CONSUMED'::text, v_row.instructor_id, v_row.tenant_id;
    RETURN;
  END IF;

  IF v_row.expires_at <= now() THEN
    RETURN QUERY SELECT false, 'NONCE_EXPIRED'::text, v_row.instructor_id, v_row.tenant_id;
    RETURN;
  END IF;

  UPDATE public.bridge_sso_nonce
     SET consumed_at = now(),
         consumed_ip = p_consumed_ip
   WHERE jti = v_row.jti;

  RETURN QUERY SELECT true, 'OK'::text, v_row.instructor_id, v_row.tenant_id;
END;
$$;

REVOKE ALL ON FUNCTION public.consume_bridge_sso_nonce(text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.consume_bridge_sso_nonce(text, text) TO service_role;

CREATE TABLE IF NOT EXISTS public.bridge_sync_audit_log (
  log_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  event_type text NOT NULL,
  tenant_id uuid,
  instructor_id uuid,
  board_academy_id text,
  client_ip text,
  payload_summary jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_bridge_sync_audit_tenant_created
  ON public.bridge_sync_audit_log (tenant_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_bridge_sync_audit_event_created
  ON public.bridge_sync_audit_log (event_type, created_at DESC);

ALTER TABLE public.bridge_sync_audit_log ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.bridge_sync_audit_log FROM PUBLIC, anon, authenticated;
GRANT ALL ON public.bridge_sync_audit_log TO service_role;

NOTIFY pgrst, 'reload schema';

COMMIT;

-- ============================================================================
-- 실행 직후 7개 핵심 항목 적용 상태 즉시 검증 (모두 true 출력 확인)
-- ============================================================================
SELECT
  to_regclass('public.api_rate_limit_bucket') IS NOT NULL                           AS m08_rate_limit_applied,
  EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_branch_or_super_admin')         AS m09_rls_phase1_applied,
  NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'attendance' AND policyname = 'temp_open_read_attendance'
  )                                                                                 AS m10_rls_phase2_applied,
  EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'hq_kv_patch_map')                  AS m11_hq_atomic_rpc_applied,
  to_regclass('public.async_job_queue') IS NOT NULL                                 AS m12_async_queue_applied,
  EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'academy_tenant' AND column_name = 'company_group_id'
  )                                                                                 AS m13_multitenant_applied,
  to_regclass('public.bridge_sso_nonce') IS NOT NULL                                AS m14_board_bridge_applied;
