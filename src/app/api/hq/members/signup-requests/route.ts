// src/app/api/hq/members/signup-requests/route.ts
import { NextRequest, NextResponse } from "next/server";
import { appendHqAuditLog } from "@/lib/hq/auditLogServer";
import {
  readCompanySettingsServer,
  SETTINGS_STORAGE_BUCKET,
  SETTINGS_STORAGE_FALLBACK_PATH,
} from "@/lib/hq/companySettingsServer";
import {
  buildExternalOrgChartNodes,
  DEFAULT_ORG_CHART_NODES,
} from "@/lib/hq/defaultCompanySettings";
import {
  cleanPhoneDigits,
  sendHqSms,
} from "@/lib/hq/hqSignupVerification";
import {
  apiFail,
  getSupabaseAdmin,
  isMissingHqColumnError,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import {
  scopedHqSettingKey,
  scopedHqStoragePath,
} from "@/lib/hq/tenantScopeServer";
import type { HqProfileExtra } from "@/lib/hq/types";

export const runtime = "nodejs";

function kstTodayYmd(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

async function ensureOrgNodeExists(
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
  department: string,
  tenantId: string,
  isExternalHq: boolean
): Promise<string> {
  const { settings, usingFallback } = await readCompanySettingsServer(
    supabaseAdmin,
    { tenantId, isExternalHq }
  );
  const companyName = settings.company_name || "기업 워크스페이스";
  if (!department || department === "미지정") return companyName;

  const fallbackNodes = isExternalHq
    ? buildExternalOrgChartNodes(companyName)
    : DEFAULT_ORG_CHART_NODES;

  const curNodes =
    settings.extra_settings?.org_chart_nodes &&
    settings.extra_settings.org_chart_nodes.length > 0
      ? settings.extra_settings.org_chart_nodes
      : fallbackNodes;
  if (curNodes.some((n) => n.name === department)) return companyName;

  const ceoNode =
    curNodes.find((n) => n.name === "대표") ||
    curNodes.find((n) => n.parent_id === null && !n.is_hidden);
  const maxOrder = curNodes.reduce((m, n) => Math.max(m, n.order), 0);
  const nextExtra = {
    ...settings.extra_settings,
    org_chart_nodes: [
      ...curNodes,
      {
        id: `org-${Date.now()}`,
        name: department,
        parent_id: ceoNode ? ceoNode.id : null,
        is_hidden: false,
        order: maxOrder + 1,
      },
    ],
  };

  const mainKey = scopedHqSettingKey("MAIN", tenantId);
  const fallbackPath = scopedHqStoragePath(
    SETTINGS_STORAGE_FALLBACK_PATH,
    tenantId
  );

  if (!usingFallback) {
    await supabaseAdmin
      .from("hq_company_settings")
      .update({ extra_settings: nextExtra, updated_at: new Date().toISOString() })
      .eq("setting_key", mainKey);
  }
  if (fallbackPath) {
    const bytes = new TextEncoder().encode(
      JSON.stringify({ ...settings, extra_settings: nextExtra }, null, 2)
    );
    await supabaseAdmin.storage
      .from(SETTINGS_STORAGE_BUCKET)
      .upload(fallbackPath, bytes, {
        contentType: "application/json",
        upsert: true,
      })
      .then(
        () => {},
        () => {}
      );
  }

  return companyName;
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (!caller.isHqAdmin && !caller.isDevSuperAdmin) {
      return apiFail("가입 승인·반려는 최고 관리자만 처리할 수 있습니다.", 403);
    }

    const body = await req.json();
    const action = String(body?.action || "").toUpperCase();
    const targetId = String(body?.instructor_id || "").trim();
    if (!targetId) return apiFail("대상 구성원 ID가 없습니다.");

    const supabaseAdmin = getSupabaseAdmin();
    const [{ data: inst }, { data: prof }] = await Promise.all([
      supabaseAdmin
        .from("instructor")
        .select(
          "instructor_id, name, phone, login_id, department, chat_position, tenant_id, status"
        )
        .eq("instructor_id", targetId)
        .maybeSingle(),
      supabaseAdmin
        .from("hq_member_profile")
        .select("*")
        .eq("instructor_id", targetId)
        .maybeSingle(),
    ]);

    if (!inst) return apiFail("가입 신청 정보를 찾을 수 없습니다.", 404);
    const instTid = inst.tenant_id ? String(inst.tenant_id) : "";
    if (!caller.hqTenantIds.has(instTid)) {
      return apiFail("타 워크스페이스 소속의 가입 신청은 처리할 수 없습니다.", 403);
    }

    if (inst.status !== "가입대기" && prof?.work_status !== "가입대기") {
      return apiFail("이미 처리된 가입 신청입니다.", 400);
    }

    const nowIso = new Date().toISOString();
    const memberName = String(inst.name || "구성원");
    const cleanPhone =
      cleanPhoneDigits(inst.phone) || cleanPhoneDigits(inst.login_id);
    const department = String(prof?.department || inst.department || "미지정");
    const jobTitle = String(prof?.job_title || inst.chat_position || "사원");
    const actorLabel = `${caller.name} (${caller.jobTitle})`;

    if (action === "APPROVE") {
      const today = kstTodayYmd();
      const prevExtra: HqProfileExtra =
        prof?.profile_extra &&
        typeof prof.profile_extra === "object" &&
        !Array.isArray(prof.profile_extra)
          ? { ...prof.profile_extra }
          : {};
      const prevLogs = Array.isArray(prevExtra.change_logs)
        ? prevExtra.change_logs.filter((l) => l?.kind !== "CREATE")
        : [];
      const nextExtra: HqProfileExtra = {
        ...prevExtra,
        hr_effective_date: today,
        signup_request: {
          requested_at: prevExtra.signup_request?.requested_at || nowIso,
          ...prevExtra.signup_request,
          approved_at: nowIso,
          approved_by: actorLabel,
        },
        change_logs: [
          ...prevLogs,
          {
            at: nowIso,
            actor_id: caller.userId,
            actor_name: actorLabel,
            summary: `${department} · ${jobTitle} 가입 승인 (입사 정보 생성)`,
            kind: "CREATE",
            effective_date: today,
            appointment_label: "신규 입사",
          },
        ],
      };

      const { error: instErr } = await supabaseAdmin
        .from("instructor")
        .update({ status: "재직" })
        .eq("instructor_id", targetId);
      if (instErr) return apiFail(`가입 승인 실패: ${instErr.message}`, 500);

      const profPayload: Record<string, any> = {
        instructor_id: targetId,
        tenant_id: caller.workspaceTenantId,
        work_status: "재직",
        hire_date: today,
        profile_extra: nextExtra,
        updated_at: nowIso,
      };
      let { error: profErr } = await supabaseAdmin
        .from("hq_member_profile")
        .upsert(profPayload, { onConflict: "instructor_id" });

      if (profErr && isMissingHqColumnError(profErr)) {
        const { tenant_id: _t, ...legacyProf } = profPayload;
        void _t;
        const retry = await supabaseAdmin
          .from("hq_member_profile")
          .upsert(legacyProf, { onConflict: "instructor_id" });
        profErr = retry.error;
      }

      if (profErr) {
        await supabaseAdmin
          .from("instructor")
          .update({ status: "가입대기" })
          .eq("instructor_id", targetId);
        return apiFail(`가입 승인 실패: ${profErr.message}`, 500);
      }

      const companyBrand = await ensureOrgNodeExists(
        supabaseAdmin,
        department,
        caller.workspaceTenantId,
        caller.isExternalHq
      ).catch(() => caller.workspaceTenantName || "기업 워크스페이스");

      let smsSent = false;
      let smsError = "";
      if (/^01\d{8,9}$/.test(cleanPhone)) {
        const loginUrl =
          process.env.NEXT_PUBLIC_HQ_BASE_URL || "https://hq.logicaclass.com";
        try {
          await sendHqSms(
            cleanPhone,
            `[${companyBrand}]\n${memberName}님, 임직원 가입이 승인되었습니다.\n가입하신 휴대폰 번호(로그인 ID)와 비밀번호로 로그인해 주세요.\n${loginUrl}`
          );
          smsSent = true;
        } catch (err) {
          smsError = err instanceof Error ? err.message : String(err);
        }
      } else {
        smsError = "유효한 휴대폰 번호가 없어 문자를 발송하지 않았습니다.";
      }

      appendHqAuditLog(supabaseAdmin, req, {
        activity_type: "권한 변경",
        user_id: caller.userId,
        user_name: caller.name,
        user_email: caller.email,
        department: caller.department,
        event_type: "수정",
        info_type: "인사정보",
        description: `본부 가입 승인: ${memberName} (${department} · ${jobTitle})${
          smsSent ? " — 승인 문자 발송" : ""
        }`,
        delegated: caller.isDelegatedHrAdmin,
      }).catch(() => {});

      return NextResponse.json({
        success: true,
        data: { instructor_id: targetId, smsSent, smsError },
      });
    }

    if (action === "REJECT") {
      const notify = Boolean(body?.notify_sms);
      const reason = String(body?.reason || "").trim();
      const companyBrand = caller.workspaceTenantName || "기업 워크스페이스";

      await supabaseAdmin
        .from("hq_member_profile")
        .delete()
        .eq("instructor_id", targetId);
      const { error: delInstErr } = await supabaseAdmin
        .from("instructor")
        .delete()
        .eq("instructor_id", targetId);
      if (delInstErr) return apiFail(`가입 반려 실패: ${delInstErr.message}`, 500);
      await supabaseAdmin.auth.admin.deleteUser(targetId).catch(() => {});

      let smsSent = false;
      if (notify && /^01\d{8,9}$/.test(cleanPhone)) {
        try {
          await sendHqSms(
            cleanPhone,
            `[${companyBrand}]\n${memberName}님의 임직원 가입 신청이 반려되었습니다.${
              reason ? `\n사유: ${reason}` : ""
            }\n문의: 경영지원팀`
          );
          smsSent = true;
        } catch {
          smsSent = false;
        }
      }

      appendHqAuditLog(supabaseAdmin, req, {
        activity_type: "권한 변경",
        user_id: caller.userId,
        user_name: caller.name,
        user_email: caller.email,
        department: caller.department,
        event_type: "삭제",
        info_type: "인사정보",
        description: `본부 가입 반려: ${memberName} (${department})${
          reason ? ` — ${reason}` : ""
        }`,
        delegated: caller.isDelegatedHrAdmin,
      }).catch(() => {});

      return NextResponse.json({ success: true, data: { smsSent } });
    }

    return apiFail("지원하지 않는 요청입니다.");
  } catch (e: unknown) {
    console.error("HQ signup-requests POST error:", e);
    return apiFail(e instanceof Error ? e.message : String(e), 500);
  }
}
