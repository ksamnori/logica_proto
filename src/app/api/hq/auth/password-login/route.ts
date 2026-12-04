// src/app/api/hq/auth/password-login/route.ts
import { createClient } from "@supabase/supabase-js";
import { NextRequest, NextResponse } from "next/server";
import {
  appendHqAuditLog,
  patchLoginAttemptRecordAtomic,
  readLoginAttemptRecords,
} from "@/lib/hq/auditLogServer";
import { readCompanySettingsServer } from "@/lib/hq/companySettingsServer";
import { FALLBACK_HQ_TENANT_ID } from "@/lib/hq/constants";
import {
  DEFAULT_SECURITY_SETTINGS,
  parseAutoLogoutSeconds,
} from "@/lib/hq/defaultSecuritySettings";
import { apiFail, getSupabaseAdmin } from "@/lib/hq/serverAuth";
import { isBlockedStaffStatus } from "@/lib/staffSessionServer";
import {
  bindHqRequestTenantContext,
  isPrimaryHqTenant,
  isUuidLike,
  normalizeTenantRow,
  PRIMARY_COMPANY_GROUP_ID,
  PRIMARY_HQ_TENANT_ID,
  type RawTenantRow,
} from "@/lib/hq/tenantScopeServer";
import {
  buildHqVirtualEmail,
  isVirtualEmail,
  virtualEmailCandidates,
} from "@/lib/virtualEmail";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function normalizeLoginKey(raw: string): string {
  const trimmed = String(raw || "").trim().toLowerCase();
  if (/^[0-9-]+$/.test(trimmed)) {
    return trimmed.replace(/[^0-9]/g, "");
  }
  return trimmed;
}

function parseMaxAttempts(label?: string): number {
  const m = /(\d+)/.exec(String(label || "5회"));
  return m ? Math.max(1, Number(m[1])) : 5;
}

