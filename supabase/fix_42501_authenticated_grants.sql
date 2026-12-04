-- ============================================================================
-- SQLSTATE 42501 (permission denied for table supply_request / instructor_memo / chat_room)
-- 방어용 권한 보장 패치 (멱등 실행 안전)
-- - anon 권한 회수(REVOKE ALL ... FROM anon) 보안 기조는 그대로 유지하면서,
--   authenticated 및 service_role 역할의 테이블·시퀀스 권한 누락 가능성을 원천 차단합니다.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'supply_request',
    'instructor_memo',
    'chat_room',
    'chat_message'
  ]
  LOOP
    IF to_regclass('public.' || tbl) IS NOT NULL THEN
      EXECUTE format('REVOKE ALL ON public.%I FROM anon', tbl);
      EXECUTE format(
        'GRANT SELECT, INSERT, UPDATE, DELETE ON public.%I TO authenticated, service_role',
        tbl
      );
    END IF;
  END LOOP;
END $$;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO authenticated, service_role;

COMMIT;

NOTIFY pgrst, 'reload schema';
