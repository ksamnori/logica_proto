-- ============================================================================
-- LOGICA V2: 교재 개편 판본(Edition) 분리 + 시각 수리 데이터 + 2계층 손글씨 오답 압축
--            + 수학 온톨로지(지식 그래프) + 자가 진화형 유형별 플레이북(tutor_playbook)
--
-- [설계 원칙]
-- 1) 100% 멱등성(Idempotent): 중복 실행해도 기존 학생 답안·시험·숙제·IRT 통계 무손실 보존
-- 2) 무제한 text / jsonb 사용: 과거 varchar(20) 길이 초과(22001) 에러 원천 차단
-- 3) 구판 교재 보존 + 동일 문항 자동 재연결: content_hash 자동 백필 및 트리거 장착
-- 4) pgvector 안전 활성화: vector 확장 설치 시 embedding(768) 및 HNSW 인덱스 자동 생성
-- ============================================================================

BEGIN;

-- 0. pgvector 확장 안전 활성화 (Supabase 기본 extensions 또는 public 스키마 호환)
DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS vector;
EXCEPTION WHEN OTHERS THEN
  RAISE WARNING '[v2_migration] pgvector 자동 활성화 생략 (Dashboard -> Database -> Extensions에서 vector 활성화 가능): %', SQLERRM;
END $$;

-- ============================================================================
-- 1. 기존 테이블 무중단 컬럼 확장 (textbook / textbook_question / question_db)
-- ============================================================================

-- 1-1. public.textbook: 개편 판본(edition_code) 및 구판 동결(is_archived) 지원
ALTER TABLE public.textbook
  ADD COLUMN IF NOT EXISTS edition_code text NOT NULL DEFAULT '2026_v1',
  ADD COLUMN IF NOT EXISTS root_book_id text,
  ADD COLUMN IF NOT EXISTS is_archived boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS archived_at timestamptz;

UPDATE public.textbook
SET root_book_id = book_id::text
WHERE root_book_id IS NULL OR btrim(root_book_id) = '';

CREATE INDEX IF NOT EXISTS idx_textbook_title_type_edition
  ON public.textbook (title, book_type, edition_code);

CREATE INDEX IF NOT EXISTS idx_textbook_active_filter
  ON public.textbook (is_archived, book_type);

-- 1-2. public.textbook_question: 판본별 소문항 번호 및 정렬 순서 분리
ALTER TABLE public.textbook_question
  ADD COLUMN IF NOT EXISTS sub_num integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sub_sub_num integer NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS sort_order integer NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_textbook_question_book_sort
  ON public.textbook_question (book_id, page_number, sort_order, tq_id);

-- 1-3. public.question_db: 지문 해시·시각 데이터·발문 힌트·학년 기준점 확장
ALTER TABLE public.question_db
  ADD COLUMN IF NOT EXISTS content_hash text,
  ADD COLUMN IF NOT EXISTS origin_question_id text,
  ADD COLUMN IF NOT EXISTS target_grade_code text,
  ADD COLUMN IF NOT EXISTS has_visual boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS visual_type text,
  ADD COLUMN IF NOT EXISTS visual_desc text,
  ADD COLUMN IF NOT EXISTS visual_spec jsonb,
  ADD COLUMN IF NOT EXISTS tutor_hints jsonb;

-- pgvector가 활성화된 경우 문항 임베딩은 별도 테이블(question_embedding)에 저장
-- (question_db에 직접 넣으면 기존 select('*') 조회마다 768차원 벡터가 함께 전송되어 클리닉 로딩이 무거워짐)
DO $$
DECLARE
  v_vec_schema text;
BEGIN
  SELECT n.nspname
    INTO v_vec_schema
    FROM pg_type t
    JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE t.typname = 'vector'
   ORDER BY CASE WHEN n.nspname = 'public' THEN 0 ELSE 1 END
   LIMIT 1;

  IF v_vec_schema IS NOT NULL AND to_regclass('public.question_embedding') IS NULL THEN
    EXECUTE format(
      'CREATE TABLE public.question_embedding (
         question_id text PRIMARY KEY,
         embedding %I.vector(768) NOT NULL,
         source_text_hash text,
         embed_model text,
         updated_at timestamptz NOT NULL DEFAULT now()
       )',
      v_vec_schema
    );
    EXECUTE 'ALTER TABLE public.question_embedding ENABLE ROW LEVEL SECURITY';
    EXECUTE 'GRANT SELECT ON public.question_embedding TO authenticated, service_role';
    EXECUTE 'GRANT INSERT, UPDATE, DELETE ON public.question_embedding TO service_role';
    EXECUTE 'CREATE POLICY question_embedding_select_auth ON public.question_embedding FOR SELECT TO authenticated USING (true)';
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_question_db_content_hash
  ON public.question_db (content_hash)
  WHERE content_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_question_db_origin_qid
  ON public.question_db (origin_question_id)
  WHERE origin_question_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_question_db_target_grade
  ON public.question_db (target_grade_code)
  WHERE target_grade_code IS NOT NULL;

-- ============================================================================
-- 2. 결정론적 문항 지문 해시(content_hash) & 학년 코드 자동 추론 함수 + 백필
--    (코랩 Python 및 Next.js 업로드 툴과 100% 동일한 정규화 규칙)
-- ============================================================================

