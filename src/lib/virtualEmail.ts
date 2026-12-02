// src/lib/virtualEmail.ts
// =============================================================================
// 휴대폰 번호/아이디 기반 계정의 Supabase Auth '가상 이메일' 규칙
//  - 본부(HQ) 신규 계정   : {아이디}@1000math.com
//  - 학원(Academy) 신규   : {아이디}@logicaclass.com
//  - 기존 레거시 계정     : {아이디}@logica.com (로그인 시 자동 폴백)
//
// 사용자는 어느 페이지에서든 @ 앞부분(휴대폰 번호·아이디)만 입력하면
// 해당 페이지 우선 도메인 → 타 도메인 → 레거시 순으로 자동 로그인됩니다.
// (기존 최고관리자도 본부/학원 어느 페이지에서든 그대로 접속 가능)
// =============================================================================
import type { AuthResponse, SupabaseClient } from "@supabase/supabase-js";

export const HQ_VIRTUAL_EMAIL_DOMAIN = "1000math.com";
export const ACADEMY_VIRTUAL_EMAIL_DOMAIN = "logicaclass.com";
export const LEGACY_VIRTUAL_EMAIL_DOMAIN = "logica.com";

export type VirtualEmailScope = "HQ" | "ACADEMY";

/** 본부(HQ) 신규 계정 생성용 가상 이메일 (@1000math.com) */
export function buildHqVirtualEmail(localPart: string): string {
  return `${String(localPart).trim()}@${HQ_VIRTUAL_EMAIL_DOMAIN}`;
}

/** 학원(Academy) 신규 계정 생성용 가상 이메일 (@logicaclass.com) */
export function buildAcademyVirtualEmail(localPart: string): string {
  return `${String(localPart).trim()}@${ACADEMY_VIRTUAL_EMAIL_DOMAIN}`;
}

/** 로그인·조회 시 시도할 가상 이메일 후보 (현재 영역 우선 → 타 영역 → 레거시 순) */
export function virtualEmailCandidates(
  localPart: string,
  scope: VirtualEmailScope = "ACADEMY"
): string[] {
  const id = String(localPart).trim();
  if (scope === "HQ") {
    return [
      `${id}@${HQ_VIRTUAL_EMAIL_DOMAIN}`,
      `${id}@${ACADEMY_VIRTUAL_EMAIL_DOMAIN}`,
      `${id}@${LEGACY_VIRTUAL_EMAIL_DOMAIN}`,
    ];
  }
  return [
    `${id}@${ACADEMY_VIRTUAL_EMAIL_DOMAIN}`,
    `${id}@${HQ_VIRTUAL_EMAIL_DOMAIN}`,
    `${id}@${LEGACY_VIRTUAL_EMAIL_DOMAIN}`,
  ];
}

/** 실제 메일 수신이 불가능한 가상 이메일인지 (본부·학원·레거시 모두) */
export function isVirtualEmail(email?: string | null): boolean {
  const e = String(email || "").trim().toLowerCase();
  return (
    e.endsWith(`@${HQ_VIRTUAL_EMAIL_DOMAIN}`) ||
    e.endsWith(`@${ACADEMY_VIRTUAL_EMAIL_DOMAIN}`) ||
    e.endsWith(`@${LEGACY_VIRTUAL_EMAIL_DOMAIN}`)
  );
}

/**
 * 아이디(또는 실제 이메일)로 로그인.
 * '@'가 없으면 해당 영역 가상 도메인 → 타 영역 → 레거시(@logica.com) 순으로 시도합니다.
 */
export async function signInWithVirtualId(
  client: SupabaseClient,
  idOrEmail: string,
  password: string,
  scope: VirtualEmailScope = "ACADEMY"
): Promise<AuthResponse> {
  const raw = String(idOrEmail || "").trim();
  const candidates = raw.includes("@")
    ? [raw]
    : virtualEmailCandidates(raw, scope);
  let last: AuthResponse | null = null;
  for (const email of candidates) {
    const res = await client.auth.signInWithPassword({ email, password });
    if (!res.error && res.data?.user) return res;
    last = res;
  }
  return last as AuthResponse;
}
