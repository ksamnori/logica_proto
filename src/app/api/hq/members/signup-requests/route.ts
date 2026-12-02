// src/app/api/hq/members/signup-requests/route.ts
// =============================================================================
// 본부 셀프 가입 신청(가입대기) 승인 · 반려 — 최고 관리자 전용
//  - APPROVE: 재직 전환(입사일=승인일) + 인사 이력 '정보 생성' 기록 + 승인 안내 문자 발송
//  - REJECT : 가입 신청 계정 삭제 (선택적으로 반려 안내 문자 발송)
// =============================================================================
import { NextRequest, NextResponse } from "next/server";
import { appendHqAuditLog } from "@/lib/hq/auditLogServer";
import {
  readCompanySettingsServer,
  SETTINGS_STORAGE_BUCKET,
  SETTINGS_STORAGE_FALLBACK_PATH,
} from "@/lib/hq/companySettingsServer";
import { DEFAULT_ORG_CHART_NODES } from "@/lib/hq/defaultCompanySettings";
import {
  cleanPhoneDigits,
  sendHqSms,
} from "@/lib/hq/hqSignupVerification";
import { apiFail, getSupabaseAdmin, requireHqCaller } from "@/lib/hq/serverAuth";
import type { HqProfileExtra } from "@/lib/hq/types";

export const runtime = "nodejs";

function kstTodayYmd(): string {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}

/** 가입 시 직접 입력한 조직명이 조직도에 없으면 승인 시점에 조직도(대표 하위)에 등록 */
async function ensureOrgNodeExists(
  supabaseAdmin: ReturnType<typeof getSupabaseAdmin>,
  department: string
) {
  if (!department || department === "미지정") return;
  const { settings, usingFallback } = await readCompanySettingsServer(supabaseAdmin);
  const curNodes =
    settings.extra_settings?.org_chart_nodes &&
    settings.extra_settings.org_chart_nodes.length > 0
      ? settings.extra_settings.org_chart_nodes
      : DEFAULT_ORG_CHART_NODES;
  if (curNodes.some((n) => n.name === department)) return;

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
  if (!usingFallback) {
    await supabaseAdmin
      .from("hq_company_settings")
      .update({ extra_settings: nextExtra, updated_at: new Date().toISOString() })
      .eq("setting_key", "MAIN");
  }
  const bytes = new TextEncoder().encode(
    JSON.stringify({ ...settings, extra_settings: nextExtra }, null, 2)
  );
  await supabaseAdmin.storage
    .from(SETTINGS_STORAGE_BUCKET)
    .upload(SETTINGS_STORAGE_FALLBACK_PATH, bytes, {
      contentType: "application/json",
      upsert: true,
    })
    .then(
      () => {},
      () => {}
    );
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
        .select("instructor_id, name, phone, login_id, department, chat_position, status")
        .eq("instructor_id", targetId)
        .maybeSingle(),
      supabaseAdmin
        .from("hq_member_profile")
        .select("*")
        .eq("instructor_id", targetId)
        .maybeSingle(),
    ]);

    if (!inst) return apiFail("가입 신청 정보를 찾을 수 없습니다.", 404);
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

      const { error: profErr } = await supabaseAdmin
        .from("hq_member_profile")
        .upsert(
          {
            instructor_id: targetId,
            work_status: "재직",
            hire_date: today,
            profile_extra: nextExtra,
            updated_at: nowIso,
          },
          { onConflict: "instructor_id" }
        );
      if (profErr) {
        await supabaseAdmin
          .from("instructor")
          .update({ status: "가입대기" })
          .eq("instructor_id", targetId);
        return apiFail(`가입 승인 실패: ${profErr.message}`, 500);
      }

      await ensureOrgNodeExists(supabaseAdmin, department).catch(() => {});

      let smsSent = false;
      let smsError = "";
      if (/^01\d{8,9}$/.test(cleanPhone)) {
        const loginUrl =
          process.env.NEXT_PUBLIC_HQ_BASE_URL || "https://hq.logicaclass.com";
        try {
          await sendHqSms(
            cleanPhone,
            `[천종현수학연구소 HQ]\n${memberName}님, 본부 임직원 가입이 승인되었습니다.\n가입하신 휴대폰 번호(로그인 ID)와 비밀번호로 로그인해 주세요.\n${loginUrl}`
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

      await supabaseAdmin.from("hq_member_profile").delete().eq("instructor_id", targetId);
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
            `[천종현수학연구소 HQ]\n${memberName}님의 본부 임직원 가입 신청이 반려되었습니다.${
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
        description: `본부 가입 반려: ${memberName} (${department})${reason ? ` — ${reason}` : ""}`,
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