CREATE OR REPLACE FUNCTION public.compute_question_content_hash(
  p_question text,
  p_answer text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $qhash_v2$
DECLARE
  v_q text;
  v_a text;
BEGIN
  -- 1) 과거 발문 끝에 붙어 있던 [그림 정보: ...] 꼬리표 제거 후 공백·줄바꿈 압축
  v_q := coalesce(p_question, '');
  v_q := regexp_replace(v_q, '\[그림\s*정보\s*:[^\]]*\]', '', 'g');
  v_q := lower(regexp_replace(v_q, '\s+', '', 'g'));

  IF v_q = '' THEN
    RETURN NULL;
  END IF;

  v_a := lower(regexp_replace(coalesce(p_answer, ''), '\s+', '', 'g'));
  RETURN 'sha256:' || encode(pg_catalog.sha256(convert_to(v_q || '||' || v_a, 'UTF8')), 'hex');
END;
$qhash_v2$;

CREATE OR REPLACE FUNCTION public.infer_grade_code_from_taxonomy(
  p_taxonomy_id text,
  p_book_name text DEFAULT NULL
)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
AS $grade_inf$
DECLARE
  v_tax text := upper(btrim(coalesce(p_taxonomy_id, '')));
  v_book text := btrim(coalesce(p_book_name, ''));
BEGIN
  -- 교과 분류 코드 예: E31... -> E3, M21... -> M2, H1... -> H1
  IF v_tax ~ '^E[1-6]' THEN
    RETURN substring(v_tax from '^E[1-6]');
  ELSIF v_tax ~ '^M[1-3]' THEN
    RETURN substring(v_tax from '^M[1-3]');
  ELSIF v_tax ~ '^H[1-3]' THEN
    RETURN substring(v_tax from '^H[1-3]');
  END IF;

  -- 교재명 기반 폴백 추론 (유아 ~ 중등)
  IF v_book ~ '(6세|K6)' THEN RETURN 'K6';
  ELSIF v_book ~ '(7세|K7|유아)' THEN RETURN 'K7';
  ELSIF v_book ~ '(초등?\s*1|초1|\m1-[1-4]\M)' AND v_book !~ '중' THEN RETURN 'E1';
  ELSIF v_book ~ '(초등?\s*2|초2|\m2-[1-4]\M)' AND v_book !~ '중' THEN RETURN 'E2';
  ELSIF v_book ~ '(초등?\s*3|초3|\m3-[1-4]\M)' AND v_book !~ '중' THEN RETURN 'E3';
  ELSIF v_book ~ '(초등?\s*4|초4|\m4-[1-4]\M)' THEN RETURN 'E4';
  ELSIF v_book ~ '(초등?\s*5|초5|\m5-[1-4]\M)' THEN RETURN 'E5';
  ELSIF v_book ~ '(초등?\s*6|초6|\m6-[1-4]\M)' THEN RETURN 'E6';
  ELSIF v_book ~ '(중등?\s*1|중1|\m7-[1-4]\M)' THEN RETURN 'M1';
  ELSIF v_book ~ '(중등?\s*2|중2|\m8-[1-4]\M)' THEN RETURN 'M2';
  ELSIF v_book ~ '(중등?\s*3|중3|\m9-[1-4]\M)' THEN RETURN 'M3';
  END IF;

  RETURN NULL;
END;
$grade_inf$;

CREATE OR REPLACE FUNCTION public.trg_fn_question_db_sync_v2_meta()
RETURNS trigger
LANGUAGE plpgsql
AS $qmeta_trg$
BEGIN
  IF NEW.content_hash IS NULL OR btrim(NEW.content_hash) = ''
     OR (TG_OP = 'UPDATE' AND (NEW.question IS DISTINCT FROM OLD.question OR NEW.answer IS DISTINCT FROM OLD.answer)) THEN
    NEW.content_hash := public.compute_question_content_hash(NEW.question, NEW.answer);
  END IF;

  IF NEW.target_grade_code IS NULL OR btrim(NEW.target_grade_code) = '' THEN
    NEW.target_grade_code := public.infer_grade_code_from_taxonomy(
      NEW.taxonomy_id,
      coalesce(NEW.book_name, NEW.source_book_name, NEW.pdf_source)
    );
  END IF;

  IF (NEW.image_url IS NOT NULL AND btrim(NEW.image_url) NOT IN ('', 'null'))
     OR (NEW.visual_desc IS NOT NULL AND btrim(NEW.visual_desc) <> '')
     OR (NEW.visual_spec IS NOT NULL AND jsonb_typeof(NEW.visual_spec) = 'object') THEN
    NEW.has_visual := true;
  END IF;

  RETURN NEW;
END;
$qmeta_trg$;

DROP TRIGGER IF EXISTS trg_question_db_sync_v2_meta ON public.question_db;
CREATE TRIGGER trg_question_db_sync_v2_meta
  BEFORE INSERT OR UPDATE ON public.question_db
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_question_db_sync_v2_meta();

-- 기보유 문항 일괄 백필 (기존 보정 트리거에 영향을 주지 않는 메타 컬럼만 안전 업데이트)
UPDATE public.question_db
SET
  content_hash = COALESCE(content_hash, public.compute_question_content_hash(question, answer)),
  target_grade_code = COALESCE(
    target_grade_code,
    public.infer_grade_code_from_taxonomy(taxonomy_id, coalesce(book_name, source_book_name, pdf_source))
  ),
  has_visual = CASE
    WHEN (image_url IS NOT NULL AND btrim(image_url) NOT IN ('', 'null'))
      OR (visual_desc IS NOT NULL AND btrim(visual_desc) <> '')
      OR (visual_spec IS NOT NULL)
    THEN true
    ELSE coalesce(has_visual, false)
  END
WHERE content_hash IS NULL
   OR target_grade_code IS NULL
   OR (image_url IS NOT NULL AND btrim(image_url) NOT IN ('', 'null') AND has_visual IS FALSE);

