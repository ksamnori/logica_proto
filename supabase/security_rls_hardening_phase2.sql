-- ============================================================================
-- LOGICA 실운영 RLS 감사 결과 기반 2차 미세 틈새 클린업 & 정규화 패치 SQL
-- 기준: 1차 패치 이후 재진단 리포트 (109개 테이블 전수 대조 완료)
-- 실행 방법: Supabase Dashboard -> SQL Editor 전체 붙여넣기 후 Run (약 0.3초 완료)
--
-- [핵심 조치 요약]
-- 1) 일반 OAuth 인증 계정(학부모 등 authenticated)의 우회 쓰기·삭제 차단 (10개 테이블):
--    internal_chat_room, pdf_concept_videos, admission_eval_comment,
--    admission_standard_baseline, admission_standard_meta 및 클리닉/오답 강사 정책을
--    재직 교직원·본부 임직원(is_active_instructor / is_super_or_hq_staff) 전용으로 제한
-- 2) 외부 출결 열람 구멍 차단 (attendance):
--    임시 정책 temp_open_read_attendance 제거 + anon 권한 전량 회수
--    (패드 등원은 서버 액션 autoAttendOnPadLogin, 학부모 앱은 parent_read_attendance 사용 검증 완료)
-- 3) 레거시 roles: [public] 인증 전용 정책 30여 종을 TO authenticated 로 일괄 정규화
-- 4) 잔여 잠금·격리 테이블 36종의 불필요한 anon GRANT 일괄 회수 +
--    학생 패드 homework_assignment 읽기 호환 보강(쓰기 권한은 회수)
-- ============================================================================

BEGIN;

-- ============================================================================
-- 1. 일반 authenticated(학부모 OAuth 등) 계정의 우회 쓰기·삭제 차단
-- ============================================================================

-- 1-1) 사내 메신저 방(internal_chat_room): 누구나 방 생성(check: true) 제거 -> 교직원·본부만 허용
DROP POLICY IF EXISTS "새 채팅방 생성 허용" ON public.internal_chat_room;
DROP POLICY IF EXISTS "internal_chat_room_staff_insert" ON public.internal_chat_room;

CREATE POLICY "internal_chat_room_staff_insert"
  ON public.internal_chat_room
  FOR INSERT
  TO authenticated
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

-- 1-2) 교재 개념 영상(pdf_concept_videos): auth.role()='authenticated' 쓰기 제거 -> 교직원·본부만 허용
DROP POLICY IF EXISTS "관리자 영상 삭제 허용" ON public.pdf_concept_videos;
DROP POLICY IF EXISTS "관리자 영상 수정 허용" ON public.pdf_concept_videos;
DROP POLICY IF EXISTS "관리자 영상 추가 허용" ON public.pdf_concept_videos;
DROP POLICY IF EXISTS "pdf_concept_videos_staff_write" ON public.pdf_concept_videos;

CREATE POLICY "pdf_concept_videos_staff_write"
  ON public.pdf_concept_videos
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

-- 1-3) 입학 진단 기준표·코멘트 메타 3종: 조회(SELECT)는 리포트 인쇄용으로 유지하되 쓰기는 교직원·본부만 허용
DROP POLICY IF EXISTS "평가 코멘트 통합 관리 허용" ON public.admission_eval_comment;
DROP POLICY IF EXISTS "admission_eval_comment_staff_write" ON public.admission_eval_comment;

CREATE POLICY "admission_eval_comment_staff_write"
  ON public.admission_eval_comment
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

DROP POLICY IF EXISTS "평가 기준표 통합 관리 허용" ON public.admission_standard_baseline;
DROP POLICY IF EXISTS "admission_standard_baseline_staff_write" ON public.admission_standard_baseline;

CREATE POLICY "admission_standard_baseline_staff_write"
  ON public.admission_standard_baseline
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

DROP POLICY IF EXISTS "평가 메타데이터 통합 관리 허용" ON public.admission_standard_meta;
DROP POLICY IF EXISTS "admission_standard_meta_staff_write" ON public.admission_standard_meta;

CREATE POLICY "admission_standard_meta_staff_write"
  ON public.admission_standard_meta
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

-- 1-4) 클리닉·오답 테이블의 authenticated 무제한(qual: true) 강사 정책을 실제 교직원·본부로 제한
--      (교실 학생 태블릿용 TO anon 패드 정책은 무중단 유지를 위해 그대로 보존)
DROP POLICY IF EXISTS "강사_클리닉예약_통합관리" ON public.clinic_reservation;
CREATE POLICY "강사_클리닉예약_통합관리"
  ON public.clinic_reservation
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

DROP POLICY IF EXISTS "강사_클리닉결과_통합관리" ON public.clinic_round_result;
CREATE POLICY "강사_클리닉결과_통합관리"
  ON public.clinic_round_result
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

DROP POLICY IF EXISTS "강사_클리닉세션_통합관리" ON public.clinic_session_state;
DROP POLICY IF EXISTS "staff_delete_clinic_session" ON public.clinic_session_state;
CREATE POLICY "강사_클리닉세션_통합관리"
  ON public.clinic_session_state
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

DROP POLICY IF EXISTS "강사_클리닉태스크_통합관리" ON public.clinic_task;
CREATE POLICY "강사_클리닉태스크_통합관리"
  ON public.clinic_task
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

DROP POLICY IF EXISTS "강사_오답기록_통합관리" ON public.student_incorrect_record;
CREATE POLICY "강사_오답기록_통합관리"
  ON public.student_incorrect_record
  FOR ALL
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff())
  WITH CHECK (public.is_active_instructor() OR public.is_super_or_hq_staff());

