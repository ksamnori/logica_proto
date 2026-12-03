-- ============================================================================
-- LOGICA 2계층 멀티테넌트 아키텍처 (법인 그룹 채팅 경계 + 외부 기업 본부 홈 분양 격리) SQL
-- 실행 방법: Supabase Dashboard -> SQL Editor 전체 붙여넣기 후 Run (중복 실행 100% 안전)
--
-- [핵심 아키텍처]
-- 1) 2계층 테넌트 구조 (academy_tenant 확장):
--    - tenant_type: 'HQ'(로지카 본사), 'DIRECT'(로지카 직영 본원·분원), 'FRANCHISE'(가맹 학원), 'EXTERNAL_HQ'(외부 분양 기업)
--    - company_group_id: 사내 메신저 조직도 노출 및 한 채팅방 초대 허용 경계
--      * 로지카 본사 + 대치 본원 + 향후 직영 분원 -> 동일 company_group_id 공유 (통합 협업 허용)
--      * 가맹점 및 외부 분양 기업(EXTERNAL_HQ) -> 각자 고유 company_group_id 부여 (100% 완전 격리)
-- 2) 본부(HQ) 관계형 테이블 7종 멀티테넌트 격리 (tenant_id 스코핑 + 테넌트별 채번 고유성):
--    - hq_member_profile, hq_approval_doc, hq_expense, hq_attendance, hq_contract, hq_payroll, hq_publication
--    - 사번(employee_no)·결재번호(doc_no)·계약번호 등이 타 분양 회사와 충돌하지 않도록 (tenant_id, 번호) 단위로 유니크 인덱스 전환
-- 3) 사내 메신저(internal_chat_room / member) DB 레벨 법인 그룹 격리 트리거 & RLS:
--    - 타 법인/가맹점/외부 분양 기업 구성원을 채팅방에 초대하거나 열람하는 행위를 DB 트리거·RLS 양쪽에서 원천 차단
-- 4) 외부 분양 기업(EXTERNAL_HQ)의 로지카 학원 데이터 접근 원천 차단 (is_super_or_hq_staff 보안 강화)
-- ============================================================================

BEGIN;

-- ----------------------------------------------------------------------------
-- 1. academy_tenant 2계층 그룹 · 화이트라벨링 컬럼 확장 및 기존 데이터 백필
-- ----------------------------------------------------------------------------
ALTER TABLE public.academy_tenant
  ADD COLUMN IF NOT EXISTS company_group_id uuid,
  ADD COLUMN IF NOT EXISTS company_code text,
  ADD COLUMN IF NOT EXISTS custom_domain text,
  ADD COLUMN IF NOT EXISTS workspace_subtitle text,
  ADD COLUMN IF NOT EXISTS enabled_modules jsonb NOT NULL DEFAULT '{}'::jsonb;

-- 1-1) 로지카 본사 및 직영 학원(본원·직영 분원)을 동일 법인 그룹(d59395b0-8c9c-4dd3-9e25-ff569da98abc)으로 묶음
UPDATE public.academy_tenant
   SET company_group_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
 WHERE company_group_id IS NULL
   AND (
     tenant_id IN (
       'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid,
       '1ff4299c-d72b-4d99-97b0-45fee08e3b73'::uuid
     )
     OR upper(coalesce(tenant_type, '')) = 'DIRECT'
     OR (
       upper(coalesce(tenant_type, '')) = 'HQ'
       AND coalesce(name, '') ~ '(천종현|본사|본부)'
     )
     OR (
       upper(coalesce(tenant_type, '')) NOT IN ('FRANCHISE', 'EXTERNAL_HQ')
       AND coalesce(name, '') ~ '(본원|직영)'
     )
   );

-- 1-2) 가맹점(FRANCHISE) 및 외부 분양 기업(EXTERNAL_HQ) 등 나머지는 각자 자신의 tenant_id를 독립 그룹으로 사용
UPDATE public.academy_tenant
   SET company_group_id = tenant_id
 WHERE company_group_id IS NULL;

ALTER TABLE public.academy_tenant
  ALTER COLUMN company_group_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_academy_tenant_company_group
  ON public.academy_tenant (company_group_id, tenant_type);

CREATE UNIQUE INDEX IF NOT EXISTS idx_academy_tenant_company_code_uniq
  ON public.academy_tenant (lower(btrim(company_code)))
  WHERE company_code IS NOT NULL AND btrim(company_code) <> '';