function createStatelessAnonClient() {
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    "https://kfwlmbwornivkrvoeqdh.supabase.co";
  const anonKey =
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imtmd2xtYndvcm5pdmtydm9lcWRoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk3NDUzNzQsImV4cCI6MjA5NTMyMTM3NH0.Kh9MPHzUxf9xLRYTH_UqoIhxOm4lybA_OL8Z60H9vqo";
  return createClient(url, anonKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false,
    },
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const rawId = String(body?.login_id || "").trim();
    const password = String(body?.password || "");
    const companyHint = String(body?.company_code || "").trim();
    const deviceLabel = String(body?.device || "PC 웹");
    const portal = String(body?.portal || "HQ").toUpperCase();

    if (!rawId || !password) {
      return apiFail("휴대폰 번호(또는 이메일·아이디)와 비밀번호를 입력해주세요.");
    }

    const supabaseAdmin = getSupabaseAdmin();
    const { data: rawTenants } = await supabaseAdmin
      .from("academy_tenant")
      .select("*");
    const normalizedTenants = ((rawTenants || []) as RawTenantRow[]).map(
      normalizeTenantRow
    );
    const hqTenants = normalizedTenants.filter((t) => t.isAnyHqWorkspace);

    // 1. 접속 대상 회사(쿼리 파라미터 company 또는 커스텀 도메인) 파악
    let explicitCompany = companyHint
      ? hqTenants.find(
          (t) =>
            (isUuidLike(companyHint) &&
              t.tenantId.toLowerCase() === companyHint.toLowerCase()) ||
            (t.companyCode &&
              t.companyCode.toLowerCase() === companyHint.toLowerCase())
        ) || null
      : null;

    if (!explicitCompany) {
      const host = (
        req.headers.get("x-forwarded-host") ||
        req.headers.get("host") ||
        ""
      )
        .split(":")[0]
        .trim()
        .toLowerCase();
      if (host) {
        explicitCompany =
          hqTenants.find((t) => t.customDomain && t.customDomain === host) ||
          null;
      }
    }

    const targetTenantId = explicitCompany?.tenantId || PRIMARY_HQ_TENANT_ID;
    const isExternalTarget = explicitCompany?.isExternalHq || false;

    bindHqRequestTenantContext({
      workspaceTenantId: targetTenantId,
      companyGroupId: isPrimaryHqTenant(targetTenantId)
        ? PRIMARY_COMPANY_GROUP_ID
        : targetTenantId,
      isExternalHq: isExternalTarget,
    });

    const { settings } = await readCompanySettingsServer(supabaseAdmin, {
      tenantId: targetTenantId,
      isExternalHq: isExternalTarget,
    });
    const sec = {
      ...DEFAULT_SECURITY_SETTINGS,
      ...(settings.extra_settings?.security_settings || {}),
    };

    const isPhoneInput = /^[0-9-]+$/.test(rawId);
    if (isPhoneInput && sec.allow_phone_login === false) {
      return apiFail(
        "현재 회사 로그인 설정에서 휴대폰 번호 기반 로그인이 비활성화되어 있습니다. 이메일 아이디로 로그인해 주세요."
      );
    }
    if (!isPhoneInput && rawId.includes("@") && sec.allow_email_login === false) {
      return apiFail(
        "현재 회사 로그인 설정에서 이메일 로그인이 비활성화되어 있습니다. 휴대폰 번호로 로그인해 주세요."
      );
    }

    const lockKey = normalizeLoginKey(rawId);
    const records = await readLoginAttemptRecords(supabaseAdmin);
    const existingLock = lockKey ? records[lockKey] : undefined;
    const now = Date.now();

    if (existingLock?.locked_until) {
      const untilMs = new Date(existingLock.locked_until).getTime();
      if (untilMs > now) {
        const remainMin = Math.max(1, Math.ceil((untilMs - now) / 60000));
        return apiFail(
          `로그인 시도 횟수를 초과하여 계정이 잠겼습니다. 약 ${remainMin}분 후 다시 시도하거나 인사·최고관리자에게 잠금 해제를 요청해 주세요.`,
          429
        );
      }
    }

    // 2. instructor 원장에서 휴대폰·로그인ID·표시이메일 기반 후보 Auth 이메일 역추적
    const cleanDigits = isPhoneInput ? rawId.replace(/[^0-9]/g, "") : "";
    const dashedPhone =
      cleanDigits.length === 11
        ? `${cleanDigits.slice(0, 3)}-${cleanDigits.slice(
            3,
            7
          )}-${cleanDigits.slice(7, 11)}`
        : "";

    const orClauses: string[] = [];
    if (cleanDigits) {
      orClauses.push(`login_id.eq.${cleanDigits}`);
      orClauses.push(`phone.eq.${cleanDigits}`);
      if (dashedPhone) {
        orClauses.push(`phone.eq.${dashedPhone}`);
        orClauses.push(`login_id.eq.${dashedPhone}`);
      }
      for (const ve of virtualEmailCandidates(cleanDigits, "HQ")) {
        orClauses.push(`email.ilike.${ve}`);
      }
    } else {
      orClauses.push(`login_id.eq.${rawId}`);
      orClauses.push(`email.ilike.${rawId}`);
    }

    const { data: matchedInstructors } = await supabaseAdmin
      .from("instructor")
      .select(
        "instructor_id, name, role, position, chat_position, department, tenant_id, status, email, phone, login_id"
      )
      .or(orClauses.join(","))
      .limit(10);

    // 명시된 회사 링크(?company=...)가 있으면 해당 회사 소속 계정을 최우선 정렬
    const sortedMatches = [...(matchedInstructors || [])].sort((a, b) => {
      const aMatch =
        explicitCompany &&
        String(a.tenant_id || "").toLowerCase() ===
          explicitCompany.tenantId.toLowerCase()
          ? 0
          : 1;
      const bMatch =
        explicitCompany &&
        String(b.tenant_id || "").toLowerCase() ===
          explicitCompany.tenantId.toLowerCase()
          ? 0
          : 1;
      return aMatch - bMatch;
    });

    const emailQueue: string[] = [];
    const pushUniqueEmail = (em?: string | null) => {
      const clean = String(em || "").trim();
      if (!clean || !clean.includes("@")) return;
      if (!emailQueue.some((x) => x.toLowerCase() === clean.toLowerCase())) {
        emailQueue.push(clean);
      }
    };

    for (const inst of sortedMatches) {
      const uid = String(inst?.instructor_id || "");
      if (!uid) continue;
      const { data: userLookup } =
        await supabaseAdmin.auth.admin.getUserById(uid);
      const authUser = userLookup?.user;
      if (authUser?.email) {
        // /super-admin 등에서 signUp으로 생성되어 이메일 미인증 상태로 묶여있는 재직 임직원 계정 자동 활성화
        if (
          !authUser.email_confirmed_at &&
          (isVirtualEmail(authUser.email) || inst.status === "재직")
        ) {
          await supabaseAdmin.auth.admin
            .updateUserById(uid, { email_confirm: true })
            .catch(() => {});
        }
        pushUniqueEmail(authUser.email);
      }
    }

    if (rawId.includes("@")) {
      pushUniqueEmail(rawId);
    } else {
      const baseLocal = cleanDigits || rawId;
      for (const ve of virtualEmailCandidates(baseLocal, "HQ")) {
        pushUniqueEmail(ve);
      }
      if (dashedPhone && dashedPhone !== baseLocal) {
        for (const ve of virtualEmailCandidates(dashedPhone, "HQ")) {
          pushUniqueEmail(ve);
        }
      }
    }

    // 3. 후보 Auth 이메일들에 대해 실제 비밀번호 검증 수행
    const anonClient = createStatelessAnonClient();
    let authedSession: { access_token: string; refresh_token: string } | null =
      null;
    let authedUser: { id: string; email?: string } | null = null;

    for (const candidateEmail of emailQueue) {
      const res = await anonClient.auth.signInWithPassword({
        email: candidateEmail,
        password,
      });
      if (!res.error && res.data?.user && res.data?.session) {
        authedSession = {
          access_token: res.data.session.access_token,
          refresh_token: res.data.session.refresh_token,
        };
        authedUser = {
          id: res.data.user.id,
          email: res.data.user.email,
        };
        break;
      }
    }

    if (!authedUser || !authedSession) {
      // 만약 외부 기업 전용 로그인 링크(?company=...)로 접속했는데 해당 기업에 등록된 구성원이 0명인 경우 명확히 안내
      if (explicitCompany && explicitCompany.isExternalHq) {
        const { count } = await supabaseAdmin
          .from("instructor")
          .select("instructor_id", { count: "exact", head: true })
          .eq("tenant_id", explicitCompany.tenantId);

        if ((count || 0) === 0) {
          return apiFail(
            `현재 [${settings.company_name}] 워크스페이스에 발급된 관리자(대표자) 계정이 없습니다(등록 인원 0명).\n본사 수퍼어드민 [기업 분양 · 지점 그룹 관리] 화면의 '👑 대표계정 발급/재설정' 버튼으로 대표자 계정을 즉시 생성하거나, 아래 '본부 구성원 계정 등록'을 이용해 주세요.`,
            400
          );
        }
      }

      if (lockKey) {
        const maxAttempts = parseMaxAttempts(sec.login_max_attempts);
        const prevCount =
          existingLock?.locked_until &&
          new Date(existingLock.locked_until).getTime() <= now
            ? 0
            : Number(existingLock?.fail_count || 0);
        const nextCount = prevCount + 1;
        const isNowLocked = nextCount >= maxAttempts;
        const lockedUntil = isNowLocked
          ? new Date(now + 15 * 60000).toISOString()
          : null;

        await patchLoginAttemptRecordAtomic(supabaseAdmin, lockKey, {
          identifier: lockKey,
          fail_count: nextCount,
          locked_until: lockedUntil,
          last_failed_at: new Date(now).toISOString(),
        }).catch(() => {});

        if (isNowLocked) {
          return apiFail(
            `로그인 실패 횟수(${maxAttempts}회)를 초과하여 계정이 15분간 잠겼습니다.`,
            429
          );
        }

        return apiFail(
          `계정 정보(연락처·이메일) 또는 비밀번호가 일치하지 않습니다. (실패 ${nextCount}/${maxAttempts}회)`,
          401
        );
      }

      return apiFail(
        "계정 정보(연락처·이메일) 또는 비밀번호가 일치하지 않습니다.",
        401
      );
    }

    // 4. 로그인 성공 시 구성원 상태 및 기업 본부 접근 권한 검증 (서버에서 검증하여 RLS 편차 방지)
    const { data: instData } = await supabaseAdmin
      .from("instructor")
      .select("*")
      .eq("instructor_id", authedUser.id)
      .maybeSingle();

    if (!instData) {
      return apiFail("본부 구성원 정보를 찾을 수 없습니다.", 403);
    }

    const memberTenantNorm = instData.tenant_id
      ? normalizedTenants.find((t) => t.tenantId === String(instData.tenant_id))
      : null;

    // 로그인한 구성원 본인의 소속 회사 설정으로 재바인딩하여 휴직 허용·세션 만료시간 적용
    const memberHqTenantId =
      memberTenantNorm?.isAnyHqWorkspace && instData.tenant_id
        ? String(instData.tenant_id)
        : PRIMARY_HQ_TENANT_ID;
    const { settings: memberCompanySettings } = await readCompanySettingsServer(
      supabaseAdmin,
      {
        tenantId: memberHqTenantId,
        isExternalHq: Boolean(memberTenantNorm?.isExternalHq),
      }
    );
    const memberSec = {
      ...DEFAULT_SECURITY_SETTINGS,
      ...(memberCompanySettings.extra_settings?.security_settings || {}),
    };

    if (
      instData.status !== "가입대기" &&
      isBlockedStaffStatus((instData as any).status, (instData as any).deleted_at)
    ) {
      return apiFail(
        portal === "ACADEMY"
          ? "퇴사 처리된 계정은 접속할 수 없습니다."
          : "퇴직 처리된 계정은 접속할 수 없습니다.",
        403
      );
    }
    if (instData.status === "가입대기") {
      return apiFail(
        "가입 승인 대기 중입니다. 최고 관리자가 승인하면 가입하신 휴대폰 번호로 안내 문자가 발송됩니다.",
        403
      );
    }
    if (instData.status === "휴직" && !memberSec.allow_on_leave_login) {
      return apiFail(
        "현재 회사 로그인 설정에 따라 휴직 기간 중에는 워크스페이스 접속이 제한되어 있습니다.",
        403
      );
    }

    const tTypeUpper = String(memberTenantNorm?.tenantType || "").toUpperCase();
    const isHqTenant =
      String(instData.tenant_id || "") === FALLBACK_HQ_TENANT_ID ||
      tTypeUpper === "HQ" ||
      tTypeUpper === "EXTERNAL_HQ" ||
      Boolean(memberTenantNorm?.isAnyHqWorkspace) ||
      String(memberTenantNorm?.name || "").includes("본사");

    const posStr = String(instData.position || "");
    const isSuperRole =
      String(instData.role || "").toUpperCase() === "SUPER_ADMIN" ||
      posStr.includes("최고관리자") ||
      posStr.includes("대장");

    let hasHqProfile = false;
    if (!isHqTenant && !isSuperRole) {
      const { data: prof } = await supabaseAdmin
        .from("hq_member_profile")
        .select("instructor_id, work_status")
        .eq("instructor_id", authedUser.id)
        .maybeSingle();
      hasHqProfile =
        Boolean(prof) &&
        prof?.work_status !== "퇴직" &&
        prof?.work_status !== "가입대기";
    }

    if (portal !== "ACADEMY" && !isHqTenant && !isSuperRole && !hasHqProfile) {
      return apiFail(
        "기업 본부(HQ) 소속 임직원 전용 시스템입니다. 학원 포털(/)을 이용해 주세요.",
        403
      );
    }

    // 5. 다른 회사의 전용 로그인 링크(?company=...)에서 타 외부기업 계정이 잘못 로그인한 경우 혼선 방지
    if (
      explicitCompany &&
      explicitCompany.isExternalHq &&
      !isSuperRole &&
      String(instData.tenant_id || "").toLowerCase() !==
        explicitCompany.tenantId.toLowerCase()
    ) {
      return apiFail(
        `입력하신 계정은 [${settings.company_name}] 소속 계정이 아닙니다. 소속 회사의 로그인 주소로 접속해 주세요.`,
        403
      );
    }

    bindHqRequestTenantContext({
      workspaceTenantId: memberHqTenantId,
      companyGroupId: isPrimaryHqTenant(memberHqTenantId)
        ? PRIMARY_COMPANY_GROUP_ID
        : memberHqTenantId,
      isExternalHq: Boolean(memberTenantNorm?.isExternalHq),
    });

    if (lockKey && existingLock) {
      await patchLoginAttemptRecordAtomic(supabaseAdmin, lockKey, null).catch(
        () => {}
      );
    }

    await appendHqAuditLog(supabaseAdmin, req, {
      activity_type: "인증",
      user_id: instData.instructor_id,
      user_name: instData.name,
      user_email:
        authedUser.email ||
        (cleanDigits ? buildHqVirtualEmail(cleanDigits) : rawId),
      department: instData.department || "본부",
      event_type: "생성",
      info_type: "계정",
      description: `본부 포털 로그인 성공 (${deviceLabel})`,
    }).catch(() => {});

    return NextResponse.json({
      success: true,
      data: {
        session: authedSession,
        instructor: {
          instructor_id: instData.instructor_id,
          name: instData.name,
          role: instData.role || "ADMIN",
          position: instData.position || "본사 임직원",
          chat_position:
            instData.chat_position || instData.position || "본사 임직원",
          department: instData.department || "",
          tenant_id: instData.tenant_id,
        },
        policy: {
          pc_auto_logout_seconds: parseAutoLogoutSeconds(
            memberSec.pc_auto_logout
          ),
          mobile_auto_logout_seconds: parseAutoLogoutSeconds(
            memberSec.mobile_auto_logout
          ),
        },
      },
    });
  } catch (e: any) {
    console.error("HQ password-login POST error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}
