// src/app/api/hq/auth/signup/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  FALLBACK_HQ_TENANT_ID,
  getRankMeta,
  HQ_RANKS,
} from "@/lib/hq/constants";
import {
  apiFail,
  getSupabaseAdmin,
  isMissingHqTableError,
} from "@/lib/hq/serverAuth";
import {
  generateEmployeeNoByPolicy,
  readCompanySettingsServer,
  SETTINGS_STORAGE_BUCKET,
  SETTINGS_STORAGE_FALLBACK_PATH,
} from "@/lib/hq/companySettingsServer";
import { DEFAULT_ORG_CHART_NODES } from "@/lib/hq/defaultCompanySettings";
import { buildFlatOrgTreeOptions } from "@/lib/hq/orgTreeHelper";
import {
  cleanPhoneDigits,
  confirmSignupVerificationCode,
  HqSignupVerifyError,
  sendSignupVerificationCode,
  verifySignupPhoneToken,
} from "@/lib/hq/hqSignupVerification";
import type { HqRankCode, HqWorkStatus } from "@/lib/hq/types";
import { buildHqVirtualEmail } from "@/lib/virtualEmail";

export const runtime = "nodejs";

async function checkHasTopAdmin(supabaseAdmin: ReturnType<typeof getSupabaseAdmin>) {
  let hqTenantId = FALLBACK_HQ_TENANT_ID;
  const { data: tenantRow } = await supabaseAdmin
    .from("academy_tenant")
    .select("tenant_id")
    .eq("tenant_type", "HQ")
    .limit(1)
    .maybeSingle();
  if (tenantRow?.tenant_id) hqTenantId = String(tenantRow.tenant_id);

  const [execProfRes, superInstRes] = await Promise.all([
    supabaseAdmin
      .from("hq_member_profile")
      .select("instructor_id", { count: "exact", head: true })
      .in("rank_code", ["CEO", "DIRECTOR"]),
    supabaseAdmin
      .from("instructor")
      .select("instructor_id", { count: "exact", head: true })
      .eq("tenant_id", hqTenantId)
      .eq("role", "SUPER_ADMIN")
      .eq("status", "재직"),
  ]);

  const hasTopAdmin =
    (execProfRes.count ?? 0) > 0 || (superInstRes.count ?? 0) > 0;
  return { hqTenantId, hasTopAdmin };
}