CREATE UNIQUE INDEX IF NOT EXISTS idx_academy_tenant_custom_domain_uniq
  ON public.academy_tenant (lower(btrim(custom_domain)))
  WHERE custom_domain IS NOT NULL AND btrim(custom_domain) <> '';

-- 신규 지점/기업 INSERT 시 company_group_id 자동 세팅 트리거 (직영 분원은 로지카 그룹, 가맹·외부기업은 독립 그룹)
CREATE OR REPLACE FUNCTION public.trg_fn_academy_tenant_group_default()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF NEW.tenant_id IS NULL THEN
    NEW.tenant_id := gen_random_uuid();
  END IF;

  IF NEW.company_group_id IS NULL THEN
    IF upper(coalesce(NEW.tenant_type, '')) = 'DIRECT' THEN
      NEW.company_group_id := 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid;
    ELSE
      NEW.company_group_id := NEW.tenant_id;
    END IF;
  END IF;

  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_academy_tenant_group_default ON public.academy_tenant;
CREATE TRIGGER trg_academy_tenant_group_default
  BEFORE INSERT OR UPDATE ON public.academy_tenant
  FOR EACH ROW
  EXECUTE FUNCTION public.trg_fn_academy_tenant_group_default();

-- ----------------------------------------------------------------------------
-- 2. 보안 헬퍼 함수 강화 (외부 분양 기업 EXTERNAL_HQ 계정의 학원 DB 접근 원천 차단)
-- ----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.current_user_company_group_id()
RETURNS uuid
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(t.company_group_id, i.tenant_id)
  FROM public.instructor i
  LEFT JOIN public.academy_tenant t ON t.tenant_id = i.tenant_id
  WHERE i.instructor_id = auth.uid()
    AND coalesce(i.status, '재직') NOT IN ('퇴직', '퇴사', '가입대기')
  LIMIT 1;
$$;

GRANT EXECUTE ON FUNCTION public.current_user_company_group_id() TO authenticated, service_role;

-- 중요: 외부 분양 기업(EXTERNAL_HQ) 소속 임직원은 로지카 학원/학생 테이블의 HQ 슈퍼권한에서 철저히 제외!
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
          AND coalesce(i.status, '재직') NOT IN ('퇴직', '퇴사', '가입대기')
          AND upper(coalesce(t.tenant_type, '')) <> 'EXTERNAL_HQ'
          AND (
            upper(coalesce(i.role, '')) = 'SUPER_ADMIN'
            OR coalesce(i.position, '') ~ '(최고관리자|대장)'
            OR (
              coalesce(t.company_group_id, i.tenant_id) = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
              AND (
                upper(coalesce(i.role, '')) = 'HQ'
                OR upper(coalesce(t.tenant_type, '')) = 'HQ'
              )
            )
          )
      )
      OR EXISTS (
        SELECT 1
        FROM public.hq_member_profile p
        JOIN public.instructor i ON i.instructor_id = p.instructor_id
        LEFT JOIN public.academy_tenant t ON t.tenant_id = i.tenant_id
        WHERE p.instructor_id = auth.uid()
          AND coalesce(p.work_status, '재직') NOT IN ('퇴직', '가입대기')
          AND upper(coalesce(t.tenant_type, '')) <> 'EXTERNAL_HQ'
          AND (
            p.rank_code = 'SUPER_ADMIN'
            OR coalesce(t.company_group_id, i.tenant_id) = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
          )
      )
    )
  END;
$$;

GRANT EXECUTE ON FUNCTION public.is_super_or_hq_staff() TO authenticated, service_role;

-- ----------------------------------------------------------------------------
-- 3. 본부(HQ) 관계형 테이블 7종 tenant_id 추가 · 백필 · 테넌트별 고유 제약 전환
-- ----------------------------------------------------------------------------

-- 3-1) hq_member_profile
ALTER TABLE public.hq_member_profile
  ADD COLUMN IF NOT EXISTS tenant_id uuid REFERENCES public.academy_tenant(tenant_id) ON DELETE CASCADE;