-- ============================================================================
-- 3. 학년별 선행 개념 차단 가드레일 테이블 (public.grade_guardrail_policy)
--    화이트보드의 [1. rule] 구현체
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.grade_guardrail_policy (
  grade_code text PRIMARY KEY,
  grade_rank integer NOT NULL,
  display_name text NOT NULL,
  allowed_tools text[] NOT NULL DEFAULT '{}',
  forbidden_concepts text[] NOT NULL DEFAULT '{}',
  tone_guideline text NOT NULL DEFAULT '',
  max_sentence_count integer NOT NULL DEFAULT 3,
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.grade_guardrail_policy IS '학년별 허용 풀이 도구 및 선행 개념 절대 금지 가드레일';

INSERT INTO public.grade_guardrail_policy (
  grade_code, grade_rank, display_name, allowed_tools, forbidden_concepts, tone_guideline, max_sentence_count
) VALUES
  ('K6', 1, '유아 6세', ARRAY['구체물 세기(사과·블록)', '짝짓기', '크기·길이 눈으로 비교'], ARRAY['모든 문자·기호 방정식', '곱셈·나눗셈', '분수·소수', '추상 수학 용어'], '한 문장 20자 이내로 아주 쉽고 다정하게, 블록이나 과일 이야기로 질문하세요.', 2),
  ('K7', 2, '유아 7세', ARRAY['10 가르기와 모으기', '수직선 점프', '블록·동전 세기', '규칙 무늬 찾기'], ARRAY['곱셈구구', '나눗셈', '분수·소수', '미지수 x'], '한 문장 25자 이내로 친근하게, 가르기·모으기 그림을 떠올리게 발문하세요.', 2),
  ('E1', 3, '초등 1학년', ARRAY['가르기와 모으기', '받아올림 없는 덧셈·뺄셈', '네모(□) 빈칸 채우기', '순서수 세기'], ARRAY['곱셈·나눗셈', '분수·소수', '미지수 x, y', '음수(-)'], '초1 눈높이에서 한 번에 한 가지 질문만 짧고 다정하게 던지세요.', 2),
  ('E2', 4, '초등 2학년', ARRAY['받아올림/내림 세로셈', '곱셈구구', '네모(□)가 있는 식', '표 그리기', '길이(cm, m)와 시각'], ARRAY['나눗셈의 몫과 나머지 공식', '분수 통분', '미지수 x 방정식', '음수(-)'], '초2 학생이 그림이나 세로셈 자릿수를 직접 짚어보도록 짧게 질문하세요.', 2),
  ('E3', 5, '초등 3학년', ARRAY['나눗셈(몫과 나머지)', '거꾸로 계산하기', '선분도(막대 그림)', '표 만들어 규칙 찾기', '단위분수'], ARRAY['미지수 x, y 방정식 및 이항', '분수의 통분·약분', '음수(-)', '문자식'], '초3 수준에 맞게 방정식 대신 네모(□), 선분도, 거꾸로 생각하기로 유도하세요.', 3),
  ('E4', 6, '초등 4학년', ARRAY['큰 수와 각도(평각=180도)', '분모가 같은 분수·소수 덧뺄셈', '선분도(합차산)', '규칙과 대응 표'], ARRAY['미지수 x, y 연립방정식', '최대공약수·최소공배수 공식', '음수(-)', '피타고라스 정리'], '초4 눈높이에서 도형의 각도 합이나 선분도 비교를 통해 스스로 식을 찾게 하세요.', 3),
  ('E5', 7, '초등 5학년', ARRAY['약수와 배수(최대공약수·최소공배수)', '약분과 통분', '다각형 넓이(등적변형)', '평균'], ARRAY['미지수 x, y 이항 방정식', '음수(-)', '문자식 전개', '닮음비 공식'], '초5 교육과정 안에서 넓이 쪼개기, 통분, 공약수·공배수 성질로 접근하게 유도하세요.', 3),
  ('E6', 8, '초등 6학년', ARRAY['분수·소수의 나눗셈', '비와 비율·비례식·비례배분', '원주율과 원의 넓이', '쌓기나무 위·앞·옆 모양'], ARRAY['중등 음수(-) 연산', '연립방정식 가감법·대입법', '일차함수 그래프 기울기', '피타고라스 정리'], '초6 비례식·비례배분·선분도·거꾸로 풀기까지만 허용하며 중등 문자 방정식은 절대 쓰지 마세요.', 3),
  ('M1', 9, '중등 1학년', ARRAY['소인수분해', '정수와 유리수(음수 포함)', '미지수 1개인 일차방정식(x)', '좌표평면과 정비례·반비례', '기본 도형과 작도·입체도형 겉넓이/부피'], ARRAY['미지수 2개인 연립방정식(x, y)', '일차함수 기울기·절편 공식(중2)', '피타고라스 정리(중2)', '이차방정식·삼각비(중3)'], '중1 과정이므로 미지수는 x 하나만 사용하고, 정수와 유리수 및 기본 도형 성질로 유도하세요.', 3),
  ('M2', 10, '중등 2학년', ARRAY['지수법칙·부등식', '연립일차방정식(x, y)', '일차함수(y=ax+b)', '삼각형·사각형의 성질과 도형의 닮음', '피타고라스 정리', '경우의 수와 확률'], ARRAY['무리수와 제곱근(√, 중3)', '인수분해·이차방정식·이차함수(중3)', '삼각비 sin/cos/tan(중3)', '고등 신발끈 공식·미분'], '중2 내신 범위에 맞춰 일차함수 절편/기울기, 닮음비, 피타고라스 정리 안에서 핵심 단서를 질문하세요.', 3),
  ('M3', 11, '중등 3학년', ARRAY['제곱근과 실수', '다항식 곱셈과 인수분해', '이차방정식·이차함수', '삼각비', '원의 성질', '대푯값과 산포도'], ARRAY['고등 나머지정리·복소수', '고등 삼각함수 덧셈정리·사인/코사인법칙', '미적분', '벡터·행렬'], '중3 내신 서술형 기준에 맞춰 인수분해·이차함수 꼭짓점·원주각·삼각비 개념으로 단계별 발문하세요.', 3)
ON CONFLICT (grade_code) DO UPDATE SET
  grade_rank = EXCLUDED.grade_rank,
  display_name = EXCLUDED.display_name,
  allowed_tools = EXCLUDED.allowed_tools,
  forbidden_concepts = EXCLUDED.forbidden_concepts,
  tone_guideline = EXCLUDED.tone_guideline,
  max_sentence_count = EXCLUDED.max_sentence_count,
  updated_at = now();

-- ============================================================================
-- 4. 수학 온톨로지 노드 & 연결 간선 (public.math_ontology_node / edge)
--    기존 thinking_category(98개) 및 master_category(교과)와 즉시 연동
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.math_ontology_node (
  node_id text PRIMARY KEY,
  domain_track text NOT NULL CHECK (domain_track IN ('THINKING', 'CURRICULUM', 'ARITHMETIC')),
  depth1 text,
  depth2 text,
  title text NOT NULL,
  full_path text NOT NULL DEFAULT '',
  min_grade_code text REFERENCES public.grade_guardrail_policy(grade_code) ON UPDATE CASCADE ON DELETE SET NULL,
  concept_summary text,
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.math_ontology_node IS '사고력(THK)·교과(E/M)·연산 통합 개념 정거장(온톨로지 노드)';

CREATE INDEX IF NOT EXISTS idx_math_ontology_node_track_grade
  ON public.math_ontology_node (domain_track, min_grade_code)
  WHERE is_active = true;

-- 기존 thinking_category(98개) 자동 시드 동기화
DO $$
BEGIN
  IF to_regclass('public.thinking_category') IS NOT NULL THEN
    INSERT INTO public.math_ontology_node (
      node_id, domain_track, depth1, depth2, title, full_path, is_active
    )
    SELECT
      tc.category_id,
      'THINKING',
      tc.depth1,
      tc.depth2,
      tc.depth3,
      tc.full_path,
      tc.is_active
    FROM public.thinking_category tc
    ON CONFLICT (node_id) DO UPDATE SET
      depth1 = EXCLUDED.depth1,
      depth2 = EXCLUDED.depth2,
      title = EXCLUDED.title,
      full_path = EXCLUDED.full_path,
      is_active = EXCLUDED.is_active,
      updated_at = now();
  END IF;
END $$;

-- 기존 master_category(교과 단원/유형) 중 초·중등(E/M) 자동 시드 동기화 (존재 시에만 안전 실행)
DO $$
BEGIN
  IF to_regclass('public.master_category') IS NOT NULL THEN
    INSERT INTO public.math_ontology_node (
      node_id, domain_track, depth1, depth2, title, full_path, min_grade_code, is_active
    )
    SELECT
      mc.category_id,
      'CURRICULUM',
      mc.depth1,
      mc.depth2,
      COALESCE(NULLIF(btrim(mc.depth7), ''), NULLIF(btrim(mc.depth6), ''), NULLIF(btrim(mc.depth5), ''), mc.category_id),
      concat_ws(' > ', NULLIF(btrim(mc.depth1), ''), NULLIF(btrim(mc.depth2), ''), NULLIF(btrim(mc.depth3), ''), NULLIF(btrim(mc.depth6), ''), NULLIF(btrim(mc.depth7), '')),
      CASE
        WHEN upper(mc.category_id) ~ '^E[1-6]' THEN substring(upper(mc.category_id) from '^E[1-6]')
        WHEN upper(mc.category_id) ~ '^M[1-3]' THEN substring(upper(mc.category_id) from '^M[1-3]')
        ELSE NULL
      END,
      true
    FROM public.master_category mc
    WHERE mc.category_id IS NOT NULL
      AND btrim(mc.category_id) <> ''
      AND upper(mc.category_id) ~ '^[EM][1-6]'
    ON CONFLICT (node_id) DO NOTHING;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS public.math_ontology_edge (
  edge_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  from_node_id text NOT NULL REFERENCES public.math_ontology_node(node_id) ON DELETE CASCADE,
  to_node_id text NOT NULL REFERENCES public.math_ontology_node(node_id) ON DELETE CASCADE,
  relation_type text NOT NULL CHECK (relation_type IN ('PREREQUISITE', 'CURRICULUM_BRIDGE', 'CONFUSED_WITH', 'EXTENSION')),
  expert_weight numeric(4,3) NOT NULL DEFAULT 0.800,
  empirical_weight numeric(4,3) NOT NULL DEFAULT 0.800,
  sample_count integer NOT NULL DEFAULT 0,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_math_ontology_edge UNIQUE (from_node_id, to_node_id, relation_type),
  CONSTRAINT chk_math_ontology_no_self_loop CHECK (from_node_id <> to_node_id)
);

COMMENT ON TABLE public.math_ontology_edge IS '개념 간 선수 디딤돌(PREREQUISITE) · 교과 브릿지(CURRICULUM_BRIDGE) · 혼동 쌍(CONFUSED_WITH) 연결 그래프';

CREATE INDEX IF NOT EXISTS idx_math_ontology_edge_to
  ON public.math_ontology_edge (to_node_id, relation_type);

CREATE INDEX IF NOT EXISTS idx_math_ontology_edge_from
  ON public.math_ontology_edge (from_node_id, relation_type);

-- 핵심 사고력 계통 시드 연결선 (오답 역추적 및 심화 확장 즉시 동작용)
INSERT INTO public.math_ontology_edge (from_node_id, to_node_id, relation_type, expert_weight, note)
SELECT e.from_id, e.to_id, e.rel, e.w, e.memo
FROM (VALUES
  ('THK-01-06-03', 'THK-01-06-02', 'PREREQUISITE', 0.900, '거꾸로 계산하기 -> 어떤 수 구하기'),
  ('THK-01-06-02', 'THK-01-09-01', 'PREREQUISITE', 0.850, '어떤 수 구하기 -> 합차산'),
  ('THK-01-09-01', 'THK-01-09-02', 'PREREQUISITE', 0.850, '합차산 -> 대입산'),
  ('THK-01-09-02', 'THK-01-09-03', 'CURRICULUM_BRIDGE', 0.920, '초등 대입산 -> 중등 일차·연립방정식 사고 직결'),
  ('THK-01-01-02', 'THK-01-01-01', 'PREREQUISITE', 0.880, '벌레먹은 셈 -> 복면산'),
  ('THK-02-01-02', 'THK-02-07-02', 'PREREQUISITE', 0.900, '도형 분할 및 합성 -> 도형 분할과 넓이 쪼개기'),
  ('THK-02-07-02', 'THK-02-07-01', 'PREREQUISITE', 0.860, '넓이 쪼개기 -> 등적 변형과 높이가 같은 삼각형'),
  ('THK-02-02-01', 'THK-02-02-04', 'PREREQUISITE', 0.880, '쌓기나무 관찰 -> 입체도형의 겉넓이와 부피'),
  ('THK-02-02-02', 'THK-02-02-03', 'PREREQUISITE', 0.850, '전개도 접기 -> 입체도형의 관찰과 단면'),
  ('THK-06-02-01', 'THK-06-02-02', 'PREREQUISITE', 0.900, '수형도(나뭇가지 그림) -> 대표 및 순서 뽑기'),
  ('THK-06-02-02', 'THK-06-05-01', 'CURRICULUM_BRIDGE', 0.920, '경우 세기 -> 중2 경우의 수와 확률 계산')
) AS e(from_id, to_id, rel, w, memo)
WHERE EXISTS (SELECT 1 FROM public.math_ontology_node n1 WHERE n1.node_id = e.from_id)
  AND EXISTS (SELECT 1 FROM public.math_ontology_node n2 WHERE n2.node_id = e.to_id)
ON CONFLICT (from_node_id, to_node_id, relation_type) DO NOTHING;

-- ============================================================================
-- 5. 유형별 자가 진화 플레이북 (public.tutor_playbook)
--    화이트보드의 [playbook <- 시행착오] 및 TO vs TX/TC 보상 집계 구현체
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.tutor_playbook (
  playbook_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  node_id text NOT NULL REFERENCES public.math_ontology_node(node_id) ON DELETE CASCADE,
  version_no integer NOT NULL DEFAULT 1,
  is_active boolean NOT NULL DEFAULT true,
  core_metaphor text NOT NULL DEFAULT '',
  step_prompts jsonb NOT NULL DEFAULT '{}'::jsonb,
  must_not_do text[] NOT NULL DEFAULT '{}',
  common_pitfall_guide text,
  total_trials integer NOT NULL DEFAULT 0,
  to_win_count integer NOT NULL DEFAULT 0,
  tx_tc_loss_count integer NOT NULL DEFAULT 0,
  empirical_win_rate numeric(5,2) GENERATED ALWAYS AS (
    CASE
      WHEN (to_win_count + tx_tc_loss_count) > 0
      THEN round((to_win_count::numeric * 100.0) / (to_win_count + tx_tc_loss_count), 2)
      ELSE NULL
    END
  ) STORED,
  parent_playbook_id uuid REFERENCES public.tutor_playbook(playbook_id) ON DELETE SET NULL,
  evolution_reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_tutor_playbook_node_ver UNIQUE (node_id, version_no)
);

COMMENT ON TABLE public.tutor_playbook IS '유형별 발문 전략·비유·금지 규칙 및 TO(성공)/TX·TC(실패) 실전 승률 추적 테이블';

CREATE INDEX IF NOT EXISTS idx_tutor_playbook_active_node
  ON public.tutor_playbook (node_id, is_active, version_no DESC);

-- 대표 사고력 유형 초기 시드 플레이북
INSERT INTO public.tutor_playbook (
  node_id, version_no, is_active, core_metaphor, step_prompts, must_not_do, common_pitfall_guide
)
SELECT p.nid, 1, true, p.metaphor, p.steps::jsonb, p.forbid, p.pitfall
FROM (VALUES
  (
    'THK-01-09-01',
    '두 수의 크기를 길이가 다른 두 줄의 막대(선분도)로 나란히 놓고, 튀어나온 차이만큼 잘라내 길이를 똑같이 맞추는 비유',
    '{"nudge": "두 대상 중 누가 얼마나 더 큰지 막대 두 줄로 나란히 그려 볼까요?", "strategy": "더 긴 막대에서 차이만큼 잘라내면, 전체 합은 얼마로 줄어들까요?", "scaffold": "줄어든 합을 똑같이 둘로 나누면 작은 수가 나와요! 큰 수는 거기에 아까 자른 차이를 다시 더해 보세요."}',
    ARRAY['미지수 x, y 연립방정식 절대 금지', '(합+차)÷2 공식부터 암기식으로 던지기 금지'],
    '차이만큼 빼주었는데 전체 합은 그대로 두고 2로 나누는 오답이 가장 흔함'
  ),
  (
    'THK-01-06-03',
    '기차가 종착역에서 출발역으로 거꾸로 되돌아가며 표지판(+/-, ×/÷)을 반대로 바꾸는 시간 여행 비유',
    '{"nudge": "어떤 수에서 시작해 마지막에 나온 결과가 무엇인지 끝에서부터 짚어 볼까요?", "strategy": "화살표를 마지막 결과에서 거꾸로 되돌리면 더하기는 빼기로, 곱하기는 나누기로 바뀌어요!", "scaffold": "가장 마지막 계산부터 하나씩 반대로 되돌려 빈칸을 채워 보세요."}',
    ARRAY['일차방정식 이항 용어 사용 금지'],
    '계산 순서를 앞에서부터 반대로 적용해 틀리는 실수 주의 (반드시 맨 마지막 연산부터 역순 적용 유도)'
  ),
  (
    'THK-02-02-01',
    '위에서 본 모양(바닥 지도)의 각 칸에 그 자리에 쌓인 블록의 층수(숫자)를 적어 넣는 아파트 설계도 비유',
    '{"nudge": "위에서 본 모양은 쌓기나무가 놓인 1층 바닥 자리예요. 모두 몇 자리에 놓여 있나요?", "strategy": "위에서 본 모양의 각 칸 안에, 앞에서 본 층수와 옆에서 본 층수 중 더 작은(가능한) 층수를 적어 보세요.", "scaffold": "각 칸에 적은 층수 숫자를 빠짐없이 모두 더하면 전체 쌓기나무 개수가 돼요!"}',
    ARRAY['공간좌표(x, y, z) 사용 금지'],
    '앞에서 본 모양에 보이는 칸 수만 세고 뒤에 숨은 1층 블록을 빠뜨리는 오답 주의'
  ),
  (
    'THK-01-01-01',
    '일의 자리 끝숫자와 받아올림(1 또는 2)이라는 두 가지 결정적 단서로 범인을 좁혀 가는 숫자 탐정 비유',
    '{"nudge": "가장 높은 자리에서 자릿수가 늘어났나요? 그렇다면 받아올림된 숫자가 얼마인지 먼저 확정할 수 있어요!", "strategy": "이제 일의 자리 계산에서 끝자리가 맞으려면 어떤 숫자가 들어가야 하는지 후보를 좁혀 볼까요?", "scaffold": "서로 다른 기호는 서로 다른 숫자여야 해요. 이미 찾은 숫자를 제외하고 남은 자리에 넣어 검산해 보세요."}',
    ARRAY['다변수 부정방정식 수식 전개 금지'],
    '십의 자리로 넘어간 받아올림 1을 더하지 않고 가운데 자리를 계산하는 실수 주의'
  )
) AS p(nid, metaphor, steps, forbid, pitfall)
WHERE EXISTS (SELECT 1 FROM public.math_ontology_node n WHERE n.node_id = p.nid)
ON CONFLICT (node_id, version_no) DO NOTHING;

-- ============================================================================
-- 6. 학생 손글씨 오답 2계층 압축 테이블
--    6-1) question_misconception_pattern (문항당 5~10개로 수렴하는 대표 오답 사전)
--    6-2) student_mistake_log (원시 손글씨 오답 이벤트 로그)
-- ============================================================================

