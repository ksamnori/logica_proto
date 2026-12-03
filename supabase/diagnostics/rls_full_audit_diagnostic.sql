-- ============================================================================
-- LOGICA 전 테이블 RLS · 권한(GRANT) · 정책 전수 감사 진단 SQL (100% 읽기 전용)
-- Supabase Dashboard -> SQL Editor 에 붙여넣기 후 Run 실행
-- 결과로 나오는 단일 행(audit_report JSON)을 복사해 채팅창에 붙여넣어 주세요.
-- (데이터나 스키마를 전혀 변경하지 않는 안전한 조회 쿼리입니다.)
-- ============================================================================

WITH public_tables AS (
  SELECT
    c.oid,
    c.relname::text AS table_name,
    c.relrowsecurity AS rls_enabled,
    c.relforcerowsecurity AS rls_forced
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = 'public'
    AND c.relkind IN ('r', 'p')
),
col_flags AS (
  SELECT
    a.attrelid AS oid,
    bool_or(a.attname = 'tenant_id') AS has_tenant_id,
    max(CASE WHEN a.attname = 'tenant_id' THEN format_type(a.atttypid, a.atttypmod) END) AS tenant_id_type,
    bool_or(a.attname = 'student_id') AS has_student_id,
    bool_or(a.attname = 'instructor_id') AS has_instructor_id
  FROM pg_attribute a
  JOIN public_tables pt ON pt.oid = a.attrelid
  WHERE a.attnum > 0 AND NOT a.attisdropped
  GROUP BY a.attrelid
),
role_grants AS (
  SELECT
    g.table_name::text AS table_name,
    coalesce(
      array_agg(DISTINCT g.privilege_type::text ORDER BY g.privilege_type::text)
        FILTER (WHERE g.grantee::text = 'anon' AND g.privilege_type::text IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')),
      ARRAY[]::text[]
    ) AS anon_grants,
    coalesce(
      array_agg(DISTINCT g.privilege_type::text ORDER BY g.privilege_type::text)
        FILTER (WHERE g.grantee::text = 'authenticated' AND g.privilege_type::text IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')),
      ARRAY[]::text[]
    ) AS auth_grants
  FROM information_schema.role_table_grants g
  WHERE g.table_schema::text = 'public'
    AND g.grantee::text IN ('anon', 'authenticated')
  GROUP BY g.table_name::text
),
pol_agg AS (
  SELECT
    p.tablename::text AS table_name,
    count(*)::integer AS policy_count,
    bool_or(
      ('anon' = ANY(p.roles::text[]) OR 'public' = ANY(p.roles::text[]))
      AND p.cmd::text IN ('ALL', 'SELECT')
      AND coalesce(btrim(p.qual::text), 'true') = 'true'
    ) AS has_anon_open_qual,
    bool_or(
      ('anon' = ANY(p.roles::text[]) OR 'public' = ANY(p.roles::text[]))
      AND p.cmd::text IN ('ALL', 'INSERT')
    ) AS has_anon_insert_policy,
    bool_or(
      ('anon' = ANY(p.roles::text[]) OR 'public' = ANY(p.roles::text[]))
      AND p.cmd::text IN ('ALL', 'UPDATE')
    ) AS has_anon_update_policy,
    bool_or(
      ('anon' = ANY(p.roles::text[]) OR 'public' = ANY(p.roles::text[]))
      AND p.cmd::text IN ('ALL', 'DELETE')
    ) AS has_anon_delete_policy,
    jsonb_agg(
      jsonb_build_object(
        'name', p.policyname::text,
        'cmd', p.cmd::text,
        'roles', p.roles::text[],
        'qual', p.qual::text,
        'with_check', p.with_check::text
      )
      ORDER BY p.policyname::text
    ) AS policies
  FROM pg_policies p
  WHERE p.schemaname::text = 'public'
  GROUP BY p.tablename::text
),
evaluated AS (
  SELECT
    pt.table_name,
    pt.rls_enabled,
    coalesce(cf.has_tenant_id, false) AS has_tenant_id,
    cf.tenant_id_type,
    coalesce(cf.has_student_id, false) AS has_student_id,
    coalesce(cf.has_instructor_id, false) AS has_instructor_id,
    coalesce(rg.anon_grants, ARRAY[]::text[]) AS anon_grants,
    coalesce(rg.auth_grants, ARRAY[]::text[]) AS auth_grants,
    coalesce(pa.policy_count, 0) AS policy_count,
    coalesce(pa.policies, '[]'::jsonb) AS policies,
    CASE
      WHEN NOT pt.rls_enabled AND (coalesce(rg.anon_grants, ARRAY[]::text[]) && ARRAY['INSERT', 'UPDATE', 'DELETE']::text[])
        THEN '1_CRITICAL_RLS_OFF_ANON_WRITE'
      WHEN NOT pt.rls_enabled AND ('SELECT' = ANY(coalesce(rg.anon_grants, ARRAY[]::text[])))
        THEN '2_HIGH_RLS_OFF_ANON_READ'
      WHEN NOT pt.rls_enabled
        THEN '3_MEDIUM_RLS_OFF_AUTH_ONLY'
      WHEN pt.rls_enabled AND (
        ('INSERT' = ANY(coalesce(rg.anon_grants, ARRAY[]::text[])) AND coalesce(pa.has_anon_insert_policy, false))
        OR ('UPDATE' = ANY(coalesce(rg.anon_grants, ARRAY[]::text[])) AND coalesce(pa.has_anon_update_policy, false))
        OR ('DELETE' = ANY(coalesce(rg.anon_grants, ARRAY[]::text[])) AND coalesce(pa.has_anon_delete_policy, false))
      )
        THEN '4_HIGH_RLS_ON_ANON_WRITE_POLICY'
      WHEN pt.rls_enabled AND coalesce(pa.has_anon_open_qual, false) AND ('SELECT' = ANY(coalesce(rg.anon_grants, ARRAY[]::text[])))
        THEN '5_WARN_RLS_ON_ANON_OPEN_SELECT'
      WHEN pt.rls_enabled AND coalesce(pa.policy_count, 0) = 0
        THEN '6_LOCKED_RLS_ON_NO_POLICY'
      ELSE '7_OK_RLS_SCOPED'
    END AS risk_grade
  FROM public_tables pt
  LEFT JOIN col_flags cf ON cf.oid = pt.oid
  LEFT JOIN role_grants rg ON rg.table_name = pt.table_name
  LEFT JOIN pol_agg pa ON pa.table_name = pt.table_name
)
SELECT jsonb_build_object(
  'totalTables', count(*),
  'rlsDisabledCount', count(*) FILTER (WHERE NOT rls_enabled),
  'criticalAnonWriteCount', count(*) FILTER (WHERE risk_grade IN ('1_CRITICAL_RLS_OFF_ANON_WRITE', '4_HIGH_RLS_ON_ANON_WRITE_POLICY')),
  'tables', coalesce(
    jsonb_agg(
      jsonb_build_object(
        'table', table_name,
        'risk', risk_grade,
        'rls', rls_enabled,
        'tenantCol', CASE WHEN has_tenant_id THEN tenant_id_type ELSE NULL END,
        'studentCol', has_student_id,
        'instructorCol', has_instructor_id,
        'anonGrants', anon_grants,
        'authGrants', auth_grants,
        'policyCount', policy_count,
        'policies', policies
      )
      ORDER BY risk_grade ASC, table_name ASC
    ),
    '[]'::jsonb
  )
) AS audit_report
FROM evaluated;