-- rank_code CHECK 제약에 SUPER_ADMIN 허용 보장
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class tbl ON tbl.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'hq_member_profile'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%rank_code%'
  LOOP
    EXECUTE format('ALTER TABLE public.hq_member_profile DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE public.hq_member_profile
  ADD CONSTRAINT hq_member_profile_rank_code_check
  CHECK (rank_code IN ('STAFF', 'SENIOR', 'TEAM_LEAD', 'DIRECTOR', 'CEO', 'SUPER_ADMIN'));

-- work_status CHECK 제약에 가입대기 허용 보장
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT c.conname
    FROM pg_constraint c
    JOIN pg_class tbl ON tbl.oid = c.conrelid
    JOIN pg_namespace ns ON ns.oid = tbl.relnamespace
    WHERE ns.nspname = 'public'
      AND tbl.relname = 'hq_member_profile'
      AND c.contype = 'c'
      AND pg_get_constraintdef(c.oid) ILIKE '%work_status%'
  LOOP
    EXECUTE format('ALTER TABLE public.hq_member_profile DROP CONSTRAINT IF EXISTS %I', r.conname);
  END LOOP;
END $$;

ALTER TABLE public.hq_member_profile
  ADD CONSTRAINT hq_member_profile_work_status_check
  CHECK (work_status IN ('재직', '휴직', '퇴직', '가입대기'));

UPDATE public.hq_member_profile AS p
   SET tenant_id = CASE
     WHEN t.tenant_type IN ('HQ', 'EXTERNAL_HQ') THEN i.tenant_id
     ELSE 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
   END
  FROM public.instructor AS i
  LEFT JOIN public.academy_tenant AS t ON t.tenant_id = i.tenant_id
 WHERE p.instructor_id = i.instructor_id
   AND p.tenant_id IS NULL;

UPDATE public.hq_member_profile
   SET tenant_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
 WHERE tenant_id IS NULL;

ALTER TABLE public.hq_member_profile
  ALTER COLUMN tenant_id SET DEFAULT 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid,
  ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE public.hq_member_profile DROP CONSTRAINT IF EXISTS hq_member_profile_employee_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hq_member_profile_tenant_emp_no
  ON public.hq_member_profile (tenant_id, employee_no)
  WHERE employee_no IS NOT NULL AND btrim(employee_no) <> '';
CREATE INDEX IF NOT EXISTS idx_hq_member_profile_tenant_dept
  ON public.hq_member_profile (tenant_id, department);

-- 3-2) hq_approval_doc
ALTER TABLE public.hq_approval_doc
  ADD COLUMN IF NOT EXISTS tenant_id uuid REFERENCES public.academy_tenant(tenant_id) ON DELETE CASCADE;

UPDATE public.hq_approval_doc AS d
   SET tenant_id = coalesce(p.tenant_id, 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid)
  FROM public.hq_member_profile AS p
 WHERE d.drafter_id = p.instructor_id
   AND d.tenant_id IS NULL;

UPDATE public.hq_approval_doc
   SET tenant_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
 WHERE tenant_id IS NULL;

ALTER TABLE public.hq_approval_doc
  ALTER COLUMN tenant_id SET DEFAULT 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid,
  ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE public.hq_approval_doc DROP CONSTRAINT IF EXISTS hq_approval_doc_doc_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hq_approval_doc_tenant_doc_no
  ON public.hq_approval_doc (tenant_id, doc_no);
CREATE INDEX IF NOT EXISTS idx_hq_approval_doc_tenant_status
  ON public.hq_approval_doc (tenant_id, status, submitted_at DESC);

-- 3-3) hq_expense
ALTER TABLE public.hq_expense
  ADD COLUMN IF NOT EXISTS tenant_id uuid REFERENCES public.academy_tenant(tenant_id) ON DELETE CASCADE;

UPDATE public.hq_expense AS e
   SET tenant_id = coalesce(p.tenant_id, 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid)
  FROM public.hq_member_profile AS p
 WHERE e.requester_id = p.instructor_id
   AND e.tenant_id IS NULL;

UPDATE public.hq_expense
   SET tenant_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
 WHERE tenant_id IS NULL;

ALTER TABLE public.hq_expense
  ALTER COLUMN tenant_id SET DEFAULT 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid,
  ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE public.hq_expense DROP CONSTRAINT IF EXISTS hq_expense_expense_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hq_expense_tenant_no
  ON public.hq_expense (tenant_id, expense_no);
CREATE INDEX IF NOT EXISTS idx_hq_expense_tenant_date
  ON public.hq_expense (tenant_id, expense_date DESC);

-- 3-4) hq_attendance
ALTER TABLE public.hq_attendance
  ADD COLUMN IF NOT EXISTS tenant_id uuid REFERENCES public.academy_tenant(tenant_id) ON DELETE CASCADE;

