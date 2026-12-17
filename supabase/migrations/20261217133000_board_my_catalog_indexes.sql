-- =====================================================================
--  전자칠판 나의 교재방(/my) 카탈로그·학원 반 조회 고속화 색인 (Index-Only Scan 지원)
--  여러 번 실행해도 안전합니다.
-- =====================================================================

-- 1) textbook_question 수록 문항 수·쪽수 집계 시 대용량 raw_metadata 힙 테이블 접근 없이
--    인덱스만으로 즉시 집계(Index-Only Scan)되도록 커버링 인덱스 구성
create index if not exists idx_textbook_question_book_tq_page
  on public.textbook_question (book_id, tq_id)
  include (page_number);

-- 2) ingest_batch 상태별(REVIEW, APPLIED) 최신 배치 목록 조회 색인
create index if not exists idx_ingest_batch_status_created
  on public.ingest_batch (status, created_at desc);

-- 3) 활성 교재(textbook) 최신순 카탈로그 조회 부분 색인
create index if not exists idx_textbook_active_created
  on public.textbook (created_at desc)
  where is_archived is not true;

-- 4) 지점별·담당 강사별 반(class) 조회 색인
create index if not exists idx_class_tenant_instructor
  on public.class (tenant_id, instructor_id);
