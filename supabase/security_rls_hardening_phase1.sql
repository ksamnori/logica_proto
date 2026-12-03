-- ============================================================================
-- LOGICA 실운영 RLS 감사 결과 기반 1차 무중단 보안 잠금 패치 SQL
-- 기준: rls_full_audit_diagnostic.sql 실사 리포트 (총 109개 테이블 분석 반영)
-- 실행 방법: Supabase Dashboard -> SQL Editor 전체 붙여넣기 후 Run (약 0.3초 완료)
--
-- [핵심 방어 조치 요약]
-- 1) 학부모 원장(parent): 비로그인(anon) 전체 조회·수정·삭제 허용 정책 4종 즉시 제거
--    (학부모 연락처·비밀번호 해시 외부 유출 및 무단 삭제 원천 차단)
-- 2) 수납 원장(payment_history): public 무제한 ALL 정책 제거 + 소속 지점 교직원 격리
-- 3) 상담/민원(parent_request_log): 지점 격리를 무력화하던 Allow all 정책 제거
-- 4) 지점 권한표(tenant_role_permissions): public(anon) 쓰기 차단 + 관리자 전용 변경
-- 5) 채점 기준표(master_grading_code): public(anon) 수정·삭제 차단 (조회만 유지)
-- 6) 강사·임직원 원장(instructor): anon 전체 명단 유출 차단 + 비인가 INSERT 차단
-- 7) 학원/분류/리포트(academy_tenant, admission_test_report, thinking_category, pdf_fields):
--    일반/학부모 OAuth 인증 계정의 무단 수정·삭제 차단 (재직 교직원만 쓰기 허용)
-- 8) 학생 태블릿 클리닉(student_portal/clinic_viewer) 및 구글폼 입학접수(INSERT) 경로는
--    교실 수업 무중단을 위해 100% 호환 보존
-- ============================================================================

BEGIN;

-- 0. 공통 헬퍼 함수 보장 (security_rate_limit_setup.sql 미실행 시에도 단독 동작 보장)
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

CREATE OR REPLACE FUNCTION public.is_active_instructor()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN false
    ELSE EXISTS (
      SELECT 1
      FROM public.instructor i
      WHERE i.instructor_id = auth.uid()
        AND coalesce(i.status, '재직') <> '퇴직'
    )
  END;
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

CREATE OR REPLACE FUNCTION public.is_branch_or_super_admin(p_tenant_id uuid DEFAULT NULL)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT CASE
    WHEN auth.uid() IS NULL THEN false
    WHEN public.is_super_or_hq_staff() THEN true
    ELSE EXISTS (
      SELECT 1
      FROM public.instructor i
      WHERE i.instructor_id = auth.uid()
        AND coalesce(i.status, '재직') <> '퇴직'
        AND (p_tenant_id IS NULL OR i.tenant_id = p_tenant_id)
        AND (
          upper(coalesce(i.role, '')) IN ('SUPER_ADMIN', 'ADMIN', 'MANAGER', 'PRINCIPAL')
          OR coalesce(i.position, '') ~ '(최고관리자|대장|원장|실장)'
        )
    )
  END;
$$;

GRANT EXECUTE ON FUNCTION public.current_instructor_tenant_id() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_active_instructor() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_super_or_hq_staff() TO authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.is_branch_or_super_admin(uuid) TO authenticated, service_role;

-- ============================================================================
-- 1. [치명적 위험 해소] public.parent (학부모 연락처 · 비밀번호 해시 원장)
--    외부 anon 전체 SELECT / INSERT / UPDATE / DELETE 개방 정책 즉시 제거
-- ============================================================================
DROP POLICY IF EXISTS "parent_delete_policy" ON public.parent;
DROP POLICY IF EXISTS "parent_insert_policy" ON public.parent;
DROP POLICY IF EXISTS "parent_select_policy" ON public.parent;
DROP POLICY IF EXISTS "parent_update_policy" ON public.parent;

REVOKE ALL ON public.parent FROM anon;

-- ============================================================================
-- 2. [치명적 위험 해소] public.payment_history (학원 수납 · 결제 원장)
--    public 무제한 ALL 정책 제거 + 소속 지점 교직원 및 본부 관리자만 허용
-- ============================================================================
DROP POLICY IF EXISTS "Allow ALL on payment_history" ON public.payment_history;
DROP POLICY IF EXISTS "Allow all actions" ON public.payment_history;
DROP POLICY IF EXISTS "anyone_read_payment_history" ON public.payment_history;
DROP POLICY IF EXISTS "staff_write_payment_history" ON public.payment_history;
DROP POLICY IF EXISTS "payment_history_staff_tenant_all" ON public.payment_history;

