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
  isMissingHqColumnError,
  isMissingHqTableError,
} from "@/lib/hq/serverAuth";
import {
  generateEmployeeNoByPolicy,
  readCompanySettingsServer,
  SETTINGS_STORAGE_BUCKET,
  SETTINGS_STORAGE_FALLBACK_PATH,
} from "@/lib/hq/companySettingsServer";
import {
  buildExternalOrgChartNodes,
  DEFAULT_ORG_CHART_NODES,
} from "@/lib/hq/defaultCompanySettings";
import { buildFlatOrgTreeOptions } from "@/lib/hq/orgTreeHelper";
import {
  cleanPhoneDigits,
  confirmSignupVerificationCode,
  HqSignupVerifyError,
  isEmailAlreadyRegistered,
  isPhoneAlreadyRegistered,
  isValidRealEmailFormat,
  normalizeRealEmail,
  sendSignupVerificationCode,
  verifySignupPhoneToken,
} from "@/lib/hq/hqSignupVerification";
import {
  isUuidLike,
  normalizeTenantRow,
  PRIMARY_HQ_TENANT_ID,
  type RawTenantRow,
  scopedHqSettingKey,
  scopedHqStoragePath,
} from "@/lib/hq/tenantScopeServer";
import type { HqRankCode, HqWorkStatus } from "@/lib/hq/types";
import { isVirtualEmail } from "@/lib/virtualEmail";

export const runtime = "nodejs";

async function resolveSignupHqTenant(
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
  req: NextRequest,
  companyCodeHint?: string
): Promise<{
  hqTenantId: string;
  companyName: string;
  companyCode: string | null;
  isExternalHq: boolean;
  hasTopAdmin: boolean;
}> {
  const { data: tenantRows } = await supabaseAdmin
    .from("academy_tenant")
    .select("*");
  const hqTenants = ((tenantRows || []) as RawTenantRow[])
    .map(normalizeTenantRow)
    .filter((t) => t.isAnyHqWorkspace);

  const hint = String(
    companyCodeHint || req.nextUrl.searchParams.get("company") || ""
  ).trim();
  const host = (
    req.headers.get("x-forwarded-host") ||
    req.headers.get("host") ||
    ""
  )
    .split(":")[0]
    .trim()
    .toLowerCase();

  let matched = hint
    ? hqTenants.find(
        (t) =>
          (isUuidLike(hint) &&
            t.tenantId.toLowerCase() === hint.toLowerCase()) ||
          (t.companyCode && t.companyCode.toLowerCase() === hint.toLowerCase())
      )
    : undefined;

  if (!matched && host) {
    matched = hqTenants.find(
      (t) => t.customDomain && t.customDomain === host
    );
  }

  if (!matched) {
    matched =
      hqTenants.find(
        (t) => t.tenantId.toLowerCase() === PRIMARY_HQ_TENANT_ID.toLowerCase()
      ) || hqTenants[0];
  }

  const hqTenantId = matched?.tenantId || FALLBACK_HQ_TENANT_ID;
  const isExternalHq = Boolean(matched?.isExternalHq);

  const { data: instRows } = await supabaseAdmin
    .from("instructor")
    .select("instructor_id, role, status")
    .eq("tenant_id", hqTenantId);

  const activeMemberIds = (instRows || [])
    .filter((r: any) => !["퇴직", "퇴사", "가입대기"].includes(String(r.status || "")))
    .map((r: any) => String(r.instructor_id));

  let hasExecProfile = false;
  if (activeMemberIds.length > 0) {
    const { count } = await supabaseAdmin
      .from("hq_member_profile")
      .select("instructor_id", { count: "exact", head: true })
      .in("instructor_id", activeMemberIds)
      .in("rank_code", ["CEO", "DIRECTOR"]);
    hasExecProfile = (count ?? 0) > 0;
  }

  const hasSuperInst = (instRows || []).some(
    (r: any) =>
      String(r.role || "").toUpperCase() === "SUPER_ADMIN" &&
      String(r.status || "") === "재직"
  );

  return {
    hqTenantId,
    companyName: matched?.name || "(주)천종현수학연구소",
    companyCode: matched?.companyCode || null,
    isExternalHq,
    hasTopAdmin: hasExecProfile || hasSuperInst,
  };
}

