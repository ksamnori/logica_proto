-- ============================================================================
-- LOGICA 분산 Rate Limit (UNLOGGED 원자적 버킷) 및 공통 RLS 보안 헬퍼 설치 SQL
-- Supabase Dashboard -> SQL Editor 에 붙여넣기 후 Run 실행 (실운영 무중단 / 0.2초 완료)
--
-- [포함 기능]
-- 1) 외부 유료 Redis 없이도 다중 서버 인스턴스 간 호출 제한을 공유하는
--    초경량 PostgreSQL UNLOGGED 테이블(WAL·Realtime 부하 0) + 원자적 RPC
-- 2) 향후 전 테이블 RLS 정책에서 공통으로 사용할 교직원 소속 지점(tenant_id) 및
--    본부/최고관리자 판별 SECURITY DEFINER 헬퍼 함수
-- ============================================================================

-- 1. 분산 Rate Limit 전용 UNLOGGED 테이블 (WAL 기록 생략으로 1ms 미만 초고속 동작)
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

-- 2. 원자적(Atomic) 분산 Rate Limit 판정 및 만료 버킷 자동 청소 RPC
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
  -- 1% 확률로 만료된 지 5분 이상 지난 오래된 키 백그라운드 정리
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

-- 3. RLS 표준화를 위한 교직원 소속 지점 · 권한 조회 헬퍼 함수 (STABLE + SECURITY DEFINER)
CREATE OR REPLACE FUNCTION public.current_instructor_tenant_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT i.tenant_id
  FROM public.instructor i
  WHERE i.instructor_id = auth.uid()
    AND coalesce(i.status, '재직') <> '퇴직'
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION public.is_super_or_hq_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN false
    ELSE (
      EXISTS (
        SELECT 1
        FROM public.instructor i
        LEFT JOIN public.academy_tenant t ON t.tenant_id = i.tenant_id
        WHERE i.instructor_id = auth.uid()
          AND coalesce(i.status, '재직') <> '퇴직'
          AND (
            upper(coalesce(i.role, '')) IN ('SUPER_ADMIN', 'HQ')
            OR upper(coalesce(t.tenant_type, '')) = 'HQ'
            OR coalesce(i.position, '') ~ '(최고관리자|대장)'
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.hq_member_profile p
        WHERE p.instructor_id = auth.uid()
          AND coalesce(p.work_status, '재직') <> '퇴직'
      )
    )
  END;
$$;

GRANT EXECUTE ON FUNCTION public.current_instructor_tenant_id() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_super_or_hq_staff() TO authenticated, service_role;

NOTIFY pgrst, 'reload schema';
