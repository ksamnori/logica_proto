// src/lib/clinicServerClients.ts
// 클리닉 AI 라우트(/api/clinic-grade, /api/clinic-hint) 전용 서버 Supabase 클라이언트
//
// - getClinicServiceClient(): service_role 키 전용. 오답 기록 RPC, 학생 실력 지수, 오답 로그 등
//   학생 개인정보·쓰기 작업에만 사용합니다. 키가 없으면 null을 반환해 기능만 조용히 꺼집니다.
//   (익명 키로 폴백하지 않습니다. 학생 패드와 같은 권한으로 비공개 데이터에 접근하는 것을 막기 위함)
// - getClinicReaderClient(): 공개 조회 전용(question_db, 학년 가드레일, 온톨로지, 플레이북).
//   service_role 키가 있으면 그것을, 없으면 익명 키를 사용합니다.

import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import {
  ensureCleanSupabaseServerEnv,
  getCleanSupabaseAnonKey,
  getCleanSupabaseServiceRoleKey,
  getCleanSupabaseUrl,
} from "./supabaseEnvSanitizer";

ensureCleanSupabaseServerEnv();

const clientOptions = {
  auth: { persistSession: false, autoRefreshToken: false },
} as const;

export function getClinicServiceClient(): SupabaseClient | null {
  const url = getCleanSupabaseUrl();
  const serviceKey = getCleanSupabaseServiceRoleKey();
  if (!url || !serviceKey) return null;
  return createClient(url, serviceKey, clientOptions);
}

export function getClinicReaderClient(): SupabaseClient | null {
  const service = getClinicServiceClient();
  if (service) return service;
  const url = getCleanSupabaseUrl();
  const anonKey = getCleanSupabaseAnonKey();
  if (!url || !anonKey) return null;
  return createClient(url, anonKey, clientOptions);
}

/**
 * 인증된 호출자(actorKey)가 학생 본인이면, 요청 본문의 studentId 대신 세션의 학생 ID를 사용합니다.
 * 다른 학생 ID로 오답 기록·보상 환류를 위조하는 것을 막습니다.
 * 강사(staff:) 세션은 미리보기 등을 위해 요청 본문의 studentId를 허용합니다.
 */
export function resolveTrustedStudentId(actorKey: string, requestedStudentId: unknown): string {
  if (actorKey.startsWith("student:")) {
    return actorKey.slice("student:".length).trim();
  }
  return String(requestedStudentId ?? "").trim();
}
