# Logica Admin — Supabase DB Migration 원장 (`supabase/migrations`)

`logica-admin`의 모든 PostgreSQL 스키마·RLS·RPC 변경 사항을 Supabase CLI 표준 타임스탬프 규격(`YYYYMMDDHHMMSS_<name>.sql`)으로 번호화한 공식 원장입니다.

- **멱등성(Idempotent) 원칙**: 모든 마이그레이션 파일은 `IF NOT EXISTS`, `CREATE OR REPLACE`, `DROP POLICY IF EXISTS`를 사용하여 중복 실행해도 기존 데이터가 유실되지 않도록 작성되어 있습니다.
- **하위 호환 유지**: 기존 런타임 API(`src/app/api/question-calibration/route.ts`) 및 관리자 안내 배너가 참조하는 `supabase/*.sql` 사본도 함께 유지됩니다. 새로운 스키마 변경은 반드시 `supabase/migrations/`에 새 타임스탬프 파일로 추가합니다.
- **진단 전용 스크립트**: 스키마를 변경하지 않는 조회용 감사 쿼리는 `supabase/diagnostics/rls_full_audit_diagnostic.sql`에 분리되어 있습니다.

---

## 순차 마이그레이션 목록 (01 ~ 20)

| 순서 | 마이그레이션 파일 (`supabase/migrations/`) | 핵심 역할 |
| :--- | :--- | :--- |
| 01 | `20261120092000_hq_schema.sql` | 본부 그룹웨어 코어 테이블(`hq_member_profile`, 결재, 지출, 근태, 계약, 급여, 출판, 설정) |
| 02 | `20261120092100_hq_patch_publishing_rights.sql` | 출판권·인세·원격 전자서명 감사 컬럼 확장 |
| 03 | `20261120122400_thinking_category_schema.sql` | 사고력(`THK`) 98개 분류 마스터 테이블 및 시드 |
| 04 | `20261120125500_editorial_rls_and_indexes.sql` | 편집/출판 RLS 정책 및 조회 인덱스 보강 |
| 05 | `20261203082800_fix_42703_wrong_attempts_log.sql` | `wrong_attempts_log` 컬럼 보장 및 실시간 채점 트리거 예외 격리 |
| 06 | `20261203083200_fix_55p03_calibration_lock_patch.sql` | 문항 정답률 보정 락 경합(`55P03`) 방지 패치 |
| 07 | `20261203083300_question_rate_calibration.sql` | IRT·종 모양 분산 기반 문항 정답률/난이도 재보정 엔진 |
| 08 | `20261203111000_security_rate_limit_setup.sql` | 인증/로그인 브루트포스 방어용 DB Rate Limit 원장 |
| 09 | `20261203112700_security_rls_hardening_phase1.sql` | 109개 테이블 감사 기반 1차 RLS 잠금 (학부모·수납·교직원 anon 차단) |
| 10 | `20261203114200_security_rls_hardening_phase2.sql` | 2차 미세 RLS 정규화 (우회 쓰기 차단, 출결 임시 정책 제거) |
| 11 | `20261203122100_hq_concurrency_and_auth_rpc.sql` | `hq_company_settings` 원자적 JSONB KV 부분 갱신 RPC & 단일 인증 RPC |
| 12 | `20261203124400_async_job_queue_setup.sql` | 시험지 PDF · 음성 회의록 · 비전 파싱용 비동기 작업 큐(`async_job_queue`) |
| 13 | `20261203131800_hq_multitenant_and_group_isolation.sql` | 2계층 법인 그룹(`company_group_id`) 메신저 격리 & 외부 기업 본부 홈 분양 |
| 14 | `20261203160000_board_sso_and_tenant_bridge.sql` | `logica_board ↔ logica-admin` 일회용 서명 SSO 논스 & 사업자번호 테넌트 브리지 |
| 15 | `20261203220500_fix_42501_authenticated_grants.sql` | 인증 세션(`authenticated`) 누락 권한 보강 패치 |
| 16 | `20261204084500_tc_grading_code_migration.sql` | `TC`(선생님과 고침) 채점 기호 신설 및 `is_completed` 정규화 |
| 17 | `20261207161500_exam_lineage_archive_migration.sql` | 시험지 버전 계보(`root_exam_id`, `version_no`) 및 아카이브 스키마 |
| 18 | `20261209150500_ai_tutor_and_edition_v2.sql` | 교재 개편 판본(`edition_code`) · 시각 도형 스펙(`visual_spec`) · 임베딩 분리(`question_embedding`) · 2계층 오답 사전 · 온톨로지 · 플레이북 |
| 19 | `20261210090000_v2_security_and_answer_verification.sql` | 오답·보상 RPC `service_role` 전용 잠금 · 원자적 힌트 연결 RPC · 공식 정답지 대조 검증 컬럼 및 검수 대기열 뷰(`answer_verification_queue`) |
| 20 | `20261210100000_stage0_student_profile_diagnosis.sql` | 0단계 학생 학습 프로필·유형 숙달도 순수 SQL 집계 RPC · 선생님 진단 검증(`student_diagnosis_feedback`) · 현장 문항 오류 제보 원장 |

---

## 실운영(Production) DB 반영 여부 3초 일괄 검증 쿼리

Supabase Dashboard → **SQL Editor**에서 아래 쿼리 한 줄을 실행하면, 사전 정비 핵심 마이그레이션(08 ~ 14번)이 실운영 DB에 모두 적용되었는지 즉시 `true / false`로 확인할 수 있습니다. `false`로 나오는 항목만 해당 파일을 붙여넣고 실행하시면 됩니다.

```sql
SELECT
  to_regclass('public.api_rate_limit_bucket') IS NOT NULL                           AS m08_rate_limit_applied,
  EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'is_branch_or_super_admin')         AS m09_rls_phase1_applied,
  NOT EXISTS (
    SELECT 1 FROM pg_policies
     WHERE schemaname = 'public' AND tablename = 'attendance' AND policyname = 'temp_open_read_attendance'
  )                                                                                 AS m10_rls_phase2_applied,
  EXISTS (SELECT 1 FROM pg_proc WHERE proname = 'hq_kv_patch_map')                  AS m11_hq_atomic_rpc_applied,
  to_regclass('public.async_job_queue') IS NOT NULL                                 AS m12_async_queue_applied,
  EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'academy_tenant' AND column_name = 'company_group_id'
  )                                                                                 AS m13_multitenant_applied,
  to_regclass('public.bridge_sso_nonce') IS NOT NULL                                AS m14_board_bridge_applied,
  to_regclass('public.tutor_playbook') IS NOT NULL                                  AS m18_ai_tutor_v2_applied,
  to_regclass('public.answer_key_batch') IS NOT NULL                                AS m19_answer_verification_applied,
  to_regclass('public.student_profile_summary') IS NOT NULL                         AS m20_stage0_profile_applied;
```

---

## Supabase CLI 자동 배포 연동 방법 (선택 사항)

Staging / Production 프로젝트를 Supabase CLI로 연결해 자동 배포하려면 프로젝트 루트에서 아래 명령을 사용합니다.

```bash
# 1. 기존 실운영 DB에 이미 수동 실행된 마이그레이션(01~13) 이력 동기화
npx supabase link --project-ref kfwlmbwornivkrvoeqdh
npx supabase migration repair --status applied 20261120092000 20261120092100 20261120122400 20261120125500 20261203082800 20261203083200 20261203083300 20261203111000 20261203112700 20261203114200 20261203122100 20261203124400 20261203131800

# 2. 미적용 신규 마이그레이션(14번 이후) 자동 반영
npx supabase db push
```
