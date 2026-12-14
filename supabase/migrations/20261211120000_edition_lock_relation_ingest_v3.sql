-- ============================================================================
-- LOGICA V3: 판본(초안/출간/보관) · 문항 잠금 · 문항 관계 · 업로드 대기실
--
-- 기준 DB: public.question_db (question_db_hq 는 신규 적재에 사용하지 않음)
--
-- [오류 방지 원칙]
-- 1) 추가만 한다: 기존 컬럼/데이터/트리거를 지우거나 이름을 바꾸지 않는다.
-- 2) 멱등: 몇 번을 다시 실행해도 같은 결과 (IF NOT EXISTS / ON CONFLICT / 존재 확인).
-- 3) 타입 무관: 기존 id 타입(bigint/uuid/text)을 모르므로 새 테이블은 text 로 저장하고
--    비교 시 ::text 로 캐스팅한다. 기존 테이블에 외래키를 새로 걸지 않는다.
-- 4) 학생 답안 테이블(쓰기 빈도 높음)에는 트리거를 달지 않는다.
--    잠금은 '출간 시점' + '학생 기록 일괄 잠금 함수'로 처리한다.
-- 5) 잠긴 문항의 본문/정답 변경은 DB 가 거부하고, 정식 정정 함수로만 가능하며 이력이 남는다.
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. textbook: 판본 상태 (DRAFT 교정 중 / PUBLISHED 출간 / ARCHIVED 구판 보관)
--    (선행 V2 컬럼이 아직 없는 환경에서도 오류 없이 한 번에 실행되도록 함께 보장)
-- ============================================================================
ALTER TABLE public.textbook
  ADD COLUMN IF NOT EXISTS edition_code text NOT NULL DEFAULT '2026_v1',
  ADD COLUMN IF NOT EXISTS root_book_id text,
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz,
  ADD COLUMN IF NOT EXISTS edition_status text,
  ADD COLUMN IF NOT EXISTS published_at timestamptz,
  ADD COLUMN IF NOT EXISTS canonical_key text,          -- 예: E|MAX|3-1|본책|1  (파일명과 무관한 표준 키)
  ADD COLUMN IF NOT EXISTS superseded_by_book_id text;  -- 개편 후 신판 book_id

-- 기존 교재는 모두 실제 사용 중이므로 PUBLISHED(이미 보관된 것은 ARCHIVED)로 채운다.
UPDATE public.textbook
SET edition_status = CASE WHEN coalesce(is_archived, false) THEN 'ARCHIVED' ELSE 'PUBLISHED' END
WHERE edition_status IS NULL;

ALTER TABLE public.textbook ALTER COLUMN edition_status SET DEFAULT 'DRAFT';

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'textbook_edition_status_chk') THEN
    ALTER TABLE public.textbook
      ADD CONSTRAINT textbook_edition_status_chk
      CHECK (edition_status IN ('DRAFT', 'PUBLISHED', 'ARCHIVED')) NOT VALID;
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_textbook_canonical_status
  ON public.textbook (canonical_key, edition_status);

-- ============================================================================
-- 2. textbook_question: 쪽 안에서 겹치지 않는 수록 키
--    (유형마다 01번이 다시 시작하므로 쪽+번호만으로는 충돌 → 코너/순서 포함)
-- ============================================================================
ALTER TABLE public.textbook_question
  ADD COLUMN IF NOT EXISTS sub_num integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sub_sub_num integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS corner_name text,
  ADD COLUMN IF NOT EXISTS placement_key text,      -- 예: 33|본문|0005|1|2|0  (쪽|코너|쪽내순서|번호|소문항|소소문항)
  ADD COLUMN IF NOT EXISTS source_fingerprint text, -- 인디자인 문서·개체 기반 지문 (교정본끼리 연결용)
  ADD COLUMN IF NOT EXISTS ingest_batch_id text;

-- 기존 행은 placement_key 가 NULL 이므로 충돌 없음. 새로 넣는 행부터 책 안에서 유일해야 함.
CREATE UNIQUE INDEX IF NOT EXISTS uq_textbook_question_book_placement
  ON public.textbook_question ((book_id::text), placement_key)
  WHERE placement_key IS NOT NULL;