UPDATE public.hq_attendance AS a
   SET tenant_id = coalesce(p.tenant_id, 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid)
  FROM public.hq_member_profile AS p
 WHERE a.instructor_id = p.instructor_id
   AND a.tenant_id IS NULL;

UPDATE public.hq_attendance
   SET tenant_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
 WHERE tenant_id IS NULL;

ALTER TABLE public.hq_attendance
  ALTER COLUMN tenant_id SET DEFAULT 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid,
  ALTER COLUMN tenant_id SET NOT NULL;

CREATE INDEX IF NOT EXISTS idx_hq_attendance_tenant_date
  ON public.hq_attendance (tenant_id, work_date DESC);

-- 3-5) hq_contract
ALTER TABLE public.hq_contract
  ADD COLUMN IF NOT EXISTS tenant_id uuid REFERENCES public.academy_tenant(tenant_id) ON DELETE CASCADE;

UPDATE public.hq_contract AS c
   SET tenant_id = coalesce(p.tenant_id, 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid)
  FROM public.hq_member_profile AS p
 WHERE coalesce(c.target_member_id, c.created_by) = p.instructor_id
   AND c.tenant_id IS NULL;

UPDATE public.hq_contract
   SET tenant_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
 WHERE tenant_id IS NULL;

ALTER TABLE public.hq_contract
  ALTER COLUMN tenant_id SET DEFAULT 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid,
  ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE public.hq_contract DROP CONSTRAINT IF EXISTS hq_contract_contract_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hq_contract_tenant_no
  ON public.hq_contract (tenant_id, contract_no);
CREATE INDEX IF NOT EXISTS idx_hq_contract_tenant_status
  ON public.hq_contract (tenant_id, status, created_at DESC);

-- 3-6) hq_payroll
ALTER TABLE public.hq_payroll
  ADD COLUMN IF NOT EXISTS tenant_id uuid REFERENCES public.academy_tenant(tenant_id) ON DELETE CASCADE;

UPDATE public.hq_payroll AS pr
   SET tenant_id = coalesce(p.tenant_id, 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid)
  FROM public.hq_member_profile AS p
 WHERE pr.member_id = p.instructor_id
   AND pr.tenant_id IS NULL;

UPDATE public.hq_payroll
   SET tenant_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
 WHERE tenant_id IS NULL;

ALTER TABLE public.hq_payroll
  ALTER COLUMN tenant_id SET DEFAULT 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid,
  ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE public.hq_payroll DROP CONSTRAINT IF EXISTS hq_payroll_statement_no_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hq_payroll_tenant_no
  ON public.hq_payroll (tenant_id, statement_no);
CREATE INDEX IF NOT EXISTS idx_hq_payroll_tenant_month
  ON public.hq_payroll (tenant_id, pay_month DESC);

-- 3-7) hq_publication
ALTER TABLE public.hq_publication
  ADD COLUMN IF NOT EXISTS tenant_id uuid REFERENCES public.academy_tenant(tenant_id) ON DELETE CASCADE;

UPDATE public.hq_publication AS pb
   SET tenant_id = coalesce(p.tenant_id, 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid)
  FROM public.hq_member_profile AS p
 WHERE pb.editor_id = p.instructor_id
   AND pb.tenant_id IS NULL;

UPDATE public.hq_publication
   SET tenant_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
 WHERE tenant_id IS NULL;

ALTER TABLE public.hq_publication
  ALTER COLUMN tenant_id SET DEFAULT 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid,
  ALTER COLUMN tenant_id SET NOT NULL;

ALTER TABLE public.hq_publication DROP CONSTRAINT IF EXISTS hq_publication_book_code_key;
CREATE UNIQUE INDEX IF NOT EXISTS idx_hq_publication_tenant_code
  ON public.hq_publication (tenant_id, book_code);
CREATE INDEX IF NOT EXISTS idx_hq_publication_tenant_stage
  ON public.hq_publication (tenant_id, stage, press_deadline);