REVOKE ALL ON public.payment_history FROM anon;

CREATE POLICY "payment_history_staff_tenant_all"
  ON public.payment_history
  FOR ALL
  TO authenticated
  USING (
    public.is_super_or_hq_staff()
    OR (
      public.is_active_instructor()
      AND (tenant_id IS NULL OR tenant_id = public.current_instructor_tenant_id())
    )
  )
  WITH CHECK (
    public.is_super_or_hq_staff()
    OR (
      public.is_active_instructor()
      AND (tenant_id IS NULL OR tenant_id = public.current_instructor_tenant_id())
    )
  );

-- ============================================================================
-- 3. [치명적 위험 해소] public.parent_request_log (학부모 요청 · CS 원장)
--    기존 지점 격리 정책을 무력화하던 Allow all operations 정책 제거
-- ============================================================================
DROP POLICY IF EXISTS "Allow all operations for everyone" ON public.parent_request_log;
DROP POLICY IF EXISTS "parent_request_log_super_hq_all" ON public.parent_request_log;

REVOKE ALL ON public.parent_request_log FROM anon;

CREATE POLICY "parent_request_log_super_hq_all"
  ON public.parent_request_log
  FOR ALL
  TO authenticated
  USING (public.is_super_or_hq_staff())
  WITH CHECK (public.is_super_or_hq_staff());

-- ============================================================================
-- 4. [치명적 위험 해소] public.tenant_role_permissions (지점별 권한 매트릭스)
--    roles: [public] 으로 잘못 설정되어 anon 변조가 가능하던 정책 교체
-- ============================================================================
DROP POLICY IF EXISTS "Enable all access for authenticated users" ON public.tenant_role_permissions;
DROP POLICY IF EXISTS "tenant_role_permissions_staff_select" ON public.tenant_role_permissions;
DROP POLICY IF EXISTS "tenant_role_permissions_admin_write" ON public.tenant_role_permissions;

REVOKE ALL ON public.tenant_role_permissions FROM anon;

CREATE POLICY "tenant_role_permissions_staff_select"
  ON public.tenant_role_permissions
  FOR SELECT
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff());

CREATE POLICY "tenant_role_permissions_admin_write"
  ON public.tenant_role_permissions
  FOR ALL
  TO authenticated
  USING (public.is_branch_or_super_admin(tenant_id))
  WITH CHECK (public.is_branch_or_super_admin(tenant_id));

-- ============================================================================
-- 5. [치명적 위험 해소] public.master_grading_code (전사 채점 배점 기준표)
--    anon 수정·삭제 차단 (클리닉/리포트용 SELECT만 유지)
-- ============================================================================
DROP POLICY IF EXISTS "채점 코드 전체 허용" ON public.master_grading_code;
DROP POLICY IF EXISTS "master_grading_code_public_select" ON public.master_grading_code;

REVOKE INSERT, UPDATE, DELETE ON public.master_grading_code FROM anon;

CREATE POLICY "master_grading_code_public_select"
  ON public.master_grading_code
  FOR SELECT
  TO anon, authenticated
  USING (true);

-- ============================================================================
-- 6. [치명적 위험 해소] public.instructor (강사 · 본부 임직원 인사 원장)
--    anon 전체 명단 덤프 차단 + 비인가 계정의 임의 강사 INSERT 차단
-- ============================================================================
DROP POLICY IF EXISTS "Allow anon to search for login" ON public.instructor;
DROP POLICY IF EXISTS "authenticated_read_instructor" ON public.instructor;
DROP POLICY IF EXISTS "강사목록조회" ON public.instructor;
DROP POLICY IF EXISTS "누구나 강사 프로필 조회 가능" ON public.instructor;
DROP POLICY IF EXISTS "누구나 선생님 정보를 조회할 수 있음" ON public.instructor;
DROP POLICY IF EXISTS "모든 유저 INSERT 허용" ON public.instructor;
DROP POLICY IF EXISTS "instructor_admin_manage_all" ON public.instructor;

REVOKE ALL ON public.instructor FROM anon;

CREATE POLICY "instructor_admin_manage_all"
  ON public.instructor
  FOR ALL
  TO authenticated
  USING (public.is_branch_or_super_admin(tenant_id))
  WITH CHECK (public.is_branch_or_super_admin(tenant_id));