-- ============================================================================
-- 3. question_db: 내용 잠금 + 매칭용 지문
-- ============================================================================
ALTER TABLE public.question_db
  ADD COLUMN IF NOT EXISTS image_2_url text,
  ADD COLUMN IF NOT EXISTS image_2_box text,
  ADD COLUMN IF NOT EXISTS image_2_type text,
  ADD COLUMN IF NOT EXISTS answer_image_2_url text,
  ADD COLUMN IF NOT EXISTS content_hash text,
  ADD COLUMN IF NOT EXISTS origin_question_id text,
  ADD COLUMN IF NOT EXISTS target_grade_code text,
  ADD COLUMN IF NOT EXISTS has_visual boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS visual_type text,
  ADD COLUMN IF NOT EXISTS visual_desc text,
  ADD COLUMN IF NOT EXISTS visual_spec jsonb,
  ADD COLUMN IF NOT EXISTS tutor_hints jsonb,
  ADD COLUMN IF NOT EXISTS content_locked boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS locked_at timestamptz,
  ADD COLUMN IF NOT EXISTS lock_reason text,
  ADD COLUMN IF NOT EXISTS text_fingerprint text,    -- 정답 없이 발문만으로 만든 해시 (업로드 직후에도 계산 가능)
  ADD COLUMN IF NOT EXISTS visual_fingerprint text,  -- 그림 구성 지문 (링크 파일명·도형 수·비율)
  ADD COLUMN IF NOT EXISTS source_fingerprint text,  -- 최초 출처 인디자인 개체 지문
  ADD COLUMN IF NOT EXISTS image_revision integer NOT NULL DEFAULT 1;

CREATE INDEX IF NOT EXISTS idx_question_db_text_fp
  ON public.question_db (text_fingerprint) WHERE text_fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_question_db_source_fp
  ON public.question_db (source_fingerprint) WHERE source_fingerprint IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_question_db_locked
  ON public.question_db (content_locked) WHERE content_locked;

