// src/app/api/hq/auth/login-policy/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  appendHqAuditLog,
  patchLoginAttemptRecordAtomic,
  readLoginAttemptRecords,
} from "@/lib/hq/auditLogServer";
import { readCompanySettingsServer } from "@/lib/hq/companySettingsServer";
import {
  DEFAULT_SECURITY_SETTINGS,
  parseAutoLogoutSeconds,
} from "@/lib/hq/defaultSecuritySettings";
import {
  apiFail,
  getSupabaseAdmin,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import {
  bindHqRequestTenantContext,
  isPrimaryHqTenant,
  isUuidLike,
  normalizeTenantRow,
  PRIMARY_COMPANY_GROUP_ID,
  PRIMARY_HQ_TENANT_ID,
  type RawTenantRow,
} from "@/lib/hq/tenantScopeServer";
import { buildHqVirtualEmail } from "@/lib/virtualEmail";

export const runtime = "nodejs";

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

async function resolveTargetHqTenant(
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
  req: NextRequest,
  companyHint?: string,
  identifier?: string
): Promise<{
  tenantId: string;
  isExternalHq: boolean;
  matchedExplicitCompany: boolean;
}> {
  const { data: rows } = await supabaseAdmin.from("academy_tenant").select("*");
  const hqTenants = ((rows || []) as RawTenantRow[])
    .map(normalizeTenantRow)
    .filter((t) => t.isAnyHqWorkspace);

  const hint = String(
    companyHint || req.nextUrl.searchParams.get("company") || ""
  ).trim();
  if (hint) {
    const byHint = hqTenants.find(
      (t) =>
        (isUuidLike(hint) && t.tenantId.toLowerCase() === hint.toLowerCase()) ||
        (t.companyCode && t.companyCode.toLowerCase() === hint.toLowerCase())
    );
    if (byHint) {
      return {
        tenantId: byHint.tenantId,
        isExternalHq: byHint.isExternalHq,
        matchedExplicitCompany: true,
      };
    }
  }

  const host = (
    req.headers.get("x-forwarded-host") ||
    req.headers.get("host") ||
    ""
  )
    .split(":")[0]
    .trim()
    .toLowerCase();
  if (host) {
    const byDomain = hqTenants.find(
      (t) => t.customDomain && t.customDomain === host
    );
    if (byDomain) {
      return {
        tenantId: byDomain.tenantId,
        isExternalHq: byDomain.isExternalHq,
        matchedExplicitCompany: true,
      };
    }
  }

  if (identifier) {
    const key = normalizeLoginKey(identifier);
    if (key) {
      const formattedPhone =
        key.length === 11
          ? `${key.slice(0, 3)}-${key.slice(3, 7)}-${key.slice(7, 11)}`
          : "";
      const { data: instList } = await supabaseAdmin
        .from("instructor")
        .select("tenant_id, phone, email, login_id")
        .or(
          formattedPhone
            ? `phone.eq.${formattedPhone},phone.eq.${key},login_id.eq.${key}`
            : `email.ilike.${key},login_id.eq.${key}`
        )
        .limit(5);

      for (const inst of instList || []) {
        const tid = inst?.tenant_id ? String(inst.tenant_id) : "";
        const found = hqTenants.find((t) => t.tenantId === tid);
        if (found) {
          return {
            tenantId: found.tenantId,
            isExternalHq: found.isExternalHq,
            matchedExplicitCompany: true,
          };
        }
      }
    }
  }

  return {
    tenantId: PRIMARY_HQ_TENANT_ID,
    isExternalHq: false,
    matchedExplicitCompany: false,
  };
}

export async function GET(req: NextRequest) {
  try {
    const supabaseAdmin = getSupabaseAdmin();
    const resolved = await resolveTargetHqTenant(supabaseAdmin, req);
    const { settings } = await readCompanySettingsServer(supabaseAdmin, {
      tenantId: resolved.tenantId,
      isExternalHq: resolved.isExternalHq,
    });
    const sec = {
      ...DEFAULT_SECURITY_SETTINGS,
      ...(settings.extra_settings?.security_settings || {}),
    };

    return NextResponse.json({
      success: true,
      data: {
        allow_email_login: sec.allow_email_login,
        allow_phone_login: sec.allow_phone_login,
        allow_passkey_login: sec.allow_passkey_login,
        login_max_attempts: sec.login_max_attempts,
        pc_auto_logout: sec.pc_auto_logout,
        pc_auto_logout_seconds: parseAutoLogoutSeconds(sec.pc_auto_logout),
        mobile_auto_logout: sec.mobile_auto_logout,
        mobile_auto_logout_seconds: parseAutoLogoutSeconds(
          sec.mobile_auto_logout
        ),
        allow_on_leave_login: sec.allow_on_leave_login,
        branding: resolved.matchedExplicitCompany
          ? {
              is_custom_company: true,
              company_name: settings.company_name,
              company_code: settings.company_code,
              logo_image_url: settings.logo_image_url,
              workspace_subtitle:
                settings.extra_settings?.workspace_subtitle ||
                "올인원 그룹웨어 · HR 워크스페이스",
            }
          : {
              is_custom_company: false,
              company_name: "Enterprise Workspace",
              company_code: "",
              logo_image_url: null,
              workspace_subtitle:
                "인사 · 근태 · 전자결재 · 협업 올인원 그룹웨어",
            },
      },
    });
  } catch (e: any) {
    return apiFail(String(e?.message || e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const action = String(body?.action || "");
    const supabaseAdmin = getSupabaseAdmin();

    // 관리자 잠금 해제 액션
    if (action === "UNLOCK") {
      const caller = await requireHqCaller(req);
      if (caller instanceof NextResponse) return caller;
      if (!caller.isHrManager && !caller.isHqAdmin) {
        return apiFail("잠금 해제는 인사관리자·최고관리자만 가능합니다.", 403);
      }

      const key = normalizeLoginKey(body?.identifier || "");
      if (key) {
        await patchLoginAttemptRecordAtomic(supabaseAdmin, key, null);
      }
      await appendHqAuditLog(supabaseAdmin, req, {
        activity_type: "권한 변경",
        user_id: caller.userId,
        user_name: caller.name,
        user_email: caller.email,
        department: caller.department,
        event_type: "수정",
        info_type: "인사정보",
        description: `로그인 잠금 해제 (${key || "전체"})`,
        delegated: caller.isDelegatedHrAdmin,
      });
      return NextResponse.json({ success: true });
    }

    const key = normalizeLoginKey(body?.identifier || "");
    if (!key) return NextResponse.json({ success: true, locked: false });

    const targetTenant = await resolveTargetHqTenant(
      supabaseAdmin,
      req,
      body?.company_code,
      body?.identifier
    );
    bindHqRequestTenantContext({
      workspaceTenantId: targetTenant.tenantId,
      companyGroupId: isPrimaryHqTenant(targetTenant.tenantId)
        ? PRIMARY_COMPANY_GROUP_ID
        : targetTenant.tenantId,
      isExternalHq: targetTenant.isExternalHq,
    });

    const { settings } = await readCompanySettingsServer(supabaseAdmin, {
      tenantId: targetTenant.tenantId,
      isExternalHq: targetTenant.isExternalHq,
    });
    const sec = {
      ...DEFAULT_SECURITY_SETTINGS,
      ...(settings.extra_settings?.security_settings || {}),
    };

    const records = await readLoginAttemptRecords(supabaseAdmin);
    const existing = records[key];
    const now = Date.now();

    if (action === "CHECK") {
      if (existing?.locked_until) {
        const untilMs = new Date(existing.locked_until).getTime();
        if (untilMs > now) {
          const remainMin = Math.max(1, Math.ceil((untilMs - now) / 60000));
          return NextResponse.json({
            success: true,
            locked: true,
            remainMinutes: remainMin,
            failCount: existing.fail_count,
          });
        }
      }
      return NextResponse.json({
        success: true,
        locked: false,
        allow_email_login: sec.allow_email_login,
        allow_phone_login: sec.allow_phone_login,
        allow_on_leave_login: sec.allow_on_leave_login,
      });
    }

    if (action === "RECORD_SUCCESS" || action === "SUCCESS") {
      if (existing) {
        await patchLoginAttemptRecordAtomic(supabaseAdmin, key, null);
      }

      const emailHint = key.includes("@") ? key : buildHqVirtualEmail(key);
      await appendHqAuditLog(supabaseAdmin, req, {
        activity_type: "인증",
        user_id: String(body?.user_id || ""),
        user_name: String(body?.user_name || key),
        user_email: emailHint,
        department: String(body?.department || "본부"),
        event_type: "생성",
        info_type: "계정",
        description: `본부 포털 로그인 성공 (${body?.device || "웹"})`,
      }).catch(() => {});

      return NextResponse.json({ success: true });
    }

    if (action === "RECORD_FAIL" || action === "FAIL") {
      const maxAttempts = parseMaxAttempts(sec.login_max_attempts);
      const prevCount =
        existing?.locked_until &&
        new Date(existing.locked_until).getTime() <= now
          ? 0
          : Number(existing?.fail_count || 0);
      const nextCount = prevCount + 1;
      const isNowLocked = nextCount >= maxAttempts;
      const lockMinutes = 15;
      const lockedUntil = isNowLocked
        ? new Date(now + lockMinutes * 60000).toISOString()
        : null;

      await patchLoginAttemptRecordAtomic(supabaseAdmin, key, {
        identifier: key,
        fail_count: nextCount,
        locked_until: lockedUntil,
        last_failed_at: new Date(now).toISOString(),
      });

      await appendHqAuditLog(supabaseAdmin, req, {
        activity_type: "인증",
        user_name: key,
        user_email: key.includes("@") ? key : "-",
        department: "-",
        event_type: "수정",
        info_type: "계정",
        description: isNowLocked
          ? `로그인 ${nextCount}회 연속 실패로 15분간 계정 보호 잠금`
          : `로그인 실패 (${nextCount}/${maxAttempts}회)`,
      }).catch(() => {});

      return NextResponse.json({
        success: true,
        locked: isNowLocked,
        failCount: nextCount,
        maxAttempts,
        remainMinutes: isNowLocked ? lockMinutes : 0,
      });
    }

    return apiFail("알 수 없는 요청입니다.");
  } catch (e: any) {
    return apiFail(String(e?.message || e), 500);
  }
}