-- ----------------------------------------------------------------------------
-- 4. 사내 메신저(internal_chat_room / internal_chat_member) 법인 그룹 격리
-- ----------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.internal_chat_room') IS NOT NULL THEN
    ALTER TABLE public.internal_chat_room
      ADD COLUMN IF NOT EXISTS company_group_id uuid;

    -- 기존 채팅방 참여자의 소속 그룹을 추적하여 company_group_id 백필
    IF to_regclass('public.internal_chat_member') IS NOT NULL THEN
      UPDATE public.internal_chat_room AS r
         SET company_group_id = sub.grp_id
        FROM (
          SELECT DISTINCT ON (m.room_id)
            m.room_id,
            coalesce(t.company_group_id, i.tenant_id, 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid) AS grp_id
          FROM public.internal_chat_member m
          JOIN public.instructor i ON i.instructor_id = m.instructor_id
          LEFT JOIN public.academy_tenant t ON t.tenant_id = i.tenant_id
          ORDER BY m.room_id
        ) AS sub
       WHERE r.room_id = sub.room_id
         AND r.company_group_id IS NULL;
    END IF;

    UPDATE public.internal_chat_room
       SET company_group_id = 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
     WHERE company_group_id IS NULL;

    CREATE INDEX IF NOT EXISTS idx_internal_chat_room_company_group
      ON public.internal_chat_room (company_group_id, created_at DESC);
  END IF;
END $$;

-- 채팅방 생성 시 생성자의 법인 그룹(company_group_id) 자동 귀속 트리거
CREATE OR REPLACE FUNCTION public.trg_fn_internal_chat_room_set_group()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller_group uuid;
BEGIN
  IF NEW.company_group_id IS NULL THEN
    v_caller_group := public.current_user_company_group_id();
    NEW.company_group_id := coalesce(
      v_caller_group,
      'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid
    );
  END IF;
  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.internal_chat_room') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_internal_chat_room_set_group ON public.internal_chat_room;
    CREATE TRIGGER trg_internal_chat_room_set_group
      BEFORE INSERT ON public.internal_chat_room
      FOR EACH ROW
      EXECUTE FUNCTION public.trg_fn_internal_chat_room_set_group();
  END IF;
END $$;

-- 채팅방 멤버 추가 시 타 법인 그룹(가맹점 / 외부 분양 회사) 교차 초대 원천 차단 트리거
CREATE OR REPLACE FUNCTION public.trg_fn_internal_chat_member_group_guard()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room_group uuid;
  v_member_group uuid;
  v_is_platform_super boolean := false;
BEGIN
  SELECT r.company_group_id
    INTO v_room_group
    FROM public.internal_chat_room r
   WHERE r.room_id = NEW.room_id;

  IF v_room_group IS NULL THEN
    RETURN NEW;
  END IF;

  SELECT
    coalesce(t.company_group_id, i.tenant_id),
    (
      upper(coalesce(i.role, '')) = 'SUPER_ADMIN'
      AND upper(coalesce(t.tenant_type, '')) <> 'EXTERNAL_HQ'
    )
    INTO v_member_group, v_is_platform_super
    FROM public.instructor i
    LEFT JOIN public.academy_tenant t ON t.tenant_id = i.tenant_id
   WHERE i.instructor_id = NEW.instructor_id;

  IF v_is_platform_super THEN
    RETURN NEW;
  END IF;

  IF v_member_group IS NOT NULL AND v_member_group <> v_room_group THEN
    -- 방에 아직 아무도 없거나 최초 멤버 세팅 중이면 첫 멤버 그룹으로 동기화
    IF NOT EXISTS (
      SELECT 1 FROM public.internal_chat_member m WHERE m.room_id = NEW.room_id
    ) THEN
      UPDATE public.internal_chat_room
         SET company_group_id = v_member_group
       WHERE room_id = NEW.room_id;
      RETURN NEW;
    END IF;

    RAISE EXCEPTION '타 회사 또는 독립 가맹점 소속 구성원은 동일한 대화방에 초대할 수 없습니다.'
      USING ERRCODE = '42501';
  END IF;

  RETURN NEW;
END;
$$;