DROP POLICY IF EXISTS "staff_delete_student_homework_answer" ON public.student_homework_answer;
CREATE POLICY "staff_delete_student_homework_answer"
  ON public.student_homework_answer
  FOR DELETE
  TO authenticated
  USING (public.is_active_instructor() OR public.is_super_or_hq_staff());

-- ============================================================================
-- 2. 외부 출결 열람 임시 정책(temp_open_read_attendance) 제거 및 anon 권한 회수
-- ============================================================================
DROP POLICY IF EXISTS "temp_open_read_attendance" ON public.attendance;

REVOKE ALL ON public.attendance FROM anon;
REVOKE ALL ON public.individual_makeup FROM anon;

-- 외부 입학 신청 테이블: INSERT만 유지하고 불필요한 SELECT 권한 회수
REVOKE SELECT, UPDATE, DELETE ON public.admission_application FROM anon;

-- ============================================================================
-- 3. 레거시 roles: [public] 으로 남아 있던 인증(auth.uid) 전용 정책들을
--    TO authenticated 로 일괄 정규화 (존재하는 정책만 안전하게 변경)
-- ============================================================================
DO $$
DECLARE
  r record;
BEGIN
  FOR r IN
    SELECT * FROM (VALUES
      ('admission_application', '관리자_무적삭제권한'),
      ('admission_session', 'Admin can insert admission sessions'),
      ('admission_session', 'Admin can update admission sessions'),
      ('admission_session', '관리자_무적삭제권한'),
      ('admission_test_report', 'Admin can insert admission reports'),
      ('admission_test_report', 'Admin can update admission reports'),
      ('admission_test_report', 'All instructors can view admission reports'),
      ('admission_test_report', 'Parents can view own child admission reports'),
      ('admission_test_report', 'Students can view own admission reports'),
      ('admission_test_report', '관리자_무적삭제권한'),
      ('attendance', 'All instructors can view attendance'),
      ('attendance', 'Parents can view own child attendance'),
      ('attendance', 'Students can view own attendance'),
      ('attendance', '관리자_무적삭제권한'),
      ('class', 'Admin can update classes'),
      ('enrollment', '관리자_무적삭제권한'),
      ('individual_makeup', '관리자_무적삭제권한'),
      ('instructor', 'Admin can view all instructors'),
      ('instructor', '관리자_절대권한'),
      ('instructor', '본인 로그인 시 프로필 등 자신의 정보 수정 가'),
      ('internal_chat_member', '강사_멤버수정'),
      ('internal_chat_member', '강사_멤버조회'),
      ('internal_chat_member', '강사_멤버추가'),
      ('internal_chat_message', 'View internal messages if member'),
      ('internal_chat_message', '강사_메시지작성'),
      ('internal_chat_message', '강사_메시지조회'),
      ('internal_chat_room', 'Allow room creation for all admins'),
      ('internal_chat_room', '강사_방생성'),
      ('internal_chat_room', '강사_방조회'),
      ('parent_payment_method', 'Parent can manage own payment methods'),
      ('parent_request_log', '관리자_무적삭제권한'),
      ('student', 'Instructors except assistants can update students'),
      ('student', 'Parent can view own children'),
      ('student', 'Student can update own profile'),
      ('student', 'Student can view self'),
      ('chat_message', 'View messages in own rooms'),
      ('chat_room', 'View own chat rooms')
    ) AS t(tbl, pol)
  LOOP
    IF EXISTS (
      SELECT 1
      FROM pg_policies
      WHERE schemaname = 'public'
        AND tablename = r.tbl
        AND policyname = r.pol
    ) THEN
      EXECUTE format('ALTER POLICY %I ON public.%I TO authenticated', r.pol, r.tbl);
    END IF;
  END LOOP;
END $$;

-- ============================================================================
-- 4. 학생 패드 과제 조회(homework_assignment) 호환 보강 + 잔여 anon 권한 일괄 회수
-- ============================================================================
-- 학생 클리닉 태블릿(/student/portal, /clinic/viewer)이 anon 상태로 과제 목록을 읽을 수 있도록
-- SELECT 정책 대상에 anon을 포함하되, anon의 INSERT/UPDATE/DELETE 권한은 완전히 회수합니다.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'homework_assignment'
      AND policyname = 'anyone_read_homework_assignment'
  ) THEN
    ALTER POLICY "anyone_read_homework_assignment" ON public.homework_assignment TO anon, authenticated;
  END IF;
END $$;

REVOKE INSERT, UPDATE, DELETE ON
  public.homework_assignment,
  public.game_questions
FROM anon;

-- 비로그인(anon) 접근이 전혀 필요 없는 격리/잠금 테이블 36종의 잔여 anon GRANT 전량 회수
REVOKE ALL ON
  public.class_performance,
  public.clinic_log,
  public.lesson_progress,
  public.question_db_hq,
  public.question_db_hq_n,
  public.student_category_analysis,
  public.student_exam_result,
  public.student_progress,
  public.academy_billing,
  public.agenda,
  public.alimtalk_queue,
  public.chat_message,
  public.chat_room,
  public.class_instructor_history,
  public.class_report_comment,
  public.class_schedule,
  public.class_thresholds,
  public.consultation_log,
  public.contest_db_access,
  public.daily_lesson_log,
  public.hq_admins,
  public.hq_permissions,
  public.instructor_memo,
  public.instructor_quick_memo,
  public.lesson_log_student_comment,
  public.monthly_report_comment,
  public.notification_log,
  public.progress_exclusion,
  public.pub_contest_problems,
  public.pub_word_problem_tags,
  public.question_calibration_stat,
  public.question_statistics,
  public.student_ability_stat,
  public.student_school_exam,
  public.student_textbook_start,
  public.supply_request
FROM anon;

COMMIT;

NOTIFY pgrst, 'reload schema';
