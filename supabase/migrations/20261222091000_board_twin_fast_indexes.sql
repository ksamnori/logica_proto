-- ============================================================================
-- 전자칠판 좌상단 'Q+' 쌍둥이·유사 문제 호출 초고속화 색인 (Index-Only Scan & Prefix Scan)
-- 여러 번 실행해도 안전합니다 (IF NOT EXISTS).
--
-- [핵심 병목 해소]
-- 1) 기존에 public.question_db(item_id) 색인이 없어
--    `taxonomy_id IN (...) OR item_id IN (...)` 조회마다 question_db 전체 Seq Scan 이 발생하던 문제를 해결합니다.
-- 2) UTF-8 로케일에서도 접두어 검색(`LIKE 'E321-02-%'`)이 B-Tree 인덱스를 즉시 타도록
--    text_pattern_ops 부분 색인을 추가합니다.
-- 3) 후보 필터링(난이도·파생유형·교재명·숨김여부) 시 대용량 본문/해설 힙 접근을 줄이는 커버링 색인을 구성합니다.
-- 4) public.textbook_question(question_id, book_id) 색인을 추가하여
--    본교재·워크북·개정초안 수록 여부 판별 및 누락 이미지 보완 조회를 단건 인덱스 스캔으로 전환합니다.
-- ============================================================================

-- 1) question_db.item_id 정확 일치(IN / =) B-Tree 색인
create index if not exists idx_question_db_item_id
  on public.question_db (item_id)
  where item_id is not null and is_hidden is not true;

-- 2) question_db.taxonomy_id 쌍둥이·유사 후보 고속 필터링용 커버링 색인
create index if not exists idx_question_db_taxonomy_twin_cover
  on public.question_db (taxonomy_id)
  include (question_id, item_id, difficulty, derivation_type, book_name)
  where taxonomy_id is not null and is_hidden is not true;

-- 3) question_db.item_id 쌍둥이·유사 후보 고속 필터링용 커버링 색인
create index if not exists idx_question_db_item_twin_cover
  on public.question_db (item_id)
  include (question_id, taxonomy_id, difficulty, derivation_type, book_name)
  where item_id is not null and is_hidden is not true;

-- 3-2) question_db.thk_taxonomy_id 사고력 분류 최우선 타겟팅용 커버링 색인
create index if not exists idx_question_db_thk_twin_cover
  on public.question_db (thk_taxonomy_id)
  include (question_id, taxonomy_id, item_id, difficulty, derivation_type, book_name)
  where thk_taxonomy_id is not null and is_hidden is not true;

-- 4) UTF-8 환경 접두어(Prefix LIKE 'E321%') B-Tree 색인 (교과·아이템·사고력 코드)
create index if not exists idx_question_db_taxonomy_pattern
  on public.question_db (taxonomy_id text_pattern_ops)
  where taxonomy_id is not null and is_hidden is not true;

create index if not exists idx_question_db_item_pattern
  on public.question_db (item_id text_pattern_ops)
  where item_id is not null and is_hidden is not true;

create index if not exists idx_question_db_thk_pattern
  on public.question_db (thk_taxonomy_id text_pattern_ops)
  where thk_taxonomy_id is not null and is_hidden is not true;

-- 5) textbook_question 문항 기준 역방향(question_id -> book_id) 조회 색인
create index if not exists idx_textbook_question_qid_book
  on public.textbook_question (question_id, book_id)
  where question_id is not null;

-- 6) 현재 문항을 직접 출처(source_question_id / parent_question_id)로 하는 6배수·파생 문항 초고속 조회 색인
create index if not exists idx_question_db_source_question_id
  on public.question_db (source_question_id)
  where source_question_id is not null;

create index if not exists idx_question_db_parent_question_id
  on public.question_db (parent_question_id)
  where parent_question_id is not null;

notify pgrst, 'reload schema';
