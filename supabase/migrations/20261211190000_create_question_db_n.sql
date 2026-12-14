-- ============================================================================
-- 비문항(개념 노트 / 핵심 개념 / 풀이 팁 / 학습 목표 / 참고) 마스터 테이블
-- 기준 문항 DB(public.question_db)와 짝을 이루는 비문항 전용 테이블: public.question_db_n
--   - 채점판·오답노트·문항 수 집계와 섞이지 않도록 question_db 와 물리 분리
--   - 교재(book_id) + 인쇄 쪽수(page_number) + 페이지 내 순서(sort_order)로
--     전자칠판(logica_board) 가로 재배치 화면 및 개념 카드 확대 팝업에서 즉시 조회 가능
--   - 텍스트(content, LaTeX 포함)와 300dpi 카드 크롭 이미지(card_image_url / image_url) 동시 보관
-- 실행 방법: Supabase Dashboard -> SQL Editor 에서 전체 붙여넣기 후 [Run] (여러 번 실행해도 안전)
-- ============================================================================

BEGIN;

CREATE TABLE IF NOT EXISTS public.question_db_n (
  non_problem_id          text PRIMARY KEY DEFAULT gen_random_uuid()::text,
  book_id                 text,
  canonical_key           text,
  placement_key           text,
  page_number             integer,
  detected_page_num       integer,
  final_printed_page      text,
  sort_order              integer NOT NULL DEFAULT 0,
  book_title              text,
  book_name               text,
  major_unit              text,
  sub_unit                text,
  corner_name             text,
  block_type              text NOT NULL DEFAULT 'REFERENCE',
  title                   text,
  content                 text NOT NULL,
  content_idml_raw        text,
  related_question_number text,
  card_image_url          text,
  image_url               text,
  image_box               jsonb,
  block_bbox              jsonb,
  figure_crops            jsonb NOT NULL DEFAULT '[]'::jsonb,
  source                  text,
  raw_source_tags         jsonb,
  ingest_batch_id         uuid REFERENCES public.ingest_batch(batch_id) ON DELETE SET NULL,
  is_hidden               boolean NOT NULL DEFAULT false,
  created_at              timestamptz NOT NULL DEFAULT now(),
  updated_at              timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT question_db_n_book_placement_uniq UNIQUE (book_id, placement_key)
);

-- 기존 테이블이 먼저 만들어져 있더라도 누락 컬럼이 없도록 안전 보강
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS book_id text;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS canonical_key text;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS placement_key text;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS page_number integer;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS detected_page_num integer;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS final_printed_page text;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS card_image_url text;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS image_url text;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS image_box jsonb;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS block_bbox jsonb;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS figure_crops jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS ingest_batch_id uuid REFERENCES public.ingest_batch(batch_id) ON DELETE SET NULL;
ALTER TABLE public.question_db_n ADD COLUMN IF NOT EXISTS is_hidden boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS idx_question_db_n_book_page
  ON public.question_db_n (book_id, page_number, sort_order);

CREATE INDEX IF NOT EXISTS idx_question_db_n_canonical_page
  ON public.question_db_n (canonical_key, page_number, sort_order);

CREATE INDEX IF NOT EXISTS idx_question_db_n_book_unit
  ON public.question_db_n (book_name, major_unit);

CREATE INDEX IF NOT EXISTS idx_question_db_n_block_type
  ON public.question_db_n (block_type);

-- 권한 및 RLS: 로그인 사용자는 조회 허용, 쓰기는 service_role 및 본사(is_hq_member) 계정만 허용
ALTER TABLE public.question_db_n ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.question_db_n FROM anon;
GRANT SELECT ON public.question_db_n TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.question_db_n TO service_role;

DROP POLICY IF EXISTS question_db_n_select_auth ON public.question_db_n;
CREATE POLICY question_db_n_select_auth
  ON public.question_db_n
  FOR SELECT
  TO authenticated
  USING (true);

DO $$
BEGIN
  IF to_regprocedure('public.is_hq_member()') IS NOT NULL THEN
    GRANT INSERT, UPDATE, DELETE ON public.question_db_n TO authenticated;
    DROP POLICY IF EXISTS question_db_n_hq_member_write ON public.question_db_n;
    CREATE POLICY question_db_n_hq_member_write
      ON public.question_db_n
      FOR ALL
      TO authenticated
      USING (public.is_hq_member())
      WITH CHECK (public.is_hq_member());
  END IF;
END $$;

COMMIT;

NOTIFY pgrst, 'reload schema';