-- 발문 지문: content_hash 와 같은 정규화, 단 정답은 넣지 않는다.
CREATE OR REPLACE FUNCTION public.compute_question_text_fingerprint(p_question text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $fp$
DECLARE
  v_q text := coalesce(p_question, '');
BEGIN
  v_q := regexp_replace(v_q, '\[그림\s*정보\s*:[^\]]*\]', '', 'g');
  v_q := regexp_replace(v_q, '\$', '', 'g');
  v_q := lower(regexp_replace(v_q, '\s+', '', 'g'));
  IF v_q = '' THEN
    RETURN NULL;
  END IF;
  RETURN 'tfp:' || encode(pg_catalog.sha256(convert_to(v_q, 'UTF8')), 'hex');
END;
$fp$;

-- 기존 문항 백필 (비어 있는 것만)
UPDATE public.question_db
SET text_fingerprint = public.compute_question_text_fingerprint(question)
WHERE text_fingerprint IS NULL AND question IS NOT NULL;

-- ============================================================================
-- 4. 변경 이력 (잠금 정정·이미지 교체 모두 기록)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.question_revision_log (
  log_id bigserial PRIMARY KEY,
  question_id text NOT NULL,
  change_kind text NOT NULL,           -- CONTENT_CORRECTION | IMAGE_SWAP | LOCK | UNLOCK
  old_values jsonb,
  new_values jsonb,
  reason text,
  changed_by text,
  changed_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_question_revision_log_qid
  ON public.question_revision_log (question_id, changed_at DESC);

-- ============================================================================
-- 5. 잠금 보호 트리거
--    - 잠긴 문항의 본문/정답/보기 변경 → 거부 (정식 정정 함수만 허용)
--    - 잠긴 문항의 이미지 교체 → 그림 지문이 둘 다 있고 서로 다르면 거부
--      (같은 그림의 화질 개선은 허용, 대신 이력 기록 + image_revision 증가)
-- ============================================================================
CREATE OR REPLACE FUNCTION public.trg_fn_question_db_lock_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $guard$
DECLARE
  v_bypass boolean := coalesce(current_setting('logica.allow_locked_edit', true), '') = 'on';
  v_img_changed boolean;
BEGIN
  IF NOT coalesce(OLD.content_locked, false) THEN
    -- 잠기지 않은 문항: 발문 지문만 최신화
    IF NEW.question IS DISTINCT FROM OLD.question THEN
      NEW.text_fingerprint := public.compute_question_text_fingerprint(NEW.question);
    END IF;
    RETURN NEW;
  END IF;

  -- 잠금 해제 시도
  IF NOT coalesce(NEW.content_locked, false) AND NOT v_bypass THEN
    RAISE EXCEPTION '잠긴 문항(%)은 직접 잠금 해제할 수 없습니다. 정정이 필요하면 correct_locked_question() 을 사용하세요.', OLD.question_id
      USING ERRCODE = 'P0001';
  END IF;

  -- 본문/정답/보기 변경 시도
  IF (NEW.question IS DISTINCT FROM OLD.question
      OR NEW.answer IS DISTINCT FROM OLD.answer
      OR NEW.options IS DISTINCT FROM OLD.options)
     AND NOT v_bypass THEN
    RAISE EXCEPTION '학생 기록 또는 출간본에 연결된 잠긴 문항(%)입니다. 본문/정답을 바꾸려면 새 문항으로 만들고 REVISION_OF 로 연결하세요.', OLD.question_id
      USING ERRCODE = 'P0001';
  END IF;

  -- 이미지 교체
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
    -- 빈 값으로 지우는 것은 막는다 (과거 학생 화면 깨짐 방지)
    IF NOT v_bypass
       AND coalesce(btrim(OLD.image_url), '') <> ''
       AND coalesce(btrim(NEW.image_url), '') = '' THEN
      RAISE EXCEPTION '잠긴 문항(%)의 이미지를 비울 수 없습니다.', OLD.question_id
        USING ERRCODE = 'P0001';
    END IF;
    NEW.image_revision := coalesce(OLD.image_revision, 1) + 1;
    INSERT INTO public.question_revision_log (question_id, change_kind, old_values, new_values, reason)
    VALUES (
      OLD.question_id::text,
      'IMAGE_SWAP',
      jsonb_build_object('image_url', OLD.image_url, 'image_2_url', OLD.image_2_url, 'image_revision', OLD.image_revision),
      jsonb_build_object('image_url', NEW.image_url, 'image_2_url', NEW.image_2_url, 'image_revision', NEW.image_revision),
      'same visual_fingerprint image upgrade'
    );
  END IF;

  RETURN NEW;
END;
$guard$;

DROP TRIGGER IF EXISTS trg_question_db_lock_guard ON public.question_db;
CREATE TRIGGER trg_question_db_lock_guard
  BEFORE UPDATE ON public.question_db
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_question_db_lock_guard();

-- 신규 INSERT 시 발문 지문 자동 계산
CREATE OR REPLACE FUNCTION public.trg_fn_question_db_text_fp_insert()
RETURNS trigger
LANGUAGE plpgsql
AS $fpi$
BEGIN
  IF NEW.text_fingerprint IS NULL THEN
    NEW.text_fingerprint := public.compute_question_text_fingerprint(NEW.question);
  END IF;
  RETURN NEW;
END;
$fpi$;

DROP TRIGGER IF EXISTS trg_question_db_text_fp_insert ON public.question_db;
CREATE TRIGGER trg_question_db_text_fp_insert
  BEFORE INSERT ON public.question_db
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_question_db_text_fp_insert();

-- 잠긴 문항 정식 정정 (오탈자·정답 오류 등). 이력 남김. service_role 전용.
CREATE OR REPLACE FUNCTION public.correct_locked_question(
  p_question_id text,
  p_patch jsonb,          -- 예: {"answer": "12", "question": "..."}
  p_reason text,
  p_changed_by text DEFAULT NULL
)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $corr$
DECLARE
  v_old record;
BEGIN
  IF coalesce(btrim(p_reason), '') = '' THEN
    RAISE EXCEPTION '정정 사유(p_reason)는 필수입니다.';
  END IF;

  SELECT question, answer, options INTO v_old
  FROM public.question_db WHERE question_id::text = p_question_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '문항(%)을 찾을 수 없습니다.', p_question_id;
  END IF;

  PERFORM set_config('logica.allow_locked_edit', 'on', true);

  UPDATE public.question_db
  SET question = CASE WHEN p_patch ? 'question' THEN p_patch->>'question' ELSE question END,
      answer   = CASE WHEN p_patch ? 'answer'   THEN p_patch->>'answer'   ELSE answer END,
      options  = CASE WHEN p_patch ? 'options'  THEN p_patch->'options'   ELSE options END
  WHERE question_id::text = p_question_id;

  PERFORM set_config('logica.allow_locked_edit', 'off', true);

  INSERT INTO public.question_revision_log (question_id, change_kind, old_values, new_values, reason, changed_by)
  VALUES (
    p_question_id,
    'CONTENT_CORRECTION',
    jsonb_build_object('question', v_old.question, 'answer', v_old.answer, 'options', v_old.options),
    p_patch,
    p_reason,
    p_changed_by
  );
END;
$corr$;

REVOKE ALL ON FUNCTION public.correct_locked_question(text, jsonb, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.correct_locked_question(text, jsonb, text, text) TO service_role;

-- ============================================================================
-- 6. 문항 잠금 함수
--    (1) 학생 기록이 있는 문항 일괄 잠금 — 지금 1회 실행, 이후 주기 실행 가능
--    (2) 출간 시 해당 교재 수록 문항 잠금
-- ============================================================================
CREATE OR REPLACE FUNCTION public.lock_questions_with_student_records()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $lockst$
DECLARE
  v_cnt integer := 0;
  v_tmp integer := 0;
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'student_answer' AND column_name = 'question_id'
  ) THEN
    UPDATE public.question_db q
    SET content_locked = true, locked_at = now(), lock_reason = 'STUDENT_RECORD'
    WHERE NOT q.content_locked
      AND EXISTS (SELECT 1 FROM public.student_answer sa WHERE sa.question_id::text = q.question_id::text);
    GET DIAGNOSTICS v_tmp = ROW_COUNT;
    v_cnt := v_cnt + v_tmp;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'student_homework_answer' AND column_name = 'question_id'
  ) THEN
    UPDATE public.question_db q
    SET content_locked = true, locked_at = now(), lock_reason = 'STUDENT_RECORD'
    WHERE NOT q.content_locked
      AND EXISTS (SELECT 1 FROM public.student_homework_answer sha WHERE sha.question_id::text = q.question_id::text);
    GET DIAGNOSTICS v_tmp = ROW_COUNT;
    v_cnt := v_cnt + v_tmp;
  END IF;

  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'student_homework_answer' AND column_name = 'tq_id'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'textbook_question' AND column_name = 'tq_id'
  ) THEN
    UPDATE public.question_db q
    SET content_locked = true, locked_at = now(), lock_reason = 'STUDENT_RECORD'
    WHERE NOT q.content_locked
      AND EXISTS (
        SELECT 1
        FROM public.student_homework_answer sha
        JOIN public.textbook_question tq ON tq.tq_id::text = sha.tq_id::text
        WHERE tq.question_id::text = q.question_id::text
      );
    GET DIAGNOSTICS v_tmp = ROW_COUNT;
    v_cnt := v_cnt + v_tmp;
  END IF;

  RETURN v_cnt;
