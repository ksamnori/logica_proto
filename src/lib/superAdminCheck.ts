import { supabase } from "@/lib/supabase";
import { isSuperAdminInstructor } from "@/lib/examOwnership";

/** 로그인한 계정이 최고관리자인지 DB의 instructor 정보로 확인 (브라우저 저장값은 믿지 않음) */
export async function checkIsSuperAdmin(): Promise<boolean> {
  const { data } = await supabase.auth.getSession();
  const uid = data.session?.user?.id;
  if (!uid) return false;
  const { data: me } = await supabase
    .from("instructor")
    .select("role, position")
    .eq("instructor_id", uid)
    .maybeSingle();
  return isSuperAdminInstructor(me);
}
