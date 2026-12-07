-- ============================================================================
-- 시험지 버전 계보(Lineage) 및 아카이브(구버전 숨김) 스키마 확장 마이그레이션
-- (앱 코드는 layout_settings.lineage JSONB와 병행 호환되어 본 SQL 실행 전에도 즉시 동작하며,
--  SQL Editor에서 실행 시 정규 컬럼 및 인덱스가 함께 활성화됩니다.)
-- ============================================================================

ALTER TABLE public.exam_master
  ADD COLUMN IF NOT EXISTS root_exam_id text,
  ADD COLUMN IF NOT EXISTS version_no integer NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

-- 기존 layout_settings->'lineage' 에 저장된 계보 메타데이터 백필 및 기본값 채움
UPDATE public.exam_master
SET
  root_exam_id = COALESCE(
    NULLIF(root_exam_id, ''),
    NULLIF(layout_settings->'lineage'->>'rootExamId', ''),
    exam_id::text
  ),
  version_no = COALESCE(
    NULLIF((layout_settings->'lineage'->>'versionNo')::integer, 0),
    version_no,
    1
  ),
  is_archived = COALESCE(
    (layout_settings->'lineage'->>'isArchived')::boolean,
    is_archived,
    false
  ),
  archived_at = COALESCE(
    archived_at,
    NULLIF(layout_settings->'lineage'->>'archivedAt', '')::timestamptz
  )
WHERE root_exam_id IS NULL
   OR (layout_settings ? 'lineage');

CREATE INDEX IF NOT EXISTS idx_exam_master_tenant_root_exam_id
  ON public.exam_master (tenant_id, root_exam_id);

CREATE INDEX IF NOT EXISTS idx_exam_master_tenant_is_archived
  ON public.exam_master (tenant_id, is_archived);