END;
$lockst$;

CREATE OR REPLACE FUNCTION public.publish_textbook_edition(p_book_id text, p_changed_by text DEFAULT NULL)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $pub$
DECLARE
  v_status text;
  v_cnt integer := 0;
BEGIN
  SELECT edition_status INTO v_status FROM public.textbook WHERE book_id::text = p_book_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION '교재(%)를 찾을 수 없습니다.', p_book_id;
  END IF;
  IF v_status = 'ARCHIVED' THEN
    RAISE EXCEPTION '보관된 구판(%)은 다시 출간할 수 없습니다.', p_book_id;
  END IF;

  UPDATE public.textbook
  SET edition_status = 'PUBLISHED', published_at = coalesce(published_at, now())
  WHERE book_id::text = p_book_id;

  UPDATE public.question_db q
  SET content_locked = true, locked_at = now(), lock_reason = 'PUBLISHED:' || p_book_id
  WHERE NOT q.content_locked
    AND EXISTS (
      SELECT 1 FROM public.textbook_question tq
      WHERE tq.book_id::text = p_book_id AND tq.question_id::text = q.question_id::text
    );
  GET DIAGNOSTICS v_cnt = ROW_COUNT;

  INSERT INTO public.question_revision_log (question_id, change_kind, new_values, reason, changed_by)
  VALUES ('*', 'LOCK', jsonb_build_object('book_id', p_book_id, 'locked_count', v_cnt), 'publish_textbook_edition', p_changed_by);

  RETURN v_cnt;
