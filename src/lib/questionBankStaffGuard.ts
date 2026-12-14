// src/lib/questionBankStaffGuard.ts
// 문제은행 쓰기 API(원고 업로드·검수 반영·개편 문항 생성) 공통 교직원 인증
// - Supabase 로그인 토큰(Authorization: Bearer 또는 sb-access-token 쿠키)을 검증하고
// - instructor 원장에서 재직 여부·권한을 확인합니다.
// - 쓰기는 반드시 서버의 service_role 클라이언트로만 수행합니다. (키가 없으면 500)

import type { NextRequest } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getClinicServiceClient } from "@/lib/clinicServerClients";
import { PRIMARY_HQ_TENANT_ID } from "@/lib/hq/tenantScopeServer";

export interface QuestionBankStaff {
  instructorId: string;
  name: string;
  roleUpper: string;
  tenantId: string | null;
  isSuperOrHq: boolean;
  db: SupabaseClient; // service_role
}

export type GuardResult =
  | { ok: true; staff: QuestionBankStaff }
  | { ok: false; status: number; error: string };

function extractAccessToken(req: NextRequest): string | null {
  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const tok = authHeader.slice(7).trim();
    if (tok) return tok;
  }
  const cookieTok = req.cookies.get("sb-access-token")?.value;
  if (cookieTok && cookieTok.trim()) return cookieTok.trim();
  return null;
}

/**
 * @param allowedMenus 이 중 하나라도 tenant_role_permissions.allowed_menus 에 있으면 허용
 *                     (SUPER_ADMIN/HQ 는 항상 허용)
 */
export async function verifyQuestionBankStaff(
  req: NextRequest,
  allowedMenus: string[]
): Promise<GuardResult> {
  const token = extractAccessToken(req);
  if (!token) return { ok: false, status: 401, error: "교직원 로그인이 필요합니다." };

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  const db = getClinicServiceClient();
  if (!url || !anonKey || !db) {
    return { ok: false, status: 500, error: "서버 DB 설정(SUPABASE_SERVICE_ROLE_KEY)이 누락되었습니다." };
  }

  const userScoped = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });
  const { data: userData, error: userErr } = await userScoped.auth.getUser(token);
  const userId = userData?.user?.id;
  if (userErr || !userId) {
    return { ok: false, status: 401, error: "만료되었거나 유효하지 않은 로그인 세션입니다." };
  }

  const { data: inst, error: instErr } = await db
    .from("instructor")
    .select("*")
    .eq("instructor_id", userId)
    .maybeSingle();
  if (instErr || !inst) return { ok: false, status: 403, error: "교직원 계정만 이용할 수 있습니다." };

  const st = String(inst.status || "재직").trim();
  if ((inst as any).deleted_at || ["퇴직", "퇴사", "가입대기", "정지"].includes(st)) {
    return { ok: false, status: 403, error: "비활성 교직원 계정입니다." };
  }

  const roleUpper = String(inst.role || "").toUpperCase();
  const pos = String(inst.position || "");
  const tenantIdStr = inst.tenant_id ? String(inst.tenant_id).trim() : "";
  const isPrimaryHqMember =
    Boolean(tenantIdStr) &&
    tenantIdStr.toLowerCase() === PRIMARY_HQ_TENANT_ID.toLowerCase();
  const isSuperOrHq =
    roleUpper === "SUPER_ADMIN" ||
    roleUpper === "HQ" ||
    isPrimaryHqMember ||
    pos.includes("최고관리자") ||
    pos.includes("대장");

  let allowed = isSuperOrHq;
  if (!allowed && inst.tenant_id && roleUpper) {
    const { data: permRow } = await db
      .from("tenant_role_permissions")
      .select("allowed_menus")
      .eq("tenant_id", inst.tenant_id)
      .eq("role_name", roleUpper)
      .maybeSingle();
    const menus: string[] = Array.isArray(permRow?.allowed_menus) ? permRow!.allowed_menus : [];
    allowed = allowedMenus.some((m) => menus.includes(m));
  }
  if (!allowed) return { ok: false, status: 403, error: "문제은행 편집 권한이 없습니다." };

  return {
    ok: true,
    staff: {
      instructorId: String(inst.instructor_id),
      name: String(inst.name || "교직원"),
      roleUpper,
      tenantId: inst.tenant_id ? String(inst.tenant_id) : null,
      isSuperOrHq,
      db,
    },
  };
}

/** 업로드 원고 저장소 (비공개) */
export const MANUSCRIPT_BUCKET = "manuscripts-raw";
/** 문항 이미지 저장소 (기존 공개 버킷) */
export const QUESTION_IMAGE_BUCKET = "question_images";
