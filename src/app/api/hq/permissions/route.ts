// src/app/api/hq/permissions/route.ts
// 본부(HQ) 포털 "통합 직급 · 관리자 · 연구DB 권한 관리" 전용 API (최고관리자 전용)
import { NextRequest, NextResponse } from "next/server";
import { appendHqAuditLog } from "@/lib/hq/auditLogServer";
import {
  FALLBACK_HQ_TENANT_ID,
  FALLBACK_TENANT_NAMES,
  getRankMeta,
  HQ_RANKS,
  inferRankFromPosition,
} from "@/lib/hq/constants";
import { isHqTenantName } from "@/lib/hq/messengerOrgFilter";
import { resolveMemberDisplayPosition } from "@/lib/hq/orgTreeHelper";
import {
  apiFail,
  getSupabaseAdmin,
  invalidateHqCallerCache,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import type { HqRankCode } from "@/lib/hq/types";

export const runtime = "nodejs";

const TOGGLE_PERMISSIONS = ["admission_analytics"] as const;
type TogglePermission = (typeof TOGGLE_PERMISSIONS)[number];

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (!caller.isDevSuperAdmin) {
      return apiFail(
        "개발자 수퍼어드민(Lv.6) 구성원만 포털 권한 관리에 접근할 수 있습니다.",
        403
      );
    }

    const supabaseAdmin = getSupabaseAdmin();
    const [staffRes, accessRes, tenantRes, permRes, profileRes] =
      await Promise.all([
        supabaseAdmin
          .from("instructor")
          .select(
            "instructor_id, name, position, chat_position, department, tenant_id, role, status"
          )
          .neq("status", "퇴사")
          .neq("status", "퇴직")
          .order("name"),
        supabaseAdmin
          .from("contest_db_access")
          .select("instructor_id, access_level, granted_at, granted_by"),
        supabaseAdmin
          .from("academy_tenant")
          .select("tenant_id, name, tenant_type"),
        supabaseAdmin
          .from("hq_permissions")
          .select("instructor_id, permission"),
        supabaseAdmin.from("hq_member_profile").select("*"),
      ]);

    if (staffRes.error) return apiFail(staffRes.error.message, 500);
    if (accessRes.error) return apiFail(accessRes.error.message, 500);
    if (permRes.error) return apiFail(permRes.error.message, 500);

    const permsById: Record<string, string[]> = {};
    (permRes.data || []).forEach((p: any) => {
      (permsById[p.instructor_id] ||= []).push(p.permission);
    });

    const profById = new Map<string, any>();
    (profileRes.data || []).forEach((p: any) => {
      profById.set(String(p.instructor_id), p);
    });

    const tenantNames: Record<string, string> = { ...FALLBACK_TENANT_NAMES };
    const hqTenantIds = new Set<string>([FALLBACK_HQ_TENANT_ID]);
    (tenantRes.data || []).forEach((t: any) => {
      tenantNames[String(t.tenant_id)] = t.name;
      if (
        String(t.tenant_type || "").toUpperCase() === "HQ" ||
        isHqTenantName(t.name)
      ) {
        hqTenantIds.add(String(t.tenant_id));
      }
    });

    const access: Record<
      string,
      { level: string; granted_at: string; granted_by: string | null }
    > = {};
    (accessRes.data || []).forEach((a: any) => {
      access[a.instructor_id] = {
        level: a.access_level,
        granted_at: a.granted_at,
        granted_by: a.granted_by,
      };
    });

    const staff = (staffRes.data || [])
      .filter((s: any) => {
        const tid = s.tenant_id ? String(s.tenant_id) : "";
        return tid ? caller.groupTenantIds.has(tid) : false;
      })
      .map((s: any) => {
        const id = String(s.instructor_id);
        const prof = profById.get(id);
        const inferred = inferRankFromPosition(s.chat_position, s.position);
        const rankCode: HqRankCode =
          (prof?.rank_code as HqRankCode) || inferred.rankCode;
        const dept = (prof?.department || s.department || "부서 미지정").trim();

        const isNativeHq = caller.hqTenantIds.has(String(s.tenant_id));
        const hasHqAccess =
          isNativeHq ||
          Boolean(prof) ||
          (!caller.isExternalHq &&
            String(s.role || "").toUpperCase() === "SUPER_ADMIN");
      const rawExtra =
        prof?.profile_extra && typeof prof.profile_extra === "object"
          ? prof.profile_extra
          : {};
      const isGhost =
        typeof rawExtra.is_ghost === "boolean"
          ? rawExtra.is_ghost
          : !isNativeHq;

      return {
        instructor_id: id,
        name: s.name,
        position: prof?.job_title || s.chat_position || s.position || "",
        department: dept,
        tenant_name: tenantNames[String(s.tenant_id)] || "소속 미지정",
        is_hq: hasHqAccess,
        is_native_hq: isNativeHq,
        is_ghost: isGhost,
        rank_code: rankCode,
        is_dept_head: Boolean(prof?.is_dept_head ?? inferred.isDeptHead),
        is_hr_admin: Boolean(prof?.is_hr_admin),
        contest_access: access[id]?.level || null,
        granted_at: access[id]?.granted_at || null,
        permissions: permsById[id] || [],
      };
    });

    return NextResponse.json({
      success: true,
      data: { me: caller.userId, staff },
    });
  } catch (e: any) {
    console.error("HQ permissions GET error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (!caller.isDevSuperAdmin) {
      return apiFail(
        "개발자 수퍼어드민(Lv.6) 구성원만 권한 및 직급을 변경할 수 있습니다.",
        403
      );
    }

    const supabaseAdmin = getSupabaseAdmin();
    const body = await req.json();
    const instructorId = String(body?.instructor_id || "");
    if (!instructorId) return apiFail("직원 id가 없습니다.");

    const { data: target } = await supabaseAdmin
      .from("instructor")
      .select("instructor_id, name, department, chat_position, position")
      .eq("instructor_id", instructorId)
      .maybeSingle();
    if (!target) return apiFail("직원을 찾을 수 없습니다.", 404);

    const grantedBy = caller.name || caller.userId;
    const nowIso = new Date().toISOString();

    // 1) 본부 직급(Lv.1~Lv.6) · 부서장 · 인사관리자 위임 · 유령 구성원(is_ghost) 배정
    if (
      body?.rank_code !== undefined ||
      body?.is_dept_head !== undefined ||
      body?.is_hr_admin !== undefined ||
      body?.is_ghost !== undefined
    ) {
      const { data: existingProf } = await supabaseAdmin
        .from("hq_member_profile")
        .select("*")
        .eq("instructor_id", instructorId)
        .maybeSingle();

      const inferred = inferRankFromPosition(
        target.chat_position,
        target.position
      );
      const nextRank: HqRankCode =
        body?.rank_code && body.rank_code in HQ_RANKS
          ? (body.rank_code as HqRankCode)
          : (existingProf?.rank_code as HqRankCode) || inferred.rankCode;

      // 오직 현재 Lv.6 구성원만 Lv.6(SUPER_ADMIN)을 추가로 지정하거나 변경 가능
      if (
        (existingProf?.rank_code === "SUPER_ADMIN" || nextRank === "SUPER_ADMIN") &&
        !caller.isDevSuperAdmin
      ) {
        return apiFail(
          "레벨 6(SUPER_ADMIN) 권한은 현재 레벨 6인 구성원만 지정·변경할 수 있습니다.",
          403
        );
      }

      const prevExtraObj =
        existingProf?.profile_extra &&
        typeof existingProf.profile_extra === "object" &&
        !Array.isArray(existingProf.profile_extra)
          ? existingProf.profile_extra
          : {};
      const nextTitle =
        nextRank === "SUPER_ADMIN"
          ? resolveMemberDisplayPosition({
              department:
                existingProf?.department || target.department || "미지정",
              rank_code: nextRank,
              job_title: existingProf?.job_title || inferred.jobTitle,
              is_dept_head: Boolean(
                body?.is_dept_head ??
                  existingProf?.is_dept_head ??
                  inferred.isDeptHead
              ),
              profile_extra: prevExtraObj,
            })
          : body?.rank_code &&
              (!existingProf?.job_title ||
                existingProf.job_title === "수퍼어드민" ||
                (existingProf.rank_code &&
                  existingProf.rank_code in HQ_RANKS &&
                  existingProf.job_title ===
                    getRankMeta(existingProf.rank_code).defaultTitle))
            ? getRankMeta(nextRank).defaultTitle
            : existingProf?.job_title || inferred.jobTitle;

      const nextDeptHead =
        body?.is_dept_head !== undefined
          ? Boolean(body.is_dept_head)
          : Boolean(existingProf?.is_dept_head ?? inferred.isDeptHead);

      const upsertPayload: Record<string, any> = {
        instructor_id: instructorId,
        department: existingProf?.department || target.department || "미지정",
        rank_code: nextRank,
        job_title: nextTitle,
        is_dept_head: nextDeptHead,
        updated_at: nowIso,
      };

      if (body?.is_hr_admin !== undefined) {
        upsertPayload.is_hr_admin = Boolean(body.is_hr_admin);
      }

      if (body?.is_ghost !== undefined) {
        const prevExtra =
          existingProf?.profile_extra &&
          typeof existingProf.profile_extra === "object" &&
          !Array.isArray(existingProf.profile_extra)
            ? existingProf.profile_extra
            : {};
        upsertPayload.profile_extra = {
          ...prevExtra,
          is_ghost: Boolean(body.is_ghost),
        };
      }

      const { error: profErr } = await supabaseAdmin
        .from("hq_member_profile")
        .upsert(upsertPayload, { onConflict: "instructor_id" });

      if (profErr) {
        if (/is_hr_admin/i.test(profErr.message)) {
          return apiFail(
            "상단 노란 배너(또는 supabase/hq_schema.sql)의 최신 SQL을 먼저 1회 실행해 주세요.",
            400
          );
        }
        if (/rank_code/i.test(profErr.message) && /check/i.test(profErr.message)) {
          return apiFail(
            "DB rank_code 제약조건 업데이트가 필요합니다. 전달해 드린 hq_lv6_super_admin.sql을 Supabase SQL Editor에서 먼저 1회 실행해 주세요.",
            400
          );
        }
        return apiFail(`직급·권한 저장 실패: ${profErr.message}`, 500);
      }

      // instructor 테이블의 role도 대표·임원 배정 시 SUPER_ADMIN으로 동기화
      await supabaseAdmin
        .from("instructor")
        .update({
          chat_position: nextTitle,
          role:
            nextRank === "SUPER_ADMIN" ||
            nextRank === "CEO" ||
            nextRank === "DIRECTOR"
              ? "SUPER_ADMIN"
              : "ADMIN",
        })
        .eq("instructor_id", instructorId);

      appendHqAuditLog(supabaseAdmin, req, {
        activity_type: "권한 변경",
        user_id: caller.userId,
        user_name: caller.name,
        user_email: caller.email,
        department: caller.department,
        event_type: "수정",
        info_type: "인사정보",
        description: `${target.name} 구성원 직급(${nextRank}) · 관리자 권한 변경`,
        delegated: caller.isDelegatedHrAdmin,
      }).catch(() => {});

      // 유령 구성원 활성화 시 기존에 자동 생성된 본부 출퇴근 기록을 즉시 정리
      if (body?.is_ghost === true) {
        await supabaseAdmin
          .from("hq_attendance")
          .delete()
          .eq("instructor_id", instructorId);
      }

      invalidateHqCallerCache(instructorId);

      return NextResponse.json({
        success: true,
        data: {
          instructor_id: instructorId,
          rank_code: nextRank,
          is_dept_head: nextDeptHead,
          is_hr_admin:
            body?.is_hr_admin !== undefined
              ? Boolean(body.is_hr_admin)
              : Boolean(existingProf?.is_hr_admin),
          is_ghost:
            body?.is_ghost !== undefined
              ? Boolean(body.is_ghost)
              : Boolean(existingProf?.profile_extra?.is_ghost),
        },
      });
    }

    // 2) 진단평가 분석 메뉴 권한 토글
    if (body?.permission !== undefined) {
      const permission = String(body.permission) as TogglePermission;
      if (!TOGGLE_PERMISSIONS.includes(permission)) {
        return apiFail("알 수 없는 권한입니다.");
      }
      if (body.enabled) {
        const { error } = await supabaseAdmin.from("hq_permissions").upsert(
          {
            instructor_id: instructorId,
            permission,
            granted_by: grantedBy,
            granted_at: nowIso,
          },
          { onConflict: "instructor_id,permission" }
        );
        if (error) return apiFail(error.message, 500);
      } else {
        const { error } = await supabaseAdmin
          .from("hq_permissions")
          .delete()
          .eq("instructor_id", instructorId)
          .eq("permission", permission);
        if (error) return apiFail(error.message, 500);
      }
      return NextResponse.json({
        success: true,
        data: {
          instructor_id: instructorId,
          permission,
          enabled: Boolean(body.enabled),
        },
      });
    }

    // 3) 사고력·문장제 문제 DB 열람 등급 변경
    const level = body?.contest_access ?? null;
    if (level !== null && level !== "word" && level !== "all") {
      return apiFail("잘못된 권한 값입니다.");
    }

    if (level === null) {
      const { error } = await supabaseAdmin
        .from("contest_db_access")
        .delete()
        .eq("instructor_id", instructorId);
      if (error) return apiFail(error.message, 500);
    } else {
      const { error } = await supabaseAdmin.from("contest_db_access").upsert(
        {
          instructor_id: instructorId,
          access_level: level,
          granted_at: nowIso,
          granted_by: grantedBy,
          note: "본부 포털 권한 관리에서 변경",
        },
        { onConflict: "instructor_id" }
      );
      if (error) return apiFail(error.message, 500);
    }

    return NextResponse.json({
      success: true,
      data: { instructor_id: instructorId, contest_access: level },
    });
  } catch (e: any) {
    console.error("HQ permissions POST error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}