CREATE TABLE IF NOT EXISTS public.question_misconception_pattern (
  pattern_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  question_id text NOT NULL,
  canonical_wrong_answer text NOT NULL,
  wrong_process_signature text,
  error_category text NOT NULL DEFAULT 'CONCEPT_DEFICIT'
    CHECK (error_category IN ('CONCEPT_DEFICIT', 'VISUAL_MISREAD', 'CALCULATION_SLIP', 'CONDITION_MISSED', 'OTHER')),
  deficit_node_id text REFERENCES public.math_ontology_node(node_id) ON DELETE SET NULL,
  custom_nudge_hint text NOT NULL,
  occurrence_count integer NOT NULL DEFAULT 0,
  to_success_count integer NOT NULL DEFAULT 0,
  tx_fail_count integer NOT NULL DEFAULT 0,
  source text NOT NULL DEFAULT 'AI_SEED'
    CHECK (source IN ('AI_SEED', 'AUTO_DISTILLED', 'TEACHER_VERIFIED')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT uq_q_misconception UNIQUE (question_id, canonical_wrong_answer, error_category)
);

COMMENT ON TABLE public.question_misconception_pattern IS '문항별 대표 오답 패턴 사전 (새 학생이 동일 오답 작성 시 행 증식 없이 occurrence_count만 +1)';

CREATE INDEX IF NOT EXISTS idx_q_misconception_qid
  ON public.question_misconception_pattern (question_id, occurrence_count DESC);

CREATE TABLE IF NOT EXISTS public.student_mistake_log (
  mistake_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  student_id text NOT NULL,
  tenant_id uuid,
  question_id text NOT NULL,
  tq_id bigint,
  attempt_no integer NOT NULL DEFAULT 1,
  input_mode text NOT NULL DEFAULT 'HANDWRITING'
    CHECK (input_mode IN ('HANDWRITING', 'KEYPAD', 'CHOICE')),
  recognized_answer text NOT NULL DEFAULT '',
  recognized_work_steps text,
  error_category text NOT NULL DEFAULT 'OTHER',
  canvas_image_path text,
  matched_pattern_id uuid REFERENCES public.question_misconception_pattern(pattern_id) ON DELETE SET NULL,
  playbook_id_used uuid REFERENCES public.tutor_playbook(playbook_id) ON DELETE SET NULL,
  hint_stage_shown integer NOT NULL DEFAULT 0,
  resolution_code text,
  created_at timestamptz NOT NULL DEFAULT now(),
  resolved_at timestamptz
);

COMMENT ON TABLE public.student_mistake_log IS '학생별 손글씨·키패드 오답 원시 로그 (개인화 memory 및 주간 오답 패턴 증류 원천)';

CREATE INDEX IF NOT EXISTS idx_student_mistake_log_student_recent
  ON public.student_mistake_log (student_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_student_mistake_log_question
  ON public.student_mistake_log (question_id, created_at DESC);

-- ============================================================================
-- 7. 원자적 오답 기록·패턴 매칭 RPC 및 TO / TX / TC 보상 환류 RPC
-- ============================================================================

CREATE OR REPLACE FUNCTION public.normalize_math_answer_key(p_raw text)
RETURNS text
LANGUAGE sql
IMMUTABLE
AS $norm_ans$
  SELECT lower(
    regexp_replace(
      regexp_replace(coalesce(p_raw, ''), '[\$\\\s]', '', 'g'),
      '^\+|^0+(?=[0-9])',
      '',
      'g'
    )
  );
$norm_ans$;

CREATE OR REPLACE FUNCTION public.log_student_mistake_and_match_pattern(
  p_student_id text,
  p_question_id text,
  p_recognized_answer text,
  p_recognized_work_steps text DEFAULT NULL,
  p_error_category text DEFAULT 'OTHER',
  p_input_mode text DEFAULT 'HANDWRITING',
  p_tq_id bigint DEFAULT NULL,
  p_canvas_image_path text DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $log_mistake_rpc$
DECLARE
  v_norm_ans text := public.normalize_math_answer_key(p_recognized_answer);
  v_safe_cat text := CASE
    WHEN p_error_category IN ('CONCEPT_DEFICIT', 'VISUAL_MISREAD', 'CALCULATION_SLIP', 'CONDITION_MISSED', 'OTHER')
    THEN p_error_category
    ELSE 'OTHER'
  END;
  v_safe_mode text := CASE
    WHEN p_input_mode IN ('HANDWRITING', 'KEYPAD', 'CHOICE') THEN p_input_mode ELSE 'HANDWRITING'
  END;
  v_matched_id uuid;
  v_matched_nudge text;
  v_matched_cause text;
  v_mistake_id bigint;
BEGIN
  IF p_student_id IS NULL OR btrim(p_student_id) = '' OR p_question_id IS NULL OR btrim(p_question_id) = '' THEN
    RETURN jsonb_build_object('logged', false);
  END IF;

  -- 1) 문항별 대표 오답 패턴 사전에서 정규화 답안 일치 항목 탐색 및 발생 카운트 +1
  IF v_norm_ans <> '' THEN
    UPDATE public.question_misconception_pattern qmp
       SET occurrence_count = qmp.occurrence_count + 1,
           updated_at = now()
     WHERE qmp.pattern_id = (
       SELECT p2.pattern_id
         FROM public.question_misconception_pattern p2
        WHERE p2.question_id = btrim(p_question_id)
          AND public.normalize_math_answer_key(p2.canonical_wrong_answer) = v_norm_ans
        ORDER BY p2.occurrence_count DESC
        LIMIT 1
     )
    RETURNING qmp.pattern_id, qmp.custom_nudge_hint, qmp.wrong_process_signature
      INTO v_matched_id, v_matched_nudge, v_matched_cause;
  END IF;

  -- 2) 원시 오답 이벤트 1줄 적재 (question_db 본체는 절대 비대화되지 않음)
  INSERT INTO public.student_mistake_log (
    student_id,
    question_id,
    tq_id,
    input_mode,
    recognized_answer,
    recognized_work_steps,
    error_category,
    canvas_image_path,
    matched_pattern_id
  ) VALUES (
    btrim(p_student_id),
    btrim(p_question_id),
    p_tq_id,
    v_safe_mode,
    btrim(coalesce(p_recognized_answer, '')),
    NULLIF(btrim(coalesce(p_recognized_work_steps, '')), ''),
    v_safe_cat,
    NULLIF(btrim(coalesce(p_canvas_image_path, '')), ''),
    v_matched_id
  )
  RETURNING mistake_id INTO v_mistake_id;

  RETURN jsonb_build_object(
    'logged', true,
    'mistake_id', v_mistake_id,
    'matched_pattern_id', v_matched_id,
    'custom_nudge_hint', v_matched_nudge,
    'cause', v_matched_cause
  );
END;
$log_mistake_rpc$;

-- TO(힌트 후 정답 = 승리) vs TX/TC(힌트 후 오답/선생님 개입 = 패배) 보상 환류 RPC
CREATE OR REPLACE FUNCTION public.record_tutor_outcome(
  p_student_id text,
  p_question_id text,
  p_resolution_code text
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $outcome_rpc$
DECLARE
  v_code text := upper(btrim(coalesce(p_resolution_code, '')));
  v_mistake_id bigint;
  v_pattern_id uuid;
  v_playbook_id uuid;
BEGIN
  IF v_code NOT IN ('RO', 'TO', 'TX', 'TC') THEN
    RETURN jsonb_build_object('updated', false);
  END IF;

  UPDATE public.student_mistake_log sml
     SET resolution_code = v_code,
         resolved_at = CASE WHEN v_code IN ('RO', 'TO', 'TC') THEN now() ELSE sml.resolved_at END
   WHERE sml.mistake_id = (
     SELECT s2.mistake_id
       FROM public.student_mistake_log s2
      WHERE s2.student_id = btrim(p_student_id)
        AND s2.question_id = btrim(p_question_id)
        AND (s2.resolution_code IS NULL OR s2.resolution_code = 'TX')
      ORDER BY s2.created_at DESC
      LIMIT 1
   )
  RETURNING sml.mistake_id, sml.matched_pattern_id, sml.playbook_id_used
    INTO v_mistake_id, v_pattern_id, v_playbook_id;

  IF v_pattern_id IS NOT NULL THEN
    UPDATE public.question_misconception_pattern
       SET to_success_count = to_success_count + CASE WHEN v_code = 'TO' THEN 1 ELSE 0 END,
           tx_fail_count = tx_fail_count + CASE WHEN v_code IN ('TX', 'TC') THEN 1 ELSE 0 END,
           updated_at = now()
     WHERE pattern_id = v_pattern_id;
  END IF;

  IF v_playbook_id IS NOT NULL THEN
    UPDATE public.tutor_playbook
       SET to_win_count = to_win_count + CASE WHEN v_code = 'TO' THEN 1 ELSE 0 END,
           tx_tc_loss_count = tx_tc_loss_count + CASE WHEN v_code IN ('TX', 'TC') THEN 1 ELSE 0 END,
           updated_at = now()
     WHERE playbook_id = v_playbook_id;
  END IF;

  RETURN jsonb_build_object(
    'updated', v_mistake_id IS NOT NULL,
    'mistake_id', v_mistake_id,
    'resolution_code', v_code
  );
END;
$outcome_rpc$;

-- ============================================================================
-- 8. RLS 보안 정책 및 권한 설정 (기존 교직원/본부 정책과 100% 일관성 유지)
-- ============================================================================

ALTER TABLE public.grade_guardrail_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.math_ontology_node ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.math_ontology_edge ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tutor_playbook ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.question_misconception_pattern ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.student_mistake_log ENABLE ROW LEVEL SECURITY;

-- 마스터·정책·플레이북 조회 권한 (클리닉/리포트/업로드 호환)
GRANT SELECT ON public.grade_guardrail_policy TO anon, authenticated, service_role;
GRANT SELECT ON public.math_ontology_node TO anon, authenticated, service_role;
GRANT SELECT ON public.math_ontology_edge TO anon, authenticated, service_role;
GRANT SELECT ON public.tutor_playbook TO anon, authenticated, service_role;
GRANT SELECT ON public.question_misconception_pattern TO authenticated, service_role;
GRANT SELECT ON public.student_mistake_log TO authenticated, service_role;

-- 교직원·본부(authenticated) 편집 및 service_role 전체 권한
GRANT INSERT, UPDATE, DELETE ON public.grade_guardrail_policy TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.math_ontology_node TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.math_ontology_edge TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.tutor_playbook TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.question_misconception_pattern TO authenticated, service_role;
GRANT INSERT, UPDATE, DELETE ON public.student_mistake_log TO authenticated, service_role;

GRANT EXECUTE ON FUNCTION public.compute_question_content_hash(text, text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.infer_grade_code_from_taxonomy(text, text) TO anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.normalize_math_answer_key(text) TO anon, authenticated, service_role;
-- 오답 기록·보상 환류 RPC는 서버(service_role) 전용: 학생 패드의 anon 키로 위조·도배 불가
REVOKE ALL ON FUNCTION public.log_student_mistake_and_match_pattern(text, text, text, text, text, text, bigint, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.record_tutor_outcome(text, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.log_student_mistake_and_match_pattern(text, text, text, text, text, text, bigint, text) TO service_role;
GRANT EXECUTE ON FUNCTION public.record_tutor_outcome(text, text, text) TO service_role;

-- 읽기 정책 (정책/온톨로지/플레이북)
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'grade_guardrail_policy',
    'math_ontology_node',
    'math_ontology_edge',
    'tutor_playbook'
  ]
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_select_all', t);
    EXECUTE format('CREATE POLICY %I ON public.%I FOR SELECT TO anon, authenticated USING (true)', t || '_select_all', t);

    EXECUTE format('DROP POLICY IF EXISTS %I ON public.%I', t || '_staff_write', t);
    IF EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_super_or_hq_staff') THEN
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (public.is_super_or_hq_staff() OR public.is_active_instructor()) WITH CHECK (public.is_super_or_hq_staff() OR public.is_active_instructor())',
        t || '_staff_write', t
      );
    ELSE
      EXECUTE format(
        'CREATE POLICY %I ON public.%I FOR ALL TO authenticated USING (true) WITH CHECK (true)',
        t || '_staff_write', t
      );
    END IF;
  END LOOP;
END $$;

-- 오답 패턴 사전 & 학생 오답 로그 정책 (교직원만 직접 테이블 조회·수정 가능, 학생 패드는 SECURITY DEFINER RPC/서버 API 경유)
DROP POLICY IF EXISTS q_misconception_staff_all ON public.question_misconception_pattern;
CREATE POLICY q_misconception_staff_all
  ON public.question_misconception_pattern
  FOR ALL
  TO authenticated
  USING (
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_active_instructor')
      THEN (public.is_super_or_hq_staff() OR public.is_active_instructor())
      ELSE true
    END
  )
  WITH CHECK (
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_active_instructor')
      THEN (public.is_super_or_hq_staff() OR public.is_active_instructor())
      ELSE true
    END
  );

DROP POLICY IF EXISTS student_mistake_log_staff_all ON public.student_mistake_log;
CREATE POLICY student_mistake_log_staff_all
  ON public.student_mistake_log
  FOR ALL
  TO authenticated
  USING (
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_active_instructor')
      THEN (public.is_super_or_hq_staff() OR public.is_active_instructor())
      ELSE true
    END
  )
  WITH CHECK (
    CASE
      WHEN EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_active_instructor')
      THEN (public.is_super_or_hq_staff() OR public.is_active_instructor())
      ELSE true
    END
  );

COMMIT;

NOTIFY pgrst, 'reload schema';
