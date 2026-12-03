-- ============================================================================
-- LOGICA 경량 비동기 작업 큐(async_job_queue) 스키마 및 자동 정리 SQL
-- 대상 작업:
--   1) EXAM_PDF            : Puppeteer 시험지 PDF 렌더링 · 여백 재단 · 캐시 아티팩트 발급
--   2) MEETING_STT_MINUTES : 장시간 회의 음성(Storage) -> Clova 화자분리 STT -> AI 회의록 요약
--   3) GEMINI_PARSE        : 고밀도 교재 페이지 Gemini 비전 추출 · 풀이 · 대량 분류 배치
--
-- 실행 방법: Supabase Dashboard -> SQL Editor 전체 붙여넣기 후 Run (약 0.3초 완료)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.async_job_queue (
  job_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  job_type text NOT NULL,
  status text NOT NULL DEFAULT 'QUEUED'
    CHECK (status IN ('QUEUED', 'PROCESSING', 'SUCCEEDED', 'FAILED')),
  progress integer NOT NULL DEFAULT 0
    CHECK (progress >= 0 AND progress <= 100),
  stage_label text NOT NULL DEFAULT '작업 대기 중',
  created_by uuid NOT NULL,
  dedupe_key text,
  input_meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  result_data jsonb,
  artifact_storage_path text,
  artifact_filename text,
  error_message text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now() + interval '6 hours')
);

CREATE INDEX IF NOT EXISTS idx_async_job_queue_owner_created
  ON public.async_job_queue (created_by, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_async_job_queue_dedupe
  ON public.async_job_queue (dedupe_key, status, expires_at DESC)
  WHERE dedupe_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_async_job_queue_expires
  ON public.async_job_queue (expires_at);

-- RLS 활성화 및 본인 생성 작업만 조회 허용 (모든 생성·갱신은 서버 service_role 전용)
ALTER TABLE public.async_job_queue ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.async_job_queue FROM PUBLIC, anon;
REVOKE INSERT, UPDATE, DELETE ON public.async_job_queue FROM authenticated;
GRANT SELECT ON public.async_job_queue TO authenticated;
GRANT ALL ON public.async_job_queue TO service_role;

DROP POLICY IF EXISTS "async_job_queue_owner_select" ON public.async_job_queue;
CREATE POLICY "async_job_queue_owner_select"
  ON public.async_job_queue
  FOR SELECT
  TO authenticated
  USING (
    created_by = auth.uid()
    OR public.is_super_or_hq_staff()
  );

-- 만료된 작업 행 경량 청소 RPC (Storage 아티팩트 경로 목록을 반환하여 서버에서 함께 정리 가능)
CREATE OR REPLACE FUNCTION public.cleanup_expired_async_jobs(
  p_batch_limit integer DEFAULT 50
)
RETURNS text[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_paths text[];
BEGIN
  -- 10분 이상 PROCESSING 상태로 멈춘 좀비 작업은 자동으로 FAILED 전환
  UPDATE public.async_job_queue
     SET status = 'FAILED',
         error_message = coalesce(error_message, '작업 제한 시간(10분)이 초과되어 자동 종료되었습니다.'),
         updated_at = now(),
         completed_at = now()
   WHERE status IN ('QUEUED', 'PROCESSING')
     AND updated_at < (now() - interval '10 minutes');

  WITH doomed AS (
    SELECT job_id, artifact_storage_path
    FROM public.async_job_queue
    WHERE expires_at < now()
    ORDER BY expires_at ASC
    LIMIT greatest(1, coalesce(p_batch_limit, 50))
  ),
  deleted AS (
    DELETE FROM public.async_job_queue q
    USING doomed d
    WHERE q.job_id = d.job_id
    RETURNING d.artifact_storage_path
  )
  SELECT coalesce(
    array_agg(artifact_storage_path) FILTER (WHERE artifact_storage_path IS NOT NULL AND artifact_storage_path <> ''),
    ARRAY[]::text[]
  )
  INTO v_paths
  FROM deleted;

  RETURN coalesce(v_paths, ARRAY[]::text[]);
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_async_jobs(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_async_jobs(integer) TO service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