-- ============================================================================
-- 7. [권한 상승 차단] academy_tenant, admission_test_report, 분류/PDF 메타 테이블
--    학부모 OAuth 등 일반 authenticated 유저의 무단 UPDATE / DELETE / INSERT 차단
-- ============================================================================
DROP POLICY IF EXISTS "로그인한 사용자는 신규 지점을 등록할 수 있음" ON public.academy_tenant;
DROP POLICY IF EXISTS "로그인한 사용자는 학원 정보를 수정할 수 있음" ON public.academy_tenant;
DROP POLICY IF EXISTS "academy_tenant_super_insert" ON public.academy_tenant;
DROP POLICY IF EXISTS "academy_tenant_admin_update" ON public.academy_tenant;

REVOKE ALL ON public.academy_tenant FROM anon;

CREATE POLICY "academy_tenant_super_insert"
  ON public.academy_tenant
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_super_or_hq_staff());

CREATE POLICY "academy_tenant_admin_update"
  ON public.academy_tenant
  FOR UPDATE
  TO authenticated
  USING (public.is_branch_or_super_admin(tenant_id))
  WITH CHECK (public.is_branch_or_super_admin(tenant_id));

-- admission_test_report: anon 쓰기 권한 회수 + 교직원만 생성·수정·삭제 허용
DROP POLICY IF EXISTS "진단 리포트 통합 관리 허용" ON public.admission_test_report;
DROP POLICY IF EXISTS "admission_test_report_staff_manage" ON public.admission_test_report;

REVOKE INSERT, UPDATE, DELETE ON public.admission_test_report FROM anon;

CREATE POLICY "admission_test_report_staff_manage"
  ON public.admission_test_report
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

-- 입학 신청 테이블: 구글폼/외부 접수용 INSERT는 보존하되 anon의 UPDATE/DELETE 권한 원천 회수
REVOKE UPDATE, DELETE ON public.admission_application FROM anon;
REVOKE SELECT, UPDATE, DELETE ON public.temp_admission_applicants FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.admission_session FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.attendance FROM anon;
REVOKE INSERT, UPDATE, DELETE ON public.individual_makeup FROM anon;
REVOKE ALL ON public.internal_chat_room FROM anon;
REVOKE ALL ON public.internal_chat_member FROM anon;
REVOKE ALL ON public.internal_chat_message FROM anon;
REVOKE ALL ON public.parent_payment_method FROM anon;

-- 마스터 분류 · 문항 · 교재 · PDF 메타 테이블: anon의 쓰기(INSERT/UPDATE/DELETE) 권한 일괄 회수
-- 및 교직원 외 일반 authenticated 계정의 무단 수정 차단
DROP POLICY IF EXISTS "thinking_category_write_authenticated" ON public.thinking_category;
DROP POLICY IF EXISTS "thinking_category_staff_write" ON public.thinking_category;
CREATE POLICY "thinking_category_staff_write"
  ON public.thinking_category
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

DROP POLICY IF EXISTS "Enable delete for authenticated users" ON public.pdf_fields;
DROP POLICY IF EXISTS "Enable insert for authenticated users" ON public.pdf_fields;
DROP POLICY IF EXISTS "Enable update for authenticated users" ON public.pdf_fields;
DROP POLICY IF EXISTS "pdf_fields_staff_write" ON public.pdf_fields;
CREATE POLICY "pdf_fields_staff_write"
  ON public.pdf_fields
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

REVOKE INSERT, UPDATE, DELETE ON
  public.question_db,
  public.textbook,
  public.textbook_question,
  public.master_category,
  public.master_item,
  public.thinking_category,
  public.taxonomy_competency,
  public.prerequisite_mapping,
  public.concept_db,
  public.pdf_fields,
  public.pdf_concept_videos,
  public.exam_master,
  public.exam_item,
  public.class,
  public.enrollment,
  public.student,
  public.class_extra_session,
  public.class_holiday,
  public.class_textbook,
  public.shop_product,
  public.admission_eval_comment,
  public.admission_standard_baseline,
  public.admission_standard_baseline_2610,
  public.admission_standard_meta,
  public.admission_standard_meta_2610
FROM anon;

-- ============================================================================
-- 8. 서버 전용(6_LOCKED) 본부(hq_*) 및 백업 테이블들의 불필요한 anon GRANT 일괄 회수
-- ============================================================================
REVOKE ALL ON
  public.hq_approval_doc,
  public.hq_approval_step,
  public.hq_attendance,
  public.hq_company_settings,
  public.hq_contract,
  public.hq_expense,
  public.hq_member_profile,
  public.hq_payroll,
  public.hq_publication,
  public.call_log,
  public.clinic_pad_device,
  public.clinic_seat_layout,
  public.admin_roles,
  public.automation_rule,
  public.shop_purchase,
  public.point_log,
  public.student_points,
  public.student_incorrect_diagnostic_backup_2611,
  public.student_incorrect_record_o_backup_2611
FROM anon;

COMMIT;

NOTIFY pgrst, 'reload schema';