DO $$
BEGIN
  IF to_regclass('public.internal_chat_member') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS trg_internal_chat_member_group_guard ON public.internal_chat_member;
    CREATE TRIGGER trg_internal_chat_member_group_guard
      BEFORE INSERT ON public.internal_chat_member
      FOR EACH ROW
      EXECUTE FUNCTION public.trg_fn_internal_chat_member_group_guard();
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 5. 멀티테넌트 지원 통합 인증 컨텍스트 RPC (resolve_hq_caller_context 업그레이드)
-- ----------------------------------------------------------------------------
DROP FUNCTION IF EXISTS public.resolve_hq_caller_context(uuid);
CREATE OR REPLACE FUNCTION public.resolve_hq_caller_context(
  p_user_id uuid,
  p_override_tenant_id uuid DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_inst jsonb := NULL;
  v_inst_tenant_id uuid := NULL;
  v_tenants jsonb := '[]'::jsonb;
  v_prof jsonb := NULL;
  v_schema_missing boolean := false;
  v_ext_schema_missing boolean := false;
  v_is_db_hq_admin boolean := false;
  v_workspace_tenant_id uuid := 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid;
  v_main_setting_key text := 'MAIN';
  v_extra jsonb := NULL;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT
    i.tenant_id,
    jsonb_build_object(
      'instructor_id', i.instructor_id,
      'name', i.name,
      'role', i.role,
      'position', i.position,
      'chat_position', i.chat_position,
      'department', i.department,
      'tenant_id', i.tenant_id,
      'status', i.status
    )
    INTO v_inst_tenant_id, v_inst
    FROM public.instructor AS i
   WHERE i.instructor_id = p_user_id;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object(
        'tenant_id', t.tenant_id,
        'name', t.name,
        'tenant_type', t.tenant_type,
        'company_group_id', t.company_group_id,
        'company_code', t.company_code,
        'custom_domain', t.custom_domain,
        'workspace_subtitle', t.workspace_subtitle,
        'enabled_modules', t.enabled_modules
      )
    ),
    '[]'::jsonb
  )
    INTO v_tenants
    FROM public.academy_tenant AS t;

  IF to_regclass('public.hq_member_profile') IS NULL THEN
    v_schema_missing := true;
  ELSE
    SELECT to_jsonb(p.*)
      INTO v_prof
      FROM public.hq_member_profile AS p
     WHERE p.instructor_id = p_user_id;
  END IF;

  IF to_regclass('public.hq_attendance') IS NULL THEN
    v_ext_schema_missing := true;
  END IF;

  -- 소속 HQ 워크스페이스 결정 (외부 분양 기업 소속이면 해당 기업의 tenant_id, 수퍼어드민 오버라이드 지원)
  IF p_override_tenant_id IS NOT NULL THEN
    v_workspace_tenant_id := p_override_tenant_id;
  ELSIF v_inst_tenant_id IS NOT NULL AND EXISTS (
    SELECT 1
      FROM public.academy_tenant t
     WHERE t.tenant_id = v_inst_tenant_id
       AND upper(coalesce(t.tenant_type, '')) IN ('HQ', 'EXTERNAL_HQ')
  ) THEN
    v_workspace_tenant_id := v_inst_tenant_id;
  ELSIF v_prof IS NOT NULL AND (v_prof->>'tenant_id') IS NOT NULL THEN
    v_workspace_tenant_id := (v_prof->>'tenant_id')::uuid;
  END IF;

  IF v_workspace_tenant_id <> 'd59395b0-8c9c-4dd3-9e25-ff569da98abc'::uuid THEN
    v_main_setting_key := 't:' || v_workspace_tenant_id::text || ':MAIN';
  END IF;

  IF v_inst IS NOT NULL THEN
    v_is_db_hq_admin := (
      (
        upper(coalesce(v_inst->>'role', '')) = 'SUPER_ADMIN'
        OR coalesce(v_inst->>'position', '') ~ '(최고관리자|대장)'
      )
      OR (v_prof IS NOT NULL AND coalesce(v_prof->>'rank_code', '') IN ('CEO', 'SUPER_ADMIN'))
    );
  END IF;

  IF to_regclass('public.hq_company_settings') IS NOT NULL THEN
    SELECT s.extra_settings
      INTO v_extra
      FROM public.hq_company_settings AS s
     WHERE s.setting_key = v_main_setting_key;
  END IF;

  RETURN jsonb_build_object(
    'instructor', v_inst,
    'tenants', v_tenants,
    'profile', v_prof,
    'schema_missing', v_schema_missing,
    'ext_schema_missing', v_ext_schema_missing,
    'is_db_hq_admin', v_is_db_hq_admin,
    'workspace_tenant_id', v_workspace_tenant_id,
    'permission_settings', CASE WHEN jsonb_typeof(v_extra) = 'object' THEN v_extra->'permission_settings' ELSE NULL END,
    'security_settings', CASE WHEN jsonb_typeof(v_extra) = 'object' THEN v_extra->'security_settings' ELSE NULL END
  );
END;
$$;

REVOKE ALL ON FUNCTION public.resolve_hq_caller_context(uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_hq_caller_context(uuid, uuid) TO service_role;

COMMIT;