export async function GET(req: NextRequest) {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const target = await resolveSignupHqTenant(supabaseAdmin, req);
    const { settings } = await readCompanySettingsServer(supabaseAdmin, {
      tenantId: target.hqTenantId,
      isExternalHq: target.isExternalHq,
    });

    const flatOrgs = buildFlatOrgTreeOptions(
      settings.extra_settings?.org_chart_nodes,
      [],
      { includeHiddenSystemNodes: false, excludeRetired: true }
    );

    const selectableOrgs = target.hasTopAdmin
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
        companyName: settings.company_name || target.companyName,
        companyCode: settings.company_code || target.companyCode,
        isExternalHq: target.isExternalHq,
        hasTopAdmin: target.hasTopAdmin,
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
          { name: "경영지원팀", label: "└ 경영지원팀", depth: 1 },
          { name: "영업 · 마케팅팀", label: "└ 영업 · 마케팅팀", depth: 1 },
          { name: "기획 · 운영팀", label: "└ 기획 · 운영팀", depth: 1 },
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

    if (action === "SEND_CODE") {
      const supabaseAdmin = getSupabaseAdmin();
      const cleanPhone = cleanPhoneDigits(body?.phone);
      try {
        const target = await resolveSignupHqTenant(
          supabaseAdmin,
          req,
          body?.company_code ? String(body.company_code) : undefined
        );
        let resolvedCompanyName = target.companyName;
        try {
          const { settings } = await readCompanySettingsServer(supabaseAdmin, {
            tenantId: target.hqTenantId,
            isExternalHq: target.isExternalHq,
          });
          if (settings.company_name?.trim()) {
            resolvedCompanyName = settings.company_name.trim();
          }
        } catch {
          // fallback to tenant row name
        }
        const r = await sendSignupVerificationCode(supabaseAdmin, cleanPhone, {
          companyName: resolvedCompanyName,
          isExternalHq: target.isExternalHq,
        });
        return NextResponse.json({ success: true, data: r });
      } catch (err) {
        if (err instanceof HqSignupVerifyError)
          return apiFail(err.message, err.status);
        throw err;
      }
    }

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
        if (err instanceof HqSignupVerifyError)
          return apiFail(err.message, err.status);
        throw err;
      }
    }

    const name = String(body?.name || "").trim();
    const rawPhone = String(body?.phone || "").trim();
    const cleanPhone = rawPhone.replace(/[^0-9]/g, "");
    const normalizedEmail = normalizeRealEmail(body?.email);
    const password = String(body?.password || "").trim();
    const passwordConfirm = String(body?.password_confirm ?? "").trim();
    const department = String(body?.department || "").trim();

    if (!name || !cleanPhone || !normalizedEmail || !password || !department) {
      return apiFail(
        "이름, 연락처, 이메일 주소, 비밀번호, 소속 부서를 모두 입력해주세요."
      );
    }
    if (!/^010\d{8}$/.test(cleanPhone)) {
      return apiFail("올바른 휴대폰 번호 11자리(010-XXXX-XXXX)를 입력해주세요.");
    }
    if (isVirtualEmail(normalizedEmail)) {
      return apiFail(
        "시스템 내부 가상 도메인(@1000math.com 등)은 사용할 수 없습니다. 실제 이메일 주소를 입력해주세요."
      );
    }
    if (!isValidRealEmailFormat(normalizedEmail)) {
      return apiFail(
        "올바른 이메일 주소 형식(예: name@company.com)으로 입력해주세요."
      );
    }
    if (
      password.length < 6 ||
      !/[A-Z]/.test(password) ||
      !/[0-9]/.test(password)
    ) {
      return apiFail(
        "비밀번호는 6자리 이상(영어 대문자, 숫자 포함)으로 입력해주세요."
      );
    }
    if (password !== passwordConfirm) {
      return apiFail("비밀번호와 비밀번호 확인이 일치하지 않습니다.");
    }

    let phoneVerifiedAt: string;
    try {
      phoneVerifiedAt = verifySignupPhoneToken(
        String(body?.verification_token || ""),
        cleanPhone
      );
    } catch (err) {
      if (err instanceof HqSignupVerifyError)
        return apiFail(err.message, err.status);
      throw err;
    }

    const supabaseAdmin = getSupabaseAdmin();

    // 휴대폰 번호 중복 및 이메일 주소 중복을 각각 사전 검증하여 정확한 안내 반환
    if (await isPhoneAlreadyRegistered(supabaseAdmin, cleanPhone)) {
      return apiFail(
        "이미 가입되었거나 가입 승인 대기 중인 휴대폰 번호입니다. 로그인 페이지에서 로그인해주세요."
      );
    }
    if (await isEmailAlreadyRegistered(supabaseAdmin, normalizedEmail)) {
      return apiFail(
        "이미 다른 계정에서 사용 중인 이메일 주소입니다. 다른 이메일 주소를 입력해주세요."
      );
    }

    const { hqTenantId, companyName, isExternalHq, hasTopAdmin } =
      await resolveSignupHqTenant(
        supabaseAdmin,
        req,
        body?.company_code ? String(body.company_code) : undefined
      );

    const requiresApproval = hasTopAdmin;
    const initialStatus: HqWorkStatus = requiresApproval ? "가입대기" : "재직";

    const requestedRank: HqRankCode =
      body?.rank_code && body.rank_code in HQ_RANKS
        ? (body.rank_code as HqRankCode)
        : "STAFF";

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

    // 별도 이메일 인증 없이 휴대폰 SMS 인증만으로 즉시 Auth 이메일을 확정(email_confirm: true) 생성
    // 전화번호 로그인은 instructor.login_id / phone -> auth.admin.getUserById 역추적 구조로 그대로 유지됨
    const { data: createdAuth, error: authErr } =
      await supabaseAdmin.auth.admin.createUser({
        email: normalizedEmail,
        password,
        email_confirm: true,
      });

    if (authErr || !createdAuth?.user?.id) {
      const msg = authErr?.message || "";
      if (/already|registered|exists/i.test(msg)) {
        return apiFail(
          "이미 등록된 이메일 주소입니다. 다른 이메일 주소를 입력하거나 로그인 페이지에서 로그인해주세요."
        );
      }
      if (/password|weak/i.test(msg)) {
        return apiFail(
          "비밀번호 보안 조건을 충족하지 않습니다. 6자리 이상(영어 대문자·소문자, 숫자 포함 권장)으로 다시 설정해 주세요.",
          400
        );
      }
      return apiFail(`계정 생성 실패: ${msg}`, 400);
    }

    const newUid = createdAuth.user.id;
    const today = new Date().toISOString().slice(0, 10);
    const empType =
      rankCode === "CEO" || rankCode === "DIRECTOR" ? "임원" : "정규직";
    const { settings: companySettings, usingFallback } =
      await readCompanySettingsServer(supabaseAdmin, {
        tenantId: hqTenantId,
        isExternalHq,
      });

    const fallbackNodes = isExternalHq
      ? buildExternalOrgChartNodes(companyName)
      : DEFAULT_ORG_CHART_NODES;

    const curOrgNodes =
      companySettings.extra_settings?.org_chart_nodes &&
      companySettings.extra_settings.org_chart_nodes.length > 0
        ? companySettings.extra_settings.org_chart_nodes
        : fallbackNodes;

    const mainKey = scopedHqSettingKey("MAIN", hqTenantId);
    const fallbackStoragePath = scopedHqStoragePath(
      SETTINGS_STORAGE_FALLBACK_PATH,
      hqTenantId
    );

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
          .update({
            extra_settings: nextExtra,
            updated_at: new Date().toISOString(),
          })
          .eq("setting_key", mainKey);
      }
      if (fallbackStoragePath) {
        const nextFull = { ...companySettings, extra_settings: nextExtra };
        const bytes = new TextEncoder().encode(
          JSON.stringify(nextFull, null, 2)
        );
        await supabaseAdmin.storage
          .from(SETTINGS_STORAGE_BUCKET)
          .upload(fallbackStoragePath, bytes, {
            contentType: "application/json",
            upsert: true,
          })
          .catch(() => {});
      }
    }

    const generatedEmpNo = await generateEmployeeNoByPolicy(
      supabaseAdmin,
      companySettings,
      empType,
      today,
      newUid,
      hqTenantId
    );

    const { error: instErr } = await supabaseAdmin.from("instructor").insert({
      instructor_id: newUid,
      login_id: cleanPhone,
      name,
      email: normalizedEmail,
      phone: formattedPhone,
      position: "본사 임직원",
      chat_position: jobTitle,
      role:
        !isExternalHq &&
        !hasTopAdmin &&
        (rankCode === "CEO" || rankCode === "DIRECTOR")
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

    const profilePayload: Record<string, any> = {
      instructor_id: newUid,
      tenant_id: hqTenantId,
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
        annual_leave_confirmed:
          !requiresApproval && (rankCode === "CEO" || rankCode === "DIRECTOR"),
        annual_leave_confirmed_at:
          !requiresApproval && (rankCode === "CEO" || rankCode === "DIRECTOR")
            ? new Date().toISOString()
            : null,
        annual_leave_confirmed_by:
          !requiresApproval && (rankCode === "CEO" || rankCode === "DIRECTOR")
            ? "최초 최고관리자 자동 확정"
            : null,
        signup_request: {
          requested_at: new Date().toISOString(),
          phone_verified_at: phoneVerifiedAt,
          requested_email: normalizedEmail,
          requested_department: department,
          requested_job_title: jobTitle,
          ...(requiresApproval
            ? {}
            : {
                approved_at: new Date().toISOString(),
                approved_by: "최초 최고관리자 자동 승인",
              }),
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
    };

    let profRes = await supabaseAdmin
      .from("hq_member_profile")
      .upsert(profilePayload, { onConflict: "instructor_id" });

    if (profRes.error && isMissingHqColumnError(profRes.error)) {
      const { tenant_id: _omit, ...legacyProf } = profilePayload;
      void _omit;
      profRes = await supabaseAdmin
        .from("hq_member_profile")
        .upsert(legacyProf, { onConflict: "instructor_id" });
    }

    if (profRes.error && !isMissingHqTableError(profRes.error)) {
      console.warn(
        "hq_member_profile 가입 시 초기 저장 경고:",
        profRes.error.message
      );
    }

    return NextResponse.json({
      success: true,
      data: {
        instructor_id: newUid,
        pending: requiresApproval,
        company_name: companySettings.company_name || companyName,
      },
    });
  } catch (e: any) {
    console.error("HQ signup POST error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}
