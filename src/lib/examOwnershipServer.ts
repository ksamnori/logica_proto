import type { SupabaseClient } from "@supabase/supabase-js";
import { resolveVerifiedStaffCaller } from "@/lib/serverTenant";
import { isPersonalPrintExam, isSuperAdminInstructor } from "@/lib/examOwnership";

/** 로그인한 직원이 최고관리자인지 서버에서 DB로 확인 */
export async function isCallerSuperAdmin(admin: SupabaseClient): Promise<boolean> {
  const caller = await resolveVerifiedStaffCaller();
  if (!caller?.userId) return false;
  return isSuperAdminId(admin, caller.userId);
}

export async function isSuperAdminId(
  admin: SupabaseClient,
  instructorId?: string | null
): Promise<boolean> {
  if (!instructorId) return false;
  const { data } = await admin
    .from("instructor")
    .select("role, position")
    .eq("instructor_id", instructorId)
    .maybeSingle();
  return isSuperAdminInstructor(data);
}

/** 최고관리자가 만든 문제지를 최고관리자가 아닌 사람이 다루는 경우 true (확인에 실패하면 예외) */
export async function isExamReadOnlyForCaller(
  admin: SupabaseClient,
  examId: string
): Promise<boolean> {
  const { data: exam, error } = await admin
    .from("exam_master")
    .select("exam_id, exam_type, title, instructor(role, position)")
    .eq("exam_id", examId)
    .maybeSingle();
  if (error) throw new Error(`문제지 권한을 확인하지 못했습니다: ${error.message}`);
  if (!exam) return false;
  const owner = Array.isArray(exam.instructor) ? exam.instructor[0] : exam.instructor;
  if (!isSuperAdminInstructor(owner) || isPersonalPrintExam(exam)) return false;
  return !(await isCallerSuperAdmin(admin));
}
