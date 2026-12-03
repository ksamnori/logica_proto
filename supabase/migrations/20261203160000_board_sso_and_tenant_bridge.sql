-- ============================================================================
-- Migration 0014: logica_board <-> logica-admin 서명 SSO 및 테넌트 브리지 스키마
-- 파일: supabase/migrations/20261203160000_board_sso_and_tenant_bridge.sql
-- 실행 방법: Supabase Dashboard -> SQL Editor 전체 붙여넣기 후 Run (중복 실행 100% 안전)
--
-- [핵심 구성]
-- 1) public.academy_tenant 테넌트 매핑 확장:
--    - board_academy_id: logica_board 측 학원(조직) 고유 식별자 명시 매핑 컬럼
--    - business_number_digits: 사업자등록번호 숫자 10자리 정규화 컬럼 + 인덱스 (자동 트리거 동기화)
-- 2) public.bridge_sso_nonce (일회용 SSO 티켓 재전송 공격 방지 테이블 + 원자적 소비 RPC):
--    - 교사 SSO 토큰의 jti 를 1회만 소비(consume_bridge_sso_nonce)하도록 보장하여 URL 탈취·재사용 원천 차단
-- 3) public.bridge_sync_audit_log (양 시스템 연동 감사 원장):
--    - SSO 핸드오프, 전자칠판 반/문항 조회, 수업 중 오답 클리닉 적재 이력을 추적
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. academy_tenant 브리지 매핑 컬럼 및 사업자번호 정규화 트리거
-- ----------------------------------------------------------------------------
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

-- ----------------------------------------------------------------------------
-- 2. 일회용 SSO 티켓 재전송 방지 테이블 (public.bridge_sso_nonce) 및 원자적 소비 RPC
-- ----------------------------------------------------------------------------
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
  -- 만료 후 24시간 지난 오래된 논스 경량 자동 정리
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

-- ----------------------------------------------------------------------------
-- 3. 양 시스템 브리지 연동 감사 원장 (public.bridge_sync_audit_log)
-- ----------------------------------------------------------------------------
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