export async function GET() {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const [{ hasTopAdmin }, { settings }] = await Promise.all([
      checkHasTopAdmin(supabaseAdmin),
      readCompanySettingsServer(supabaseAdmin),
    ]);

    const flatOrgs = buildFlatOrgTreeOptions(
      settings.extra_settings?.org_chart_nodes,
      [],
      { includeHiddenSystemNodes: false, excludeRetired: true }
    );

    // 최고관리자가 이미 있는 일반 임직원 가입 시에는 '대표'를 제외한 실무 하위 조직을 우선 노출
    const selectableOrgs = hasTopAdmin
      ? flatOrgs.filter((o) => o.name !== "대표")
      : flatOrgs;

    const hrPositions = settings.extra_settings?.hr_positions || [
      "대표",
      "팀장",
      "실장",
      "사원",
    ];
    const hrTitles = settings.extra_settings?.hr_titles || [
      "팀장",
      "실장",
      "총괄",
      "사원",
    ];

    return NextResponse.json({
      success: true,
      data: {
        hasTopAdmin,
        orgOptions:
          selectableOrgs.length > 0
            ? selectableOrgs.map((o) => ({
                name: o.name,
                label: o.indentedLabel,
                depth: o.depth,
              }))
            : flatOrgs.map((o) => ({
                name: o.name,
                label: o.indentedLabel,
                depth: o.depth,
              })),
        hrPositions,
        hrTitles,
      },
    });
  } catch {
    return NextResponse.json({
      success: true,
      data: {
        hasTopAdmin: true,
        orgOptions: [
          { name: "집필팀", label: "└ 집필팀", depth: 1 },
          { name: "디자인", label: "└ 디자인", depth: 1 },
          { name: "영업팀", label: "└ 영업팀", depth: 1 },
          { name: "관리팀", label: "└ 관리팀", depth: 1 },
          { name: "마케팅", label: "└ 마케팅", depth: 1 },
        ],
        hrPositions: ["대표", "팀장", "실장", "사원"],
        hrTitles: ["팀장", "실장", "총괄", "사원"],
      },
    });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const action = String(body?.action || "SIGNUP").toUpperCase();

    // 1) 휴대폰 본인인증 — SMS 인증번호 발송
    if (action === "SEND_CODE") {
      const supabaseAdmin = getSupabaseAdmin();
      const cleanPhone = cleanPhoneDigits(body?.phone);
      try {
        const r = await sendSignupVerificationCode(supabaseAdmin, cleanPhone);
        return NextResponse.json({ success: true, data: r });
      } catch (err) {
        if (err instanceof HqSignupVerifyError) return apiFail(err.message, err.status);
        throw err;
      }
    }

    // 2) 휴대폰 본인인증 — 인증번호 확인 → 인증 토큰 발급
    if (action === "VERIFY_CODE") {
      const supabaseAdmin = getSupabaseAdmin();
      const cleanPhone = cleanPhoneDigits(body?.phone);
      try {
        const r = await confirmSignupVerificationCode(
          supabaseAdmin,
          cleanPhone,
          String(body?.code || "")
        );
        return NextResponse.json({ success: true, data: r });
      } catch (err) {
        if (err instanceof HqSignupVerifyError) return apiFail(err.message, err.status);
        throw err;
      }
    }

    const name = String(body?.name || "").trim();
    const rawPhone = String(body?.phone || "").trim();
    const cleanPhone = rawPhone.replace(/[^0-9]/g, "");
    const password = String(body?.password || "").trim();
    const passwordConfirm = String(body?.password_confirm ?? "").trim();
    const department = String(body?.department || "").trim();

    if (!name || !cleanPhone || !password || !department) {
      return apiFail("이름, 연락처, 비밀번호, 소속 부서를 모두 입력해주세요.");
    }
    if (!/^010\d{8}$/.test(cleanPhone)) {
      return apiFail("올바른 휴대폰 번호 11자리(010-XXXX-XXXX)를 입력해주세요.");
    }
    if (password.length < 6) {
      return apiFail("비밀번호는 최소 6자리 이상이어야 합니다.");
    }
    if (password !== passwordConfirm) {
      return apiFail("비밀번호와 비밀번호 확인이 일치하지 않습니다.");
    }

    // 본인인증(SMS)으로 소유가 확인된 번호만 가입 허용
    let phoneVerifiedAt: string;
    try {
      phoneVerifiedAt = verifySignupPhoneToken(
        String(body?.verification_token || ""),
        cleanPhone
      );
    } catch (err) {
      if (err instanceof HqSignupVerifyError) return apiFail(err.message, err.status);
      throw err;
    }

    const supabaseAdmin = getSupabaseAdmin();
    const { hqTenantId, hasTopAdmin } = await checkHasTopAdmin(supabaseAdmin);

    // 최고 관리자가 이미 있으면 '가입대기'로 등록 → 최고 관리자 승인 후 로그인 가능
    // (최초 1인 최고 관리자 부트스트랩 가입은 승인자가 없으므로 즉시 활성)
    const requiresApproval = hasTopAdmin;
    const initialStatus: HqWorkStatus = requiresApproval ? "가입대기" : "재직";

    const requestedRank: HqRankCode =
      body?.rank_code && body.rank_code in HQ_RANKS
        ? (body.rank_code as HqRankCode)
        : "STAFF";

    // 최고관리자가 이미 존재하면 셀프 가입 시 사원(Lv.1)·선임(Lv.2)으로만 가입 가능 (팀장·임원·관리자는 최고관리자가 배정)
    const rankCode: HqRankCode =
      requestedRank === "SUPER_ADMIN" ||
      (hasTopAdmin &&
        (requestedRank === "TEAM_LEAD" ||
          requestedRank === "DIRECTOR" ||
          requestedRank === "CEO"))
        ? "STAFF"
        : requestedRank;

    const jobTitle =
      String(body?.job_title || "").trim() || getRankMeta(rankCode).defaultTitle;

    const formattedPhone = `${cleanPhone.slice(0, 3)}-${cleanPhone.slice(
      3,
      7
    )}-${cleanPhone.slice(7, 11)}`;
    const authEmail = buildHqVirtualEmail(cleanPhone);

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
          "이미 가입된 연락처입니다. 로그인 페이지에서 로그인해주세요."
        );
      }
      return apiFail(`계정 생성 실패: ${msg}`, 400);
    }

    const newUid = createdAuth.user.id;
    const today = new Date().toISOString().slice(0, 10);
    const empType =
      rankCode === "CEO" || rankCode === "DIRECTOR" ? "임원" : "정규직";
    const { settings: companySettings, usingFallback } =
      await readCompanySettingsServer(supabaseAdmin);

    // 가입 시 직접 입력한 신규 조직명이 조직도에 없다면 조직도(대표 하위)에 자동 등록
    // (승인이 필요한 가입 신청은 최고 관리자 승인 시점에 등록)
    const curOrgNodes =
      companySettings.extra_settings?.org_chart_nodes &&
      companySettings.extra_settings.org_chart_nodes.length > 0
        ? companySettings.extra_settings.org_chart_nodes
        : DEFAULT_ORG_CHART_NODES;

    if (
      !requiresApproval &&
      department &&
      department !== "미지정" &&
      !curOrgNodes.some((n) => n.name === department)
    ) {
      const ceoNode =
        curOrgNodes.find((n) => n.name === "대표") ||
        curOrgNodes.find((n) => n.parent_id === null && !n.is_hidden);
      const maxOrder = curOrgNodes.reduce((m, n) => Math.max(m, n.order), 0);
      const nextNodes = [
        ...curOrgNodes,
        {
          id: `org-${Date.now()}`,
          name: department,
          parent_id: ceoNode ? ceoNode.id : null,
          is_hidden: false,
          order: maxOrder + 1,
        },
      ];
      const nextExtra = {
        ...companySettings.extra_settings,
        org_chart_nodes: nextNodes,
      };
      if (!usingFallback) {
        await supabaseAdmin
          .from("hq_company_settings")
          .update({ extra_settings: nextExtra, updated_at: new Date().toISOString() })
          .eq("setting_key", "MAIN");
      }
      const nextFull = { ...companySettings, extra_settings: nextExtra };
      const bytes = new TextEncoder().encode(JSON.stringify(nextFull, null, 2));
      await supabaseAdmin.storage
        .from(SETTINGS_STORAGE_BUCKET)
        .upload(SETTINGS_STORAGE_FALLBACK_PATH, bytes, {
          contentType: "application/json",
          upsert: true,
        })
        .catch(() => {});
    }
    const generatedEmpNo = await generateEmployeeNoByPolicy(
      supabaseAdmin,
      companySettings,
      empType,
      today,
      newUid
    );

    const { error: instErr } = await supabaseAdmin.from("instructor").insert({
      instructor_id: newUid,
      login_id: cleanPhone,
      name,
      email: authEmail,
      phone: formattedPhone,
      position: "본사 임직원",
      chat_position: jobTitle,
      role:
        !hasTopAdmin && (rankCode === "CEO" || rankCode === "DIRECTOR")
          ? "SUPER_ADMIN"
          : "ADMIN",
      tenant_id: hqTenantId,
      department,
      status: initialStatus,
    });

    if (instErr) {
      await supabaseAdmin.auth.admin.deleteUser(newUid).catch(() => {});
      return apiFail(`임직원 정보 등록 실패: ${instErr.message}`, 500);
    }

    const { error: profErr } = await supabaseAdmin
      .from("hq_member_profile")
      .upsert(
        {
          instructor_id: newUid,
          employee_no: generatedEmpNo,
          department,
          rank_code: rankCode,
          job_title: jobTitle,
          is_dept_head:
            !hasTopAdmin &&
            (rankCode === "TEAM_LEAD" ||
              rankCode === "DIRECTOR" ||
              rankCode === "CEO"),
          employment_type:
            rankCode === "CEO" || rankCode === "DIRECTOR" ? "임원" : "정규직",
          work_status: initialStatus,
          hire_date: today,
          annual_leave_total: 15.0,
          annual_leave_used: 0.0,
          account_holder: name,
          profile_extra: {
            hr_effective_date: today,
            hr_position: jobTitle,
            signup_request: {
              requested_at: new Date().toISOString(),
              phone_verified_at: phoneVerifiedAt,
              requested_department: department,
              requested_job_title: jobTitle,
              ...(requiresApproval
                ? {}
                : { approved_at: new Date().toISOString(), approved_by: "최초 최고관리자 자동 승인" }),
            },
            org_assignments: [
              {
                id: `org-asg-${Date.now()}`,
                org_name: department,
                is_primary: true,
                is_leader:
                  !hasTopAdmin &&
                  (rankCode === "TEAM_LEAD" ||
                    rankCode === "DIRECTOR" ||
                    rankCode === "CEO"),
                title: jobTitle,
              },
            ],
          },
        },
        { onConflict: "instructor_id" }
      );

    if (profErr && !isMissingHqTableError(profErr)) {
      console.warn("hq_member_profile 가입 시 초기 저장 경고:", profErr.message);
    }

    return NextResponse.json({
      success: true,
      data: { instructor_id: newUid, pending: requiresApproval },
    });
  } catch (e: any) {
    console.error("HQ signup POST error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}