END;
$pub$;

-- 개편: 구판 보관 + 신판 연결 (구판 수록 데이터는 그대로 둔다)
CREATE OR REPLACE FUNCTION public.archive_textbook_edition(p_old_book_id text, p_new_book_id text DEFAULT NULL)
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $arch$
BEGIN
  UPDATE public.textbook
  SET edition_status = 'ARCHIVED',
      is_archived = true,
      archived_at = coalesce(archived_at, now()),
      superseded_by_book_id = coalesce(p_new_book_id, superseded_by_book_id)
  WHERE book_id::text = p_old_book_id;
END;
$arch$;

REVOKE ALL ON FUNCTION public.lock_questions_with_student_records() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.publish_textbook_edition(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.archive_textbook_edition(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.lock_questions_with_student_records() TO service_role;
GRANT EXECUTE ON FUNCTION public.publish_textbook_edition(text, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.archive_textbook_edition(text, text) TO service_role;

-- ============================================================================
-- 7. 문항 관계 (같은 문제 / 개편본 / 쌍둥이 / 유사)
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.question_relation (
  relation_id bigserial PRIMARY KEY,
  from_question_id text NOT NULL,   -- 새 문항
  to_question_id text NOT NULL,     -- 기준(원본) 문항
  relation_type text NOT NULL CHECK (relation_type IN ('SAME_AS', 'REVISION_OF', 'TWIN_OF', 'SIMILAR_TO')),
  source text,                      -- AUTO_SOURCE_FP | AUTO_TEXT_VISUAL_FP | HUMAN | LEGACY_BACKFILL
  note text,
  created_by text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT question_relation_no_self CHECK (from_question_id <> to_question_id),
  CONSTRAINT question_relation_uniq UNIQUE (from_question_id, to_question_id, relation_type)
);
CREATE INDEX IF NOT EXISTS idx_question_relation_to ON public.question_relation (to_question_id, relation_type);
CREATE INDEX IF NOT EXISTS idx_question_relation_from ON public.question_relation (from_question_id, relation_type);

-- 기존 쌍둥이/유사 문항을 관계 테이블로 복사 (원본 컬럼은 그대로 둔다)
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'question_db' AND column_name = 'parent_question_id'
  ) AND EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'question_db' AND column_name = 'derivation_type'
  ) THEN
    INSERT INTO public.question_relation (from_question_id, to_question_id, relation_type, source)
    SELECT q.question_id::text,
           q.parent_question_id::text,
           CASE WHEN upper(coalesce(q.derivation_type, '')) IN ('TWIN', '쌍둥이') THEN 'TWIN_OF' ELSE 'SIMILAR_TO' END,
           'LEGACY_BACKFILL'
    FROM public.question_db q
    WHERE q.parent_question_id IS NOT NULL
      AND btrim(q.parent_question_id::text) <> ''
      AND q.parent_question_id::text <> q.question_id::text
      AND coalesce(btrim(q.derivation_type), '') <> ''
    ON CONFLICT (from_question_id, to_question_id, relation_type) DO NOTHING;
  END IF;
END $$;

-- ============================================================================
-- 8. 업로드 대기실: 집필팀 업로드 → (자동 매칭) → 사람 검수 → question_db 반영
--    question_db 에는 검수 승인된 것만 들어간다.
-- ============================================================================
CREATE TABLE IF NOT EXISTS public.ingest_batch (
  batch_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  canonical_key text NOT NULL,          -- 예: E|MAX|3-1|본책|1
  target_book_id text,                  -- 반영 대상(초안) 교재
  source_file_name text,                -- 집필자가 올린 원래 파일명 (예: ...1단원(2교).indd)
  source_doc_key text,                  -- 교정 차수 표기를 뺀 문서 키 (예: 초등로지카max3-1 1단원)
  uploaded_by text,
  storage_prefix text,                  -- manuscripts-raw/... 경로
  status text NOT NULL DEFAULT 'PENDING_UPLOAD'
    CHECK (status IN ('PENDING_UPLOAD', 'UPLOADED', 'PROCESSING', 'REVIEW', 'APPLIED', 'SUPERSEDED', 'FAILED')),
  stats jsonb,
  error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  applied_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_ingest_batch_key ON public.ingest_batch (canonical_key, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_ingest_batch_status ON public.ingest_batch (status, created_at);

-- 원고 업로드 전용 비공개 저장소 (서버가 발급한 1회용 링크로만 올리고, 검수 화면은 서명 URL로만 읽음)
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public)
    VALUES ('manuscripts-raw', 'manuscripts-raw', false)
    ON CONFLICT (id) DO NOTHING;

    INSERT INTO storage.buckets (id, name, public)
    VALUES ('question_images', 'question_images', true)
    ON CONFLICT (id) DO NOTHING;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.question_ingest_staging (
  staging_id bigserial PRIMARY KEY,
  batch_id uuid NOT NULL REFERENCES public.ingest_batch(batch_id) ON DELETE CASCADE,
  placement_key text NOT NULL,
  payload jsonb NOT NULL,               -- 파이프라인이 만든 문항 레코드 전체 (question_db 컬럼 형식)
  text_fingerprint text,
  visual_fingerprint text,
  source_fingerprint text,
  match_status text NOT NULL DEFAULT 'NEW'
    CHECK (match_status IN ('NEW', 'SAME_AS_EXISTING', 'IMAGE_UPGRADE', 'REVISION_CANDIDATE', 'CONFLICT')),
  matched_question_id text,
  audit_flags jsonb,                    -- step3_6 자동 감사 결과
  decision text NOT NULL DEFAULT 'PENDING'
    CHECK (decision IN ('PENDING', 'LINK_EXISTING', 'CREATE_NEW', 'CREATE_REVISION', 'SKIP')),
  decided_by text,
  decided_at timestamptz,
  CONSTRAINT question_ingest_staging_uniq UNIQUE (batch_id, placement_key)
);
CREATE INDEX IF NOT EXISTS idx_ingest_staging_review
  ON public.question_ingest_staging (batch_id, decision, match_status);

-- ============================================================================
-- 9. 권한: 새 테이블은 읽기는 로그인 사용자, 쓰기는 service_role(서버)만
-- ============================================================================
ALTER TABLE public.question_revision_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_relation ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ingest_batch ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_ingest_staging ENABLE ROW LEVEL SECURITY;

GRANT SELECT ON public.question_revision_log, public.question_relation,
               public.ingest_batch, public.question_ingest_staging TO authenticated;
GRANT ALL ON public.question_revision_log, public.question_relation,
            public.ingest_batch, public.question_ingest_staging TO service_role;
GRANT USAGE, SELECT ON SEQUENCE public.question_revision_log_log_id_seq,
                                public.question_relation_relation_id_seq,
                                public.question_ingest_staging_staging_id_seq TO service_role;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'question_relation_select_auth') THEN
    CREATE POLICY question_relation_select_auth ON public.question_relation FOR SELECT TO authenticated USING (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'question_revision_log_select_auth') THEN
    CREATE POLICY question_revision_log_select_auth ON public.question_revision_log FOR SELECT TO authenticated USING (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'ingest_batch_select_auth') THEN
    CREATE POLICY ingest_batch_select_auth ON public.ingest_batch FOR SELECT TO authenticated USING (true);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE policyname = 'question_ingest_staging_select_auth') THEN
    CREATE POLICY question_ingest_staging_select_auth ON public.question_ingest_staging FOR SELECT TO authenticated USING (true);
  END IF;
END $$;

COMMIT;

-- ============================================================================
-- 10. 트랜잭션 밖에서 1회 실행: 이미 학생 기록이 있는 문항 잠금
--     (대용량일 수 있어 별도 실행. 결과 숫자 = 잠긴 문항 수)
-- ============================================================================
SELECT public.lock_questions_with_student_records() AS locked_now;

NOTIFY pgrst, 'reload schema';
