// src/app/api/hq/members/route.ts
import { NextRequest, NextResponse } from "next/server";
import { appendHqAuditLog } from "@/lib/hq/auditLogServer";
import {
  FALLBACK_HQ_TENANT_ID,
  getRankLevel,
  getRankMeta,
  HQ_RANKS,
  inferRankFromPosition,
} from "@/lib/hq/constants";
import {
  apiFail,
  getSupabaseAdmin,
  invalidateHqCallerCache,
  isMissingHqColumnError,
  isMissingHqTableError,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import {
  generateEmployeeNoByPolicy,
  readCompanySettingsServer,
} from "@/lib/hq/companySettingsServer";
import { DEFAULT_ANNUAL_LEAVE_POLICY } from "@/lib/hq/defaultLeaveSettings";
import {
  computeMemberAnnualLeaveLedgerForYear,
  resolveAnnualLeaveConfirmedState,
  roundLeave4,
  type LeaveLedgerDocLite,
} from "@/lib/hq/leaveBalanceEngine";
import { readLeavesLedgerServer } from "@/lib/hq/leavesLedgerServer";
import {
  isEmailAlreadyRegistered,
  isPhoneAlreadyRegistered,
  isValidRealEmailFormat,
  normalizeRealEmail,
} from "@/lib/hq/hqSignupVerification";
import { buildHqVirtualEmail, isVirtualEmail } from "@/lib/virtualEmail";
import { resolveMemberDisplayPosition } from "@/lib/hq/orgTreeHelper";
import type {
  HqMember,
  HqProfileExtra,
  HqRankCode,
  HqWorkStatus,
} from "@/lib/hq/types";

export const runtime = "nodejs";

function inferGenderFromRrnDigit(digit?: unknown): "" | "남" | "여" {
  const d = String(digit || "").trim();
  if (["1", "3", "5", "7"].includes(d)) return "남";
  if (["2", "4", "6", "8"].includes(d)) return "여";
  return "";
}

function sanitizeExtraForViewer(
  raw: any,
  canSeePrivate: boolean,
  isHrManager = false
): HqProfileExtra {
  const src: HqProfileExtra =
    raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};

  const stripHrMemo = <T extends { memo?: string }>(obj?: T): T | undefined => {
    if (!obj || typeof obj !== "object") return obj;
    if (isHrManager) return obj;
    const copy = { ...obj };
    delete copy.memo;
    return copy;
  };

  // 성별은 오직 주민등록번호 뒷 첫자리(1~8)로만 자동 판별
  const inferredGender = inferGenderFromRrnDigit(src.rrn_gender_digit);

  if (!canSeePrivate) {
    return {
      is_ghost: src.is_ghost,
      nickname: src.nickname || "",
      bio: src.bio || "",
      gender: inferredGender,
      hr_effective_date: src.hr_effective_date || "",
      hr_jobs_selected: Array.isArray(src.hr_jobs_selected)
        ? src.hr_jobs_selected
        : [],
      hr_job_group: src.hr_job_group || "",
      hr_position: src.hr_position || "",
      hr_grade: src.hr_grade || "",
      org_assignments: Array.isArray(src.org_assignments)
        ? src.org_assignments
        : [],
      work_schedule_type: src.work_schedule_type || "기본 9시",
      work_schedule_mode: src.work_schedule_mode || "고정",
      weekly_work_hours: Number(src.weekly_work_hours ?? 40),
      annual_leave_confirmed: src.annual_leave_confirmed,
      annual_leave_confirmed_at: src.annual_leave_confirmed_at || null,
      annual_leave_confirmed_by: src.annual_leave_confirmed_by || null,
    };
  }

  return {
    is_ghost: src.is_ghost,
    nickname: src.nickname || "",
    bio: src.bio || "",
    personal_email: src.personal_email || "",
    use_group_hire_date: src.use_group_hire_date !== false,
    group_hire_date: src.group_hire_date || "",
    hire_type: src.hire_type || "",
    hr_effective_date: src.hr_effective_date || "",
    hr_appointment_label: src.hr_appointment_label || "",
    hr_appointment_memo: src.hr_appointment_memo || "",
    hr_jobs_selected: Array.isArray(src.hr_jobs_selected)
      ? src.hr_jobs_selected
      : [],
    hr_job_group: src.hr_job_group || "",
    hr_position: src.hr_position || "",
    hr_grade: src.hr_grade || "",
    org_assignments: Array.isArray(src.org_assignments)
      ? src.org_assignments
      : [],
    rrn_front: src.rrn_front
      ? String(src.rrn_front).replace(/[^0-9]/g, "").slice(0, 6)
      : "",
    rrn_gender_digit: src.rrn_gender_digit
      ? String(src.rrn_gender_digit).replace(/[^0-9]/g, "").slice(0, 1)
      : "",
    gender: inferredGender,
    birth_is_lunar: Boolean(src.birth_is_lunar),
    nationality: src.nationality || "대한민국(KOR)",
    postal_code: src.postal_code || "",
    address_base: src.address_base || "",
    address_detail: src.address_detail || "",
    military_status: src.military_status || "",
    military_branch: src.military_branch || "",
    veteran_disability_type: src.veteran_disability_type || "",
    veteran_disability_detail: src.veteran_disability_detail || "",
    work_schedule_type: src.work_schedule_type || "기본 9시",
    work_schedule_mode: src.work_schedule_mode || "고정",
    weekly_work_hours: Number(src.weekly_work_hours ?? 40),
    work_effective_date: src.work_effective_date || "",
    overtime_comp_policy_name:
      src.overtime_comp_policy_name || "기본 초과 근무 보상 정책",
    overtime_comp_cycle_label:
      src.overtime_comp_cycle_label || "매달 1일 - 매달 31일 (말일)",
    overtime_comp_effective_date: src.overtime_comp_effective_date || "",
    leave_policy_name: src.leave_policy_name || "기본 연차 정책",
    leave_policy_tags: Array.isArray(src.leave_policy_tags)
      ? src.leave_policy_tags
      : ["회계일 기준 부여", "시간 단위 사용", "연차 촉진 사용"],
    holiday_policy_name: src.holiday_policy_name || "기본 (14일)",
    holiday_summary:
      src.holiday_summary ||
      "1월 1일, 설날, 3·1절, 부처님 오신 날, 노동절, 어린이날, 현충일, 제헌절, 광복절, 추석, 개천절, 한글날, 성탄절...",
    special_notes: src.special_notes || "",
    special_notes_detail:
      src.special_notes_detail && typeof src.special_notes_detail === "object"
        ? src.special_notes_detail
        : {},
    labor_contract: stripHrMemo(src.labor_contract) || {},
    labor_contracts: Array.isArray(src.labor_contracts)
      ? src.labor_contracts.map((item) => stripHrMemo(item)!)
      : [],
    wage_contract: stripHrMemo(src.wage_contract) || {},
    wage_contracts: Array.isArray(src.wage_contracts)
      ? src.wage_contracts.map((item) => stripHrMemo(item)!)
      : [],
    pay_payment_info: stripHrMemo(src.pay_payment_info),
    pay_payment_infos: Array.isArray(src.pay_payment_infos)
      ? src.pay_payment_infos.map((item) => stripHrMemo(item)!)
      : [],
    leave_histories: Array.isArray(src.leave_histories)
      ? src.leave_histories.map((item) => stripHrMemo(item)!)
      : [],
    awards: Array.isArray(src.awards) ? src.awards : [],
    disciplines: Array.isArray(src.disciplines) ? src.disciplines : [],
    careers: Array.isArray(src.careers) ? src.careers : [],
    educations: Array.isArray(src.educations) ? src.educations : [],
    families: Array.isArray(src.families) ? src.families : [],
    growth_goals: Array.isArray(src.growth_goals) ? src.growth_goals : [],
    trainings: Array.isArray(src.trainings) ? src.trainings : [],
    change_logs: Array.isArray(src.change_logs) ? src.change_logs : [],
    signup_request: src.signup_request,
    annual_leave_confirmed: src.annual_leave_confirmed,
    annual_leave_confirmed_at: src.annual_leave_confirmed_at || null,
    annual_leave_confirmed_by: src.annual_leave_confirmed_by || null,
  };
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const supabaseAdmin = getSupabaseAdmin();
    const hqIds = Array.from(caller.hqTenantIds);

    const { data: instRows, error: instErr } = await supabaseAdmin
      .from("instructor")
      .select("*")
      .order("created_at", { ascending: true });

    if (instErr) return apiFail(instErr.message, 500);

    const hqInstructors = (instRows || []).filter((row: any) => {
      const tId = row.tenant_id ? String(row.tenant_id) : "";
      if (caller.hqTenantIds.has(tId)) return true;
      if (!caller.isWorkspaceSwitched && String(row.instructor_id) === caller.userId) {
        return true;
      }
      // Lv.6 최고관리자에게는 동일 법인 그룹 소속 유령/최고관리자 계정도 누락 없이 포함
      if (caller.isDevSuperAdmin && caller.groupTenantIds.has(tId)) {
        const roleUpper = String(row.role || "").toUpperCase();
        const posStr = String(row.position || "");
        if (
          roleUpper === "SUPER_ADMIN" ||
          posStr.includes("최고관리자") ||
          posStr.includes("대장")
        ) {
          return true;
        }
      }
      return false;
    });

    const profileMap = new Map<string, any>();
    let schemaMissing = caller.schemaMissing;

    if (!schemaMissing) {
      const { data: profRows, error: profErr } = await supabaseAdmin
        .from("hq_member_profile")
        .select("*");

      if (profErr) {
        if (isMissingHqTableError(profErr)) {
          schemaMissing = true;
        } else {
          return apiFail(profErr.message, 500);
        }
      } else {
        (profRows || []).forEach((p: any) => {
          profileMap.set(String(p.instructor_id), p);
        });

        const missingRows = hqInstructors
          .filter((inst: any) => !profileMap.has(String(inst.instructor_id)))
          .map((inst: any, idx: number) => {
            const inf = inferRankFromPosition(inst.chat_position, inst.position);
            const rawRank: HqRankCode =
              caller.isExternalHq && inf.rankCode === "SUPER_ADMIN"
                ? "CEO"
                : inf.rankCode;
            const seq = String(profileMap.size + idx + 1).padStart(3, "0");
            const year = inst.created_at
              ? new Date(inst.created_at).getFullYear()
              : new Date().getFullYear();
            const workStatus: HqWorkStatus =
              inst.status === "퇴사" || inst.status === "퇴직"
                ? "퇴직"
                : inst.status === "휴직"
                  ? "휴직"
                  : inst.status === "가입대기"
                    ? "가입대기"
                    : "재직";
            const isInstHqTenant = Boolean(
              inst.tenant_id && caller.hqTenantIds.has(String(inst.tenant_id))
            );
            const prefix = caller.isExternalHq ? "EMP" : "HQ";
            return {
              instructor_id: inst.instructor_id,
              tenant_id: caller.workspaceTenantId,
              employee_no: `${prefix}-${year}-${seq}-${String(inst.instructor_id).slice(0, 4).toUpperCase()}`,
              department: (inst.department || "미지정").trim() || "미지정",
              rank_code: rawRank,
              job_title: inf.jobTitle,
              is_dept_head: inf.isDeptHead,
              employment_type:
                rawRank === "CEO" || rawRank === "DIRECTOR"
                  ? "임원"
                  : "정규직",
              work_status: workStatus,
              hire_date: inst.created_at ? String(inst.created_at).slice(0, 10) : null,
              annual_leave_total: 15.0,
              annual_leave_used: 0.0,
              profile_extra: isInstHqTenant ? {} : { is_ghost: true },
            };
          });

        if (missingRows.length > 0) {
          let insRes = await supabaseAdmin
            .from("hq_member_profile")
            .upsert(missingRows, { onConflict: "instructor_id" })
            .select("*");
          if (insRes.error && isMissingHqColumnError(insRes.error)) {
            const stripped = missingRows.map(({ tenant_id: _t, ...rest }) => {
              void _t;
              return rest;
            });
            insRes = await supabaseAdmin
              .from("hq_member_profile")
              .upsert(stripped, { onConflict: "instructor_id" })
              .select("*");
          }
          (insRes.data || []).forEach((p: any) => {
            profileMap.set(String(p.instructor_id), p);
          });
        }
      }
    }

    // 회사 연차 정책(당해 연말 12월 31일 사용 기준 포함)에 맞춰 올해 잔여 연차를 정밀 산정
    const kstNow = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const curYear = kstNow.getUTCFullYear();
    const curMonth = kstNow.getUTCMonth() + 1;
    const hqMemberIdList = hqInstructors.map((i: any) => String(i.instructor_id));

    const [companySettings, leavesLedger, leaveDocsRes] = await Promise.all([
      readCompanySettingsServer(supabaseAdmin, {
        tenantId: caller.workspaceTenantId,
        isExternalHq: caller.isExternalHq,
      }).catch(() => null),
      readLeavesLedgerServer(supabaseAdmin),
      !schemaMissing && hqMemberIdList.length > 0
        ? supabaseAdmin
            .from("hq_approval_doc")
            .select(
              "approval_id, drafter_id, status, effective_date, end_date, leave_type, leave_days"
            )
            .in("drafter_id", hqMemberIdList)
            .eq("doc_type", "LEAVE")
            .gte("effective_date", `${curYear}-01-01`)
            .lte("effective_date", `${curYear}-12-31`)
        : Promise.resolve({ data: [] as any[] }),
    ]);

    const activeAnnualPolicy =
      companySettings?.settings?.extra_settings?.annual_leave_settings
        ?.policies?.[0] || DEFAULT_ANNUAL_LEAVE_POLICY;
    const yearLeaveDocs: LeaveLedgerDocLite[] = (
      leaveDocsRes?.data || []
    ).map((r: any) => ({
      approval_id: String(r.approval_id),
      drafter_id: String(r.drafter_id),
      status: String(r.status),
      effective_date: r.effective_date || null,
      end_date: r.end_date || null,
      leave_type: r.leave_type || null,
      leave_days: Number(r.leave_days || 0),
    }));

    const adjustedMemberIds = new Set<string>();
    (leavesLedger.adjustments || []).forEach((a) => {
      if (a?.member_id) adjustedMemberIds.add(String(a.member_id));
    });
    (leavesLedger.uploadedMonthly || []).forEach((u) => {
      if (u?.member_id) adjustedMemberIds.add(String(u.member_id));
    });

    const allMembers: HqMember[] = hqInstructors.map((inst: any, idx: number) => {
      const id = String(inst.instructor_id);
      const prof = profileMap.get(id);
      const inf = inferRankFromPosition(inst.chat_position, inst.position);
      const posCombined = String(inst.position || "");
      const isMemberSuperRole =
        !caller.isExternalHq &&
        (String(inst.role || "").toUpperCase() === "SUPER_ADMIN" ||
          posCombined.includes("최고관리자") ||
          posCombined.includes("대장") ||
          (id === caller.userId && caller.isDevSuperAdmin));
      const rankCode: HqRankCode = isMemberSuperRole
        ? "SUPER_ADMIN"
        : prof?.rank_code && prof.rank_code in HQ_RANKS
          ? (prof.rank_code as HqRankCode)
          : inf.rankCode;
      const rankMeta = getRankMeta(rankCode);
      const canSeePrivate =
        caller.isDevSuperAdmin ||
        caller.isHrManager ||
        caller.isHqAdmin ||
        id === caller.userId;

      const resolvedHireDate =
        prof?.hire_date ||
        (inst.created_at ? String(inst.created_at).slice(0, 10) : null);
      const rawProfileExtra =
        prof?.profile_extra && typeof prof.profile_extra === "object"
          ? prof.profile_extra
          : {};

      const ledgerSummary = computeMemberAnnualLeaveLedgerForYear({
        memberId: id,
        hireDate: resolvedHireDate,
        groupHireDate: rawProfileExtra.group_hire_date || null,
        useMemberGroupHireDate: rawProfileExtra.use_group_hire_date !== false,
        weeklyWorkHours: Number(rawProfileExtra.weekly_work_hours ?? 40),
        resignDate: prof?.resign_date || null,
        year: curYear,
        currentYear: curYear,
        currentMonth: curMonth,
        todayYmd: kstNow.toISOString().slice(0, 10),
        policy: activeAnnualPolicy,
        leaveDocs: yearLeaveDocs,
        adjustments: leavesLedger.adjustments,
        uploadedMonthly: leavesLedger.uploadedMonthly,
      });

      const totalLeave = roundLeave4(
        ledgerSummary.totalAutoGrantToDate + ledgerSummary.totalAdjustedYear
      );
      const usedLeave = ledgerSummary.totalUsedYear;
      const remainLeave = ledgerSummary.availableRemainDays;

      const workStatus: HqWorkStatus =
        inst.status === "가입대기"
          ? "가입대기"
          : (prof?.work_status as HqWorkStatus) ||
            (inst.status === "퇴사" || inst.status === "퇴직"
              ? "퇴직"
              : inst.status === "휴직"
                ? "휴직"
                : "재직");

      const tId = inst.tenant_id ? String(inst.tenant_id) : null;
      const isHqTenant = Boolean(tId && caller.hqTenantIds.has(tId));
      const isGhost =
        typeof rawProfileExtra.is_ghost === "boolean"
          ? rawProfileExtra.is_ghost
          : !isHqTenant;

      const isLeaveConfirmed = resolveAnnualLeaveConfirmedState({
        profileExtra: rawProfileExtra,
        rankCode,
        hasLedgerAdjustment: adjustedMemberIds.has(id),
      });

      return {
        instructor_id: id,
        name: inst.name || "이름 미등록",
        email:
          inst.email ||
          String(rawProfileExtra?.signup_request?.requested_email || ""),
        phone: inst.phone || "",
        profile_image_url: inst.profile_image_url || inst.profile_image || null,
        tenant_id: tId,
        tenant_name:
          (tId && caller.tenantNames[tId]) ||
          (hqIds.includes(tId || "") ? "본사" : "본사 겸직"),
        is_hq_tenant: isHqTenant,
        is_ghost: isGhost,
        auto_reply_active: Boolean(inst.auto_reply_active),
        chat_allow_start: inst.chat_allow_start || "09:00",
        chat_allow_end: inst.chat_allow_end || "18:00",
        auto_reply_message: inst.auto_reply_message || "",
        employee_no:
          prof?.employee_no || `HQ-TEMP-${String(idx + 1).padStart(3, "0")}`,
        department:
          (prof?.department || inst.department || "미지정").trim() || "미지정",
        rank_code: rankCode,
        rank_level: getRankLevel(rankCode),
        rank_label: rankMeta.shortLabel,
        job_title: resolveMemberDisplayPosition({
          department:
            (prof?.department || inst.department || "미지정").trim() || "미지정",
          rank_code: rankCode,
          job_title: prof?.job_title || inf.jobTitle,
          is_dept_head: Boolean(prof?.is_dept_head ?? inf.isDeptHead),
          profile_extra: rawProfileExtra,
        }),
        is_dept_head: Boolean(prof?.is_dept_head ?? inf.isDeptHead),
        employment_type: prof?.employment_type || "정규직",
        work_status: workStatus,
        hire_date: resolvedHireDate,
        resign_date: prof?.resign_date || null,
        birth_date: canSeePrivate ? prof?.birth_date || null : null,
        annual_leave_total: totalLeave,
        annual_leave_used: usedLeave,
        annual_leave_remain: remainLeave,
        annual_leave_confirmed: isLeaveConfirmed,
        annual_leave_confirmed_at:
          rawProfileExtra.annual_leave_confirmed_at || null,
        annual_leave_confirmed_by:
          rawProfileExtra.annual_leave_confirmed_by || null,
        bank_name: canSeePrivate ? prof?.bank_name || "" : "",
        bank_account: canSeePrivate ? prof?.bank_account || "" : "",
        account_holder: canSeePrivate ? prof?.account_holder || "" : "",
        extension_no: prof?.extension_no || "",
        emergency_contact: canSeePrivate ? prof?.emergency_contact || "" : "",
        address: canSeePrivate ? prof?.address || "" : "",
        job_description: prof?.job_description || "",
        hr_memo:
          caller.isDevSuperAdmin || caller.isHrManager
            ? prof?.hr_memo || ""
            : "",
        profile_extra: sanitizeExtraForViewer(
          prof?.profile_extra,
          canSeePrivate,
          caller.isDevSuperAdmin || caller.isHrManager
        ),
        can_view_private: canSeePrivate,
        has_profile_row: Boolean(prof),
        registered_at: inst.created_at ? String(inst.created_at) : null,
      };
    });

    allMembers.sort((a, b) => {
      if (a.work_status !== b.work_status) {
        if (a.work_status === "재직") return -1;
        if (b.work_status === "재직") return 1;
      }
      if (b.rank_level !== a.rank_level) return b.rank_level - a.rank_level;
      if (a.is_dept_head !== b.is_dept_head) return a.is_dept_head ? -1 : 1;
      return a.name.localeCompare(b.name, "ko");
    });

    const switchedVirtualMe: HqMember | null = caller.isWorkspaceSwitched
      ? {
          instructor_id: caller.userId,
          name: caller.name,
          email: caller.email,
          phone: "",
          profile_image_url: null,
          tenant_id: caller.workspaceTenantId,
          tenant_name: caller.workspaceTenantName,
          is_hq_tenant: true,
          is_ghost: true,
          employee_no: "SYS-SUPER",
          department: "플랫폼 기술지원",
          rank_code: "SUPER_ADMIN",
          rank_level: 6,
          rank_label: "수퍼어드민",
          job_title: "플랫폼 수퍼어드민",
          is_dept_head: false,
          employment_type: "임원",
          work_status: "재직",
          hire_date: null,
          resign_date: null,
          birth_date: null,
          annual_leave_total: 0,
          annual_leave_used: 0,
          annual_leave_remain: 0,
          annual_leave_confirmed: true,
          annual_leave_confirmed_at: null,
          annual_leave_confirmed_by: null,
          bank_name: "",
          bank_account: "",
          account_holder: "",
          extension_no: "",
          emergency_contact: "",
          address: "",
          job_description: "",
          hr_memo: "",
          profile_extra: { is_ghost: true },
          can_view_private: true,
          has_profile_row: true,
        }
      : null;

    const meProfile =
      allMembers.find((m) => m.instructor_id === caller.userId) ||
      switchedVirtualMe;
    // 셀프 가입 후 승인 전(가입대기) 계정은 모든 구성원 목록에서 제외하고,
    // 최고관리자·인사관리자에게만 '가입 대기' 목록으로 별도 전달
    const pendingMembers =
      caller.isHqAdmin || caller.isHrManager || caller.isDevSuperAdmin
        ? allMembers.filter((m) => m.work_status === "가입대기")
        : [];
    const activeAllMembers = allMembers.filter(
      (m) => m.work_status !== "가입대기"
    );
    // 유령 구성원(is_ghost)은 일반 구성원 디렉토리·조직도·대시보드·메신저 명단에서 완전 제외하되,
    // 최고관리자·인사관리자의 '구성원 관리' 탭에서는 상태 확인 및 숨김 해제가 가능하도록 별도 전달
    const visibleMembers = activeAllMembers.filter((m) => !m.is_ghost);
    const ghostMembers = caller.isDevSuperAdmin
      ? activeAllMembers.filter((m) => m.is_ghost)
      : caller.isHrManager
        ? activeAllMembers.filter((m) => m.is_ghost && m.is_hq_tenant)
        : [];

    return NextResponse.json({
      success: true,
      schemaMissing,
      extSchemaMissing: caller.extSchemaMissing,
      data: {
        meId: caller.userId,
        meProfile,
        workspaceTenantId: caller.workspaceTenantId,
        workspaceTenantName: caller.workspaceTenantName,
        isExternalHq: caller.isExternalHq,
        isWorkspaceSwitched: caller.isWorkspaceSwitched,
        companyGroupId: caller.companyGroupId,
        isDevSuperAdmin: caller.isDevSuperAdmin,
        isHrManager: caller.isHrManager,
        isHqAdmin: caller.isHqAdmin,
        members: visibleMembers,
        ghostMembers,
        pendingMembers,
        canApproveSignup: caller.isHqAdmin || caller.isDevSuperAdmin,
      },
    });
  } catch (e: any) {
    console.error("HQ members GET error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (!caller.isHrManager) {
      return apiFail(
        "인사 관리 권한(임원·경영지원·권한관리자)이 필요합니다.",
        403
      );
    }
    if (caller.schemaMissing) {
      return apiFail(
        "먼저 본부 전용 DB 테이블(hq_schema.sql)을 생성해 주세요.",
        400
      );
    }

    const body = await req.json();
    const name = String(body?.name || "").trim();
    const rawPhone = String(body?.phone || "").trim();
    const cleanPhone = rawPhone.replace(/[^0-9]/g, "");
    const password = String(body?.password || "").trim();
    const department = String(body?.department || "미지정").trim() || "미지정";
    const rankCode = (body?.rank_code as HqRankCode) || "STAFF";
    const jobTitle =
      String(body?.job_title || "").trim() || getRankMeta(rankCode).defaultTitle;

    if (!name || !cleanPhone || !password) {
      return apiFail("이름, 연락처(로그인 ID), 초기 비밀번호는 필수입니다.");
    }
    if (!/^010\d{8}$/.test(cleanPhone)) {
      return apiFail("올바른 휴대폰 번호 11자리(010-XXXX-XXXX)를 입력해주세요.");
    }
    if (password.length < 6) {
      return apiFail("초기 비밀번호는 최소 6자리 이상이어야 합니다.");
    }
    if (!(rankCode in HQ_RANKS)) {
      return apiFail("유효하지 않은 직급 코드입니다.");
    }
    if (rankCode === "SUPER_ADMIN" && !caller.isDevSuperAdmin) {
      return apiFail("개발자 수퍼어드민(Lv.6) 직급은 Lv.6 계정만 부여할 수 있습니다.", 403);
    }

    const formattedPhone = `${cleanPhone.slice(0, 3)}-${cleanPhone.slice(3, 7)}-${cleanPhone.slice(7, 11)}`;
    const requestedRealEmail = normalizeRealEmail(body?.email);
    if (
      requestedRealEmail &&
      !isVirtualEmail(requestedRealEmail) &&
      !isValidRealEmailFormat(requestedRealEmail)
    ) {
      return apiFail("올바른 이메일 주소 형식(예: name@company.com)으로 입력해주세요.");
    }

    const useRealAuthEmail =
      Boolean(requestedRealEmail) && !isVirtualEmail(requestedRealEmail);
    const authEmail = useRealAuthEmail
      ? requestedRealEmail
      : buildHqVirtualEmail(cleanPhone);
    const displayEmail = requestedRealEmail || authEmail;

    const supabaseAdmin = getSupabaseAdmin();
    const hqTenantId = caller.workspaceTenantId || FALLBACK_HQ_TENANT_ID;

    // 기존 @logica.com 계정과 신규 계정이 같은 번호·이메일로 중복 생성되지 않도록 사전 확인
    if (await isPhoneAlreadyRegistered(supabaseAdmin, cleanPhone)) {
      return apiFail("이미 등록된 연락처(계정)입니다.");
    }
    if (
      useRealAuthEmail &&
      (await isEmailAlreadyRegistered(supabaseAdmin, requestedRealEmail))
    ) {
      return apiFail("이미 다른 계정에서 사용 중인 이메일 주소입니다.");
    }

    const { data: createdAuth, error: authErr } =
      await supabaseAdmin.auth.admin.createUser({
        email: authEmail,
        password,
        email_confirm: true,
      });

    if (authErr || !createdAuth?.user?.id) {
      const msg = authErr?.message || "";
      if (/already|registered|exists/i.test(msg)) {
        return apiFail(
          useRealAuthEmail
            ? "이미 등록된 이메일 주소입니다. 다른 이메일을 입력해주세요."
            : "이미 등록된 연락처(계정)입니다."
        );
      }
      return apiFail(`계정 생성 실패: ${msg}`, 400);
    }

    const newUid = createdAuth.user.id;
    const hireDate = body?.hire_date || new Date().toISOString().slice(0, 10);
    const employmentType = String(body?.employment_type || "정규직");
    const { settings: companySettings } =
      await readCompanySettingsServer(supabaseAdmin, {
        tenantId: hqTenantId,
        isExternalHq: caller.isExternalHq,
      });
    const empNo =
      String(body?.employee_no || "").trim() ||
      (await generateEmployeeNoByPolicy(
        supabaseAdmin,
        companySettings,
        employmentType,
        hireDate,
        newUid,
        hqTenantId
      ));

    const { error: instErr } = await supabaseAdmin.from("instructor").insert({
      instructor_id: newUid,
      login_id: cleanPhone,
      name,
      email: displayEmail,
      phone: formattedPhone,
      position: "본사 임직원",
      chat_position: jobTitle,
      role:
        !caller.isExternalHq &&
        (rankCode === "CEO" || rankCode === "DIRECTOR")
          ? "SUPER_ADMIN"
          : "ADMIN",
      tenant_id: hqTenantId,
      department,
      status: "재직",
    });

    if (instErr) {
      await supabaseAdmin.auth.admin.deleteUser(newUid).catch(() => {});
      return apiFail(`구성원 기본 등록 실패: ${instErr.message}`, 500);
    }

    const nowIso = new Date().toISOString();
    const initialLeaveConfirmed =
      body?.annual_leave_confirmed === true ||
      rankCode === "CEO" ||
      rankCode === "SUPER_ADMIN";
    const newProfPayload: Record<string, any> = {
      instructor_id: newUid,
      tenant_id: hqTenantId,
      employee_no: empNo,
      department,
      rank_code: rankCode,
      job_title: jobTitle,
      is_dept_head: Boolean(body?.is_dept_head),
      employment_type: String(body?.employment_type || "정규직"),
      work_status: "재직",
      hire_date: hireDate,
      annual_leave_total: Number(body?.annual_leave_total ?? 15),
      annual_leave_used: 0,
      bank_name: body?.bank_name || null,
      bank_account: body?.bank_account || null,
      account_holder: body?.account_holder || name,
      extension_no: body?.extension_no || null,
      emergency_contact: body?.emergency_contact || null,
      address: body?.address || null,
      job_description: body?.job_description || null,
      hr_memo: body?.hr_memo || null,
      profile_extra: {
        annual_leave_confirmed: initialLeaveConfirmed,
        annual_leave_confirmed_at: initialLeaveConfirmed ? nowIso : null,
        annual_leave_confirmed_by: initialLeaveConfirmed ? caller.name : null,
        change_logs: [
          {
            at: nowIso,
            actor_id: caller.userId,
            actor_name: `${caller.name} (${caller.jobTitle})`,
            summary: `${department} · ${jobTitle} 입사 정보 생성`,
            kind: "CREATE",
            effective_date: hireDate,
            appointment_label: "신규 입사",
          },
        ],
      },
      updated_at: nowIso,
    };

    let { error: profErr } = await supabaseAdmin
      .from("hq_member_profile")
      .upsert(newProfPayload, { onConflict: "instructor_id" });

    if (profErr && isMissingHqColumnError(profErr)) {
      const { tenant_id: _omit, ...legacyProf } = newProfPayload;
      void _omit;
      const retry = await supabaseAdmin
        .from("hq_member_profile")
        .upsert(legacyProf, { onConflict: "instructor_id" });
      profErr = retry.error;
    }

    if (profErr) {
      return apiFail(`인사 프로필 저장 실패: ${profErr.message}`, 500);
    }

    return NextResponse.json({
      success: true,
      data: { instructor_id: newUid, name },
    });
  } catch (e: any) {
    console.error("HQ members POST error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const body = await req.json();
    const targetId = String(body?.instructor_id || "").trim();
    if (!targetId) return apiFail("대상 구성원 ID가 없습니다.");

    const isSelf = targetId === caller.userId;
    if (!caller.isHrManager && !isSelf) {
      return apiFail("본인 정보 또는 인사관리자만 수정할 수 있습니다.", 403);
    }

    const supabaseAdmin = getSupabaseAdmin();

    // 타 워크스페이스 소속 구성원 수정 차단 & 가입대기 구성원 보호
    {
      const { data: pendingCheck } = await supabaseAdmin
        .from("instructor")
        .select("tenant_id, status")
        .eq("instructor_id", targetId)
        .maybeSingle();
      if (!pendingCheck) {
        return apiFail("대상 구성원을 찾을 수 없습니다.", 404);
      }
      const targetTid = pendingCheck.tenant_id
        ? String(pendingCheck.tenant_id)
        : "";
      if (!isSelf && !caller.hqTenantIds.has(targetTid)) {
        return apiFail(
          "타 워크스페이스 소속 구성원의 정보는 수정할 수 없습니다.",
          403
        );
      }
      if (pendingCheck.status === "가입대기") {
        return apiFail(
          "가입 대기 중인 구성원입니다. 구성원 관리 > 가입 대기 탭에서 가입 승인 또는 반려해 주세요.",
          400
        );
      }
    }
    const nowIso = new Date().toISOString();

    const instPatch: Record<string, any> = {};
    const changedLabels: string[] = [];

    if (body.phone !== undefined) {
      instPatch.phone = body.phone || null;
      changedLabels.push("휴대전화");
    }
    if (body.email !== undefined) {
      const cleanNextEmail = normalizeRealEmail(body.email);
      if (
        cleanNextEmail &&
        !isVirtualEmail(cleanNextEmail) &&
        !isValidRealEmailFormat(cleanNextEmail)
      ) {
        return apiFail("올바른 이메일 주소 형식으로 입력해주세요.");
      }
      if (
        cleanNextEmail &&
        !isVirtualEmail(cleanNextEmail) &&
        (await isEmailAlreadyRegistered(supabaseAdmin, cleanNextEmail, targetId))
      ) {
        return apiFail("이미 다른 구성원 계정에서 사용 중인 이메일 주소입니다.");
      }
      instPatch.email = cleanNextEmail || null;
      changedLabels.push("이메일");

      // 실제 이메일로 변경된 경우 Supabase Auth 이메일도 함께 동기화 (전화번호 로그인은 그대로 유지)
      if (cleanNextEmail && !isVirtualEmail(cleanNextEmail)) {
        await supabaseAdmin.auth.admin
          .updateUserById(targetId, {
            email: cleanNextEmail,
            email_confirm: true,
          })
          .catch(() => {});
      }
    }
    if (body.profile_image_url !== undefined) {
      instPatch.profile_image_url = body.profile_image_url || null;
      changedLabels.push("프로필 사진");
    }
    if (body.auto_reply_active !== undefined) {
      instPatch.auto_reply_active = Boolean(body.auto_reply_active);
      changedLabels.push("부재중 자동응답");
    }
    if (body.chat_allow_start !== undefined) {
      instPatch.chat_allow_start = body.chat_allow_start || null;
    }
    if (body.chat_allow_end !== undefined) {
      instPatch.chat_allow_end = body.chat_allow_end || null;
    }
    if (body.auto_reply_message !== undefined) {
      instPatch.auto_reply_message = body.auto_reply_message || null;
    }

    if (caller.isHrManager) {
      if (body.name !== undefined && String(body.name).trim()) {
        instPatch.name = String(body.name).trim();
        changedLabels.push("이름");
      }
      if (body.department !== undefined) {
        instPatch.department = String(body.department).trim() || "미지정";
      }
      if (body.job_title !== undefined) {
        instPatch.chat_position = String(body.job_title).trim() || "사원";
      }
      if (body.work_status !== undefined) {
        const ws = String(body.work_status) as HqWorkStatus;
        instPatch.status = ws === "퇴직" ? "퇴사" : "재직";
      }
    }

    if (Object.keys(instPatch).length > 0) {
      const { error: instErr } = await supabaseAdmin
        .from("instructor")
        .update(instPatch)
        .eq("instructor_id", targetId);
      if (instErr) return apiFail(`기본 정보 수정 실패: ${instErr.message}`, 500);
    }

    if (caller.schemaMissing) {
      if (
        body.profile_extra === undefined &&
        body.bank_name === undefined &&
        body.address === undefined &&
        body.rank_code === undefined &&
        Object.keys(instPatch).length > 0
      ) {
        return NextResponse.json({ success: true, data: { instructor_id: targetId } });
      }
      return apiFail(
        "본부 상세 인사 프로필을 저장하려면 먼저 상단 안내 배너에서 DB 스키마(hq_schema.sql)를 실행해 주세요.",
        400
      );
    }

    const { data: existingProf } = await supabaseAdmin
      .from("hq_member_profile")
      .select("*")
      .eq("instructor_id", targetId)
      .maybeSingle();

    const profilePatch: Record<string, any> = { updated_at: nowIso };

    if (body.extension_no !== undefined) {
      profilePatch.extension_no = body.extension_no || null;
      changedLabels.push("내선번호");
    }
    if (body.emergency_contact !== undefined) {
      profilePatch.emergency_contact = body.emergency_contact || null;
      changedLabels.push("비상연락망");
    }
    if (body.address !== undefined) {
      profilePatch.address = body.address || null;
      changedLabels.push("주소");
    }
    if (body.birth_date !== undefined) {
      profilePatch.birth_date = body.birth_date || null;
      changedLabels.push("생년월일");
    }
    if (body.bank_name !== undefined) {
      profilePatch.bank_name = body.bank_name || null;
      changedLabels.push("급여계좌");
    }
    if (body.bank_account !== undefined) {
      profilePatch.bank_account = body.bank_account || null;
    }
    if (body.account_holder !== undefined) {
      profilePatch.account_holder = body.account_holder || null;
    }
    if (body.job_description !== undefined) {
      profilePatch.job_description = body.job_description || null;
      changedLabels.push("담당 직무");
    }

    if (caller.isHrManager) {
      if (body.employee_no !== undefined) {
        const nextEmpNo = String(body.employee_no).trim() || null;
        const prevEmpNo = existingProf?.employee_no
          ? String(existingProf.employee_no).trim()
          : null;
        if (prevEmpNo && nextEmpNo !== prevEmpNo) {
          const { settings: compSettings } =
            await readCompanySettingsServer(supabaseAdmin);
          if (compSettings.extra_settings?.emp_no_locked) {
            return apiFail(
              "현재 [설정 > 인사·구성원 정보 > 사번 수정 잠금]이 활성화되어 있어 생성된 사번을 변경할 수 없습니다.",
              400
            );
          }
        }
        if (nextEmpNo !== prevEmpNo) {
          profilePatch.employee_no = nextEmpNo;
          changedLabels.push("사번");
        }
      }
      if (body.department !== undefined) {
        profilePatch.department = String(body.department).trim() || "미지정";
        changedLabels.push("소속 부서");
      }
      if (body.rank_code !== undefined && body.rank_code in HQ_RANKS) {
        const isChangingSuper =
          (body.rank_code === "SUPER_ADMIN" && existingProf?.rank_code !== "SUPER_ADMIN") ||
          (existingProf?.rank_code === "SUPER_ADMIN" && body.rank_code !== "SUPER_ADMIN");
        if (isChangingSuper && !caller.isDevSuperAdmin) {
          return apiFail("레벨 6(SUPER_ADMIN) 직급의 지정·해제는 현재 레벨 6인 구성원만 수행할 수 있습니다.", 403);
        }
        profilePatch.rank_code = body.rank_code;
        changedLabels.push("직급");
      }
      if (body.job_title !== undefined) {
        profilePatch.job_title = String(body.job_title).trim() || "사원";
        changedLabels.push("직책");
      }
      if (body.is_dept_head !== undefined) {
        profilePatch.is_dept_head = Boolean(body.is_dept_head);
      }
      if (body.employment_type !== undefined) {
        profilePatch.employment_type = String(body.employment_type);
        changedLabels.push("고용형태");
      }
      if (body.work_status !== undefined) {
        profilePatch.work_status = String(body.work_status) as HqWorkStatus;
        changedLabels.push("재직상태");
      }
      if (body.hire_date !== undefined) {
        profilePatch.hire_date = body.hire_date || null;
        changedLabels.push("입사일");
      }
      if (body.resign_date !== undefined) {
        profilePatch.resign_date = body.resign_date || null;
      }
      if (body.annual_leave_total !== undefined) {
        profilePatch.annual_leave_total = Number(body.annual_leave_total);
        changedLabels.push("부여 연차");
      }
      if (body.annual_leave_used !== undefined) {
        profilePatch.annual_leave_used = Number(body.annual_leave_used);
        changedLabels.push("사용 연차");
      }
      if (body.hr_memo !== undefined) {
        profilePatch.hr_memo = body.hr_memo || null;
        changedLabels.push("인사 메모");
      }
    }

    const prevExtra: HqProfileExtra =
      existingProf?.profile_extra &&
      typeof existingProf.profile_extra === "object" &&
      !Array.isArray(existingProf.profile_extra)
        ? { ...existingProf.profile_extra }
        : {};

    // 인사 발령성 항목(조직·직위·직책·고용·재직 등) 변경 여부 판별을 위한 변경 전 스냅샷
    const HR_EXTRA_KEYS: (keyof HqProfileExtra)[] = [
      "use_group_hire_date",
      "group_hire_date",
      "hire_type",
      "hr_appointment_label",
      "hr_jobs_selected",
      "hr_job_group",
      "hr_position",
      "hr_grade",
      "org_assignments",
    ];
    const normVal = (v: unknown) => JSON.stringify(v ?? null);
    const hrExtraBefore = new Map(
      HR_EXTRA_KEYS.map((k) => [k, normVal(prevExtra[k])] as const)
    );

    const incomingExtra =
      body.profile_extra &&
      typeof body.profile_extra === "object" &&
      !Array.isArray(body.profile_extra)
        ? (body.profile_extra as Partial<HqProfileExtra>)
        : null;

    const shouldTouchExtra = incomingExtra !== null || existingProf?.profile_extra !== undefined;

    if (incomingExtra) {
      const selfEditableKeys: (keyof HqProfileExtra)[] = [
        "nickname",
        "bio",
        "away_active",
        "away_reason",
        "away_until",
        "personal_email",
        "rrn_front",
        "rrn_gender_digit",
        "gender",
        "birth_is_lunar",
        "nationality",
        "postal_code",
        "address_base",
        "address_detail",
        "military_status",
        "military_branch",
        "veteran_disability_type",
        "veteran_disability_detail",
        "special_notes",
        "special_notes_detail",
        "careers",
        "educations",
        "families",
        "awards",
        "growth_goals",
        "trainings",
      ];

      for (const key of selfEditableKeys) {
        if (incomingExtra[key] !== undefined) {
          if (key === "rrn_front") {
            prevExtra.rrn_front = String(incomingExtra.rrn_front || "")
              .replace(/[^0-9]/g, "")
              .slice(0, 6);
          } else if (key === "rrn_gender_digit") {
            prevExtra.rrn_gender_digit = String(
              incomingExtra.rrn_gender_digit || ""
            )
              .replace(/[^1-8]/g, "")
              .slice(0, 1);
          } else if (key === "gender") {
            // 수동 성별 입력 무시 — 아래에서 주민등록번호 뒷 첫자리 기준으로만 동기화
          } else {
            (prevExtra as any)[key] = incomingExtra[key];
          }
        }
      }
      prevExtra.gender = inferGenderFromRrnDigit(prevExtra.rrn_gender_digit);
      if (
        profilePatch.birth_date === undefined &&
        !existingProf?.birth_date &&
        prevExtra.rrn_front &&
        /^\d{6}$/.test(prevExtra.rrn_front) &&
        prevExtra.rrn_gender_digit
      ) {
        const yy = prevExtra.rrn_front.slice(0, 2);
        const mm = prevExtra.rrn_front.slice(2, 4);
        const dd = prevExtra.rrn_front.slice(4, 6);
        const century = ["1", "2", "5", "6"].includes(prevExtra.rrn_gender_digit)
          ? "19"
          : "20";
        profilePatch.birth_date = `${century}${yy}-${mm}-${dd}`;
      }

      if (caller.isHrManager) {
        const hrOnlyKeys: (keyof HqProfileExtra)[] = [
          "use_group_hire_date",
          "group_hire_date",
          "hire_type",
          "hr_effective_date",
          "hr_appointment_label",
          "hr_appointment_memo",
          "hr_jobs_selected",
          "hr_job_group",
          "hr_position",
          "hr_grade",
          "org_assignments",
          "work_schedule_type",
          "work_schedule_mode",
          "weekly_work_hours",
          "work_effective_date",
          "overtime_comp_policy_name",
          "overtime_comp_cycle_label",
          "overtime_comp_effective_date",
          "leave_policy_name",
          "leave_policy_tags",
          "holiday_policy_name",
          "holiday_summary",
          "labor_contract",
          "labor_contracts",
          "wage_contract",
          "wage_contracts",
          "pay_payment_info",
          "pay_payment_infos",
          "leave_histories",
          "disciplines",
          "is_ghost",
          "annual_leave_confirmed",
          "annual_leave_confirmed_at",
          "annual_leave_confirmed_by",
        ];
        for (const key of hrOnlyKeys) {
          if (incomingExtra[key] !== undefined) {
            (prevExtra as any)[key] = incomingExtra[key];
          }
        }
      }

      if (body.change_summary) {
        changedLabels.push(String(body.change_summary));
      } else {
        changedLabels.push("상세 프로필");
      }
    }

    // 입사일(또는 그룹 입사일)이 변경된 경우, 같은 요청에서 확정값을 명시하지 않았다면
    // 부풀려진 연차로 오신청하지 못하도록 연차 확정 상태를 미확정(잠금)으로 전환 (CEO·SUPER_ADMIN 제외)
    const effectiveTargetRank = String(
      profilePatch.rank_code || existingProf?.rank_code || "STAFF"
    ).toUpperCase();
    const hireDateChanged =
      profilePatch.hire_date !== undefined &&
      String(profilePatch.hire_date || "") !==
        String(existingProf?.hire_date || "");
    const groupHireDateChanged =
      incomingExtra?.group_hire_date !== undefined &&
      normVal(prevExtra.group_hire_date) !== hrExtraBefore.get("group_hire_date");
    if (
      (hireDateChanged || groupHireDateChanged) &&
      incomingExtra?.annual_leave_confirmed === undefined &&
      effectiveTargetRank !== "CEO" &&
      effectiveTargetRank !== "SUPER_ADMIN"
    ) {
      prevExtra.annual_leave_confirmed = false;
      prevExtra.annual_leave_confirmed_at = null;
      prevExtra.annual_leave_confirmed_by = null;
    }

    const shouldPersistExtra =
      shouldTouchExtra || hireDateChanged || groupHireDateChanged;

    if (shouldPersistExtra) {
      const summaryText =
        String(body.change_summary || "").trim() ||
        (changedLabels.length > 0
          ? `${Array.from(new Set(changedLabels)).join(", ")} 수정`
          : "인사 정보 업데이트");

      const prevLogs = Array.isArray(prevExtra.change_logs)
        ? prevExtra.change_logs
        : [];

      const HR_PROFILE_KEYS = [
        "employee_no",
        "department",
        "rank_code",
        "job_title",
        "is_dept_head",
        "employment_type",
        "work_status",
        "hire_date",
        "resign_date",
      ];
      const hrProfileChanged = HR_PROFILE_KEYS.some(
        (k) =>
          profilePatch[k] !== undefined &&
          normVal(profilePatch[k]) !== normVal(existingProf?.[k])
      );
      const hrExtraChanged = HR_EXTRA_KEYS.some(
        (k) => normVal(prevExtra[k]) !== hrExtraBefore.get(k)
      );
      const isAppointmentSummary = /^\s*(\[인사발령|인사 정보 변경|부서 일괄 변경)/.test(
        String(body.change_summary || "")
      );
      const isHrChange =
        hrProfileChanged || hrExtraChanged || isAppointmentSummary;

      const logEffectiveDate =
        isHrChange && incomingExtra?.hr_effective_date
          ? String(incomingExtra.hr_effective_date)
          : undefined;
      const logAppointmentLabel =
        isHrChange && incomingExtra?.hr_appointment_label
          ? String(incomingExtra.hr_appointment_label)
          : undefined;

      prevExtra.change_logs = [
        {
          at: nowIso,
          actor_id: caller.userId,
          actor_name: `${caller.name} (${caller.jobTitle})`,
          summary: summaryText,
          kind: (isHrChange ? "HR" : "PROFILE") as "HR" | "PROFILE",
          ...(logEffectiveDate ? { effective_date: logEffectiveDate } : {}),
          ...(logAppointmentLabel
            ? { appointment_label: logAppointmentLabel }
            : {}),
        },
        ...prevLogs.filter((l) => l?.kind !== "CREATE"),
      ]
        .slice(0, 50)
        // 최초 '정보 생성' 이력은 50건 제한과 무관하게 항상 보존
        .concat(prevLogs.filter((l) => l?.kind === "CREATE"));

      profilePatch.profile_extra = prevExtra;
    }

    const { error: profErr } = await supabaseAdmin
      .from("hq_member_profile")
      .upsert(
        { instructor_id: targetId, ...profilePatch },
        { onConflict: "instructor_id" }
      );

    if (profErr) {
      if (/profile_extra/i.test(profErr.message || "")) {
        return apiFail(
          "DB에 profile_extra 컬럼이 아직 없습니다. Supabase SQL Editor에서 최신 supabase/hq_schema.sql을 한 번 실행해 주세요.",
          400
        );
      }
      return apiFail(`인사 프로필 수정 실패: ${profErr.message}`, 500);
    }

    appendHqAuditLog(supabaseAdmin, req, {
      activity_type: "개인정보 접근",
      user_id: caller.userId,
      user_name: caller.name,
      user_email: caller.email,
      department: caller.department,
      event_type: "수정",
      info_type: "개인정보",
      description:
        changedLabels.length > 0
          ? `구성원 정보 수정 (${Array.from(new Set(changedLabels)).join(", ")})`
          : "구성원 인사 · 개인정보 수정",
      delegated: caller.isDelegatedHrAdmin,
    }).catch(() => {});

    invalidateHqCallerCache(targetId);

    return NextResponse.json({
      success: true,
      data: { instructor_id: targetId },
    });
  } catch (e: any) {
    console.error("HQ members PATCH error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}
