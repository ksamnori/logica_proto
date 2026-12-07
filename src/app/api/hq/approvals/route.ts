// src/app/api/hq/approvals/route.ts
import { NextRequest, NextResponse } from "next/server";
import { SupabaseClient } from "@supabase/supabase-js";
import { LEAVE_TYPES } from "@/lib/hq/constants";
import {
  notifySlackIfEnabled,
  removeApprovalDocFromGoogleCalendar,
  syncApprovalDocToGoogleCalendar,
} from "@/lib/hq/integrationServer";
import { sendWorkflowResultEmail } from "@/lib/hq/emailNotificationServer";
import { sendHqPushToMembers } from "@/lib/hq/pushNotificationServer";
import {
  isNonPositionSystemLabel,
  resolveMemberDisplayPosition,
} from "@/lib/hq/orgTreeHelper";
import {
  isAnnualDeductibleLeaveType,
  resolveAnnualLeaveConfirmedState,
} from "@/lib/hq/leaveBalanceEngine";
import {
  patchRecognizedWorkSchedulesAtomic,
  readLeavesLedgerServer,
} from "@/lib/hq/leavesLedgerServer";
import {
  buildDeletedScheduleMarker,
  syncAttendanceRowForNonPastSchedule,
} from "@/lib/hq/attendanceScheduleSync";
import {
  apiFail,
  getSupabaseAdmin,
  isMissingHqTableError,
  requireHqCaller,
} from "@/lib/hq/serverAuth";
import {
  belongsToHqWorkspace,
  getActiveHqWorkspaceTenantId,
  isMissingTenantIdColumnError,
  PRIMARY_HQ_TENANT_ID,
  applyHqTenantFilter,
  selectHqRowsByTenant,
} from "@/lib/hq/tenantScopeServer";
import type {
  HqApprovalDoc,
  HqApprovalDocType,
  HqApprovalStep,
  HqCcNotifyMode,
  HqWorkflowDocMeta,
  HqWorkflowNotificationItem,
} from "@/lib/hq/types";
import {
  appendWorkflowNotificationsServer,
  mutateWorkflowMetaPayload,
  readWorkflowMetaPayload,
} from "@/lib/hq/workflowStorageServer";

export const runtime = "nodejs";

function generateDocNo(prefix: string): string {
  const now = new Date();
  const ym = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}`;
  const rand = String(Math.floor(1000 + Math.random() * 9000));
  const sec = String(now.getSeconds()).padStart(2, "0");
  return `${prefix}-${ym}-${sec}${rand}`;
}

function makeNotifId(): string {
  return `wfntf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

async function resolveCcRecipientsWithModes(
  supabaseAdmin: SupabaseClient,
  hqTenantIds: Set<string>,
  docMeta?: HqWorkflowDocMeta | null
): Promise<{ memberId: string; mode: HqCcNotifyMode }[]> {
  if (!docMeta) return [];
  const rawIds = Array.isArray(docMeta.cc_member_ids)
    ? docMeta.cc_member_ids.map(String).filter(Boolean)
    : [];
  const rawNames = Array.isArray(docMeta.cc_member_names)
    ? docMeta.cc_member_names.map((n) => String(n || "").trim()).filter(Boolean)
    : [];
  const modesMap = docMeta.cc_notify_modes || {};

  const { data: instRows } = await supabaseAdmin
    .from("instructor")
    .select("instructor_id, name, status, tenant_id")
    .neq("status", "퇴직")
    .neq("status", "퇴사");

  const byId = new Map<string, string>();
  const byName = new Map<string, string>();
  (instRows || []).forEach((r: any) => {
    const tid = r.tenant_id ? String(r.tenant_id) : "";
    if (!hqTenantIds.has(tid)) return;
    const id = String(r.instructor_id || "");
    const nm = String(r.name || "").trim();
    if (id) byId.set(id, nm);
    if (id && nm && !byName.has(nm)) byName.set(nm, id);
  });

  const resolved = new Map<string, HqCcNotifyMode>();
  rawIds.forEach((id) => {
    if (!byId.has(id)) return;
    const nm = byId.get(id) || "";
    const mode =
      modesMap[id] ||
      (nm ? modesMap[`name:${nm}`] : undefined) ||
      ("BOTH" as HqCcNotifyMode);
    resolved.set(id, mode);
  });

  rawNames.forEach((nm) => {
    const matchedId = byName.get(nm);
    if (!matchedId || resolved.has(matchedId)) return;
    const mode =
      modesMap[matchedId] ||
      modesMap[`name:${nm}`] ||
      ("BOTH" as HqCcNotifyMode);
    resolved.set(matchedId, mode);
  });

  return Array.from(resolved.entries()).map(([memberId, mode]) => ({
    memberId,
    mode,
  }));
}

async function applyPostApprovalSideEffects(
  supabaseAdmin: SupabaseClient,
  doc: any,
  approverName: string
) {
  const nowIso = new Date().toISOString();

  // 1) 휴가·연차 신청서(LEAVE) 최종 승인 → 연차 차감 대상(연차·반차·시간차)만 차감 반영
  if (doc.doc_type === "LEAVE" && Number(doc.leave_days) > 0) {
    const leaveLabel = String(doc.leave_type || "");
    const leaveMeta = LEAVE_TYPES.find((lt) => lt.label === leaveLabel);
    const shouldDeduct = leaveMeta
      ? leaveMeta.deductAnnual
      : leaveLabel.includes("연차") ||
        leaveLabel.includes("반차") ||
        leaveLabel.includes("시간차");
    if (shouldDeduct) {
      const { data: prof } = await supabaseAdmin
        .from("hq_member_profile")
        .select("annual_leave_used")
        .eq("instructor_id", doc.drafter_id)
        .maybeSingle();

      const prevUsed = Number(prof?.annual_leave_used ?? 0);
      const nextUsed = Number((prevUsed + Number(doc.leave_days)).toFixed(4));
      await supabaseAdmin
        .from("hq_member_profile")
        .upsert(
          {
            instructor_id: doc.drafter_id,
            annual_leave_used: nextUsed,
            updated_at: nowIso,
          },
          { onConflict: "instructor_id" }
        );
    }

    // 1-B) 근태 기록표(hq_attendance)에 승인된 휴가/반차 일정 자동 등록
    try {
      const startStr = String(doc.effective_date || nowIso.slice(0, 10));
      const endStr = String(doc.end_date || startStr);
      const startDt = new Date(`${startStr}T00:00:00`);
      const endDt = new Date(`${endStr}T00:00:00`);
      const isHalf =
        leaveLabel.includes("반차") || leaveLabel.includes("시간차");
      const attendanceRows: Record<string, any>[] = [];

      if (!Number.isNaN(startDt.getTime()) && !Number.isNaN(endDt.getTime())) {
        const cursor = new Date(startDt);
        let guard = 0;
        while (cursor <= endDt && guard < 130) {
          const dow = cursor.getDay();
          if (dow !== 0 && dow !== 6) {
            const y = cursor.getFullYear();
            const m = String(cursor.getMonth() + 1).padStart(2, "0");
            const d = String(cursor.getDate()).padStart(2, "0");
            attendanceRows.push({
              instructor_id: doc.drafter_id,
              member_name: doc.drafter_name,
              department: doc.drafter_dept || "미지정",
              work_date: `${y}-${m}-${d}`,
              work_mode: "LEAVE",
              status: isHalf ? "HALF_LEAVE" : "LEAVE",
              worked_minutes: isHalf ? 240 : 0,
              overtime_minutes: 0,
              location_note: doc.leave_type || "연차휴가",
              memo: `[워크플로우 ${doc.doc_no}] ${doc.title}`,
              approval_id: doc.approval_id,
              updated_at: nowIso,
            });
          }
          cursor.setDate(cursor.getDate() + 1);
          guard += 1;
        }
      }

      if (attendanceRows.length > 0) {
        const effTid =
          doc.tenant_id || getActiveHqWorkspaceTenantId() || PRIMARY_HQ_TENANT_ID;
        const rowsWithTid = attendanceRows.map((r) => ({
          ...r,
          tenant_id: effTid,
        }));
        const attUp = await supabaseAdmin
          .from("hq_attendance")
          .upsert(rowsWithTid, { onConflict: "instructor_id,work_date" });
        if (attUp.error && isMissingTenantIdColumnError(attUp.error)) {
          await supabaseAdmin
            .from("hq_attendance")
            .upsert(attendanceRows, { onConflict: "instructor_id,work_date" });
        }
      }
    } catch {
      // hq_attendance 미생성 상태에서도 기존 휴가 결재 승인이 중단되지 않도록 보호
    }
  }

  // 2) 지출결의서(EXPENSE) 최종 승인 → 비용관리 장부(hq_expense) 자동 등록
  if (doc.doc_type === "EXPENSE" && Number(doc.amount) > 0) {
    const isCorpCard = String(doc.payment_method || "").includes("법인카드");
    const effTid =
      doc.tenant_id || getActiveHqWorkspaceTenantId() || PRIMARY_HQ_TENANT_ID;
    const expRow: Record<string, any> = {
      tenant_id: effTid,
      expense_no: generateDocNo("EXP"),
      source_type: "APPROVAL",
      approval_id: doc.approval_id,
      requester_id: doc.drafter_id,
      requester_name: doc.drafter_name,
      department: doc.drafter_dept || "미지정",
      expense_date: doc.effective_date || nowIso.slice(0, 10),
      category: doc.expense_category || "기타",
      payment_method: doc.payment_method || "법인카드",
      merchant_name: doc.merchant_name || doc.title,
      amount: Number(doc.amount),
      tax_amount: Math.round(Number(doc.amount) / 11),
      card_last4: doc.card_last4 || null,
      description: `[워크플로우 ${doc.doc_no}] ${doc.title}${doc.content ? ` — ${doc.content}` : ""}`,
      receipt_url: doc.receipt_url || null,
      settlement_status: isCorpCard ? "정산완료" : "정산대기",
      settled_by: isCorpCard ? `${approverName} (승인)` : null,
      settled_at: isCorpCard ? nowIso : null,
      updated_at: nowIso,
    };
    const expUp = await supabaseAdmin
      .from("hq_expense")
      .upsert(expRow, { onConflict: "approval_id" });
    if (expUp.error && isMissingTenantIdColumnError(expUp.error)) {
      const { tenant_id: _t, ...legacyExp } = expRow;
      void _t;
      await supabaseAdmin
        .from("hq_expense")
        .upsert(legacyExp, { onConflict: "approval_id" });
    }
  }

  // 2-B) 인정 근무 등록·수정 승인 문서(work_edit_payload) 최종 승인 → hq_attendance에 즉시 반영
  try {
    const wfStore = await readWorkflowMetaPayload(supabaseAdmin);
    const docMeta = wfStore.docMetaById?.[String(doc.approval_id)];
    const wp = docMeta?.work_edit_payload;
    if (wp && wp.target_member_id && wp.work_date) {
      const schedKey = `${wp.target_member_id}__${wp.work_date}`;
      const kstTodayStr = new Date(Date.now() + 9 * 3600 * 1000)
        .toISOString()
        .slice(0, 10);
      const isNonPastWorkDate = wp.work_date >= kstTodayStr;
      if (wp.action_mode === "DELETE") {
        if (isNonPastWorkDate) {
          // 오늘: 실제 출근 기록 보존 / 다가올 날짜: 잘못된 행만 정리
          await syncAttendanceRowForNonPastSchedule(supabaseAdmin, {
            instructorId: wp.target_member_id,
            workDate: wp.work_date,
            todayStr: kstTodayStr,
            nowIso,
            mode: "DELETE",
          });
        } else if (wp.attendance_id) {
          await supabaseAdmin
            .from("hq_attendance")
            .delete()
            .eq("attendance_id", wp.attendance_id);
        } else {
          await supabaseAdmin
            .from("hq_attendance")
            .delete()
            .eq("instructor_id", wp.target_member_id)
            .eq("work_date", wp.work_date);
        }
        try {
          // 빈 일정 마커로 남겨 기본(예정) 일정이 다시 생기지 않도록 함
          await patchRecognizedWorkSchedulesAtomic(supabaseAdmin, {
            setEntries: {
              [schedKey]: buildDeletedScheduleMarker(
                wp.target_member_id,
                wp.work_date,
                nowIso
              ),
            },
          });
        } catch {
          // ignore
        }
      } else {
        const toHm = (mins: number) => {
          const c = ((Math.round(mins) % 1440) + 1440) % 1440;
          return `${String(Math.floor(c / 60)).padStart(2, "0")}:${String(
            c % 60
          ).padStart(2, "0")}`;
        };
        const inHm = toHm(wp.after.in_minutes);
        const outHm = toHm(wp.after.out_minutes);
        const [wy, wm, wd] = wp.work_date.split("-").map(Number);
        const nextDayYmd = new Date(
          Date.UTC(wy, (wm || 1) - 1, (wd || 1) + 1)
        )
          .toISOString()
          .slice(0, 10);
        const outDate = outHm < inHm ? nextDayYmd : wp.work_date;

        const approvedRow = {
          instructor_id: wp.target_member_id,
          member_name: wp.target_member_name,
          department: wp.department || "미지정",
          work_date: wp.work_date,
          work_mode: wp.after.work_mode || "OFFICE",
          status: "DONE",
          check_in_at: `${wp.work_date}T${inHm}:00+09:00`,
          check_out_at: `${outDate}T${outHm}:00+09:00`,
          break_minutes: wp.after.break_minutes,
          worked_minutes: wp.after.worked_minutes,
          overtime_minutes: wp.after.overtime_minutes,
          location_note: wp.after.location_note || "본사 편집·연구실",
          memo:
            wp.after.memo ||
            `[승인 완료: ${doc.doc_no}] ${wp.reason_note || wp.triggered_reasons.join(", ")}`,
          approval_id: doc.approval_id,
          updated_at: nowIso,
        };

        if (isNonPastWorkDate) {
          // 오늘·다가올 날짜 승인은 일정만 확정하고 퇴근 완료 처리하지 않음
          await syncAttendanceRowForNonPastSchedule(supabaseAdmin, {
            instructorId: wp.target_member_id,
            workDate: wp.work_date,
            todayStr: kstTodayStr,
            nowIso,
            mode: "UPSERT",
            proposedRow: approvedRow,
          });
        } else {
          await supabaseAdmin
            .from("hq_attendance")
            .upsert(approvedRow, { onConflict: "instructor_id,work_date" });
        }

        try {
          const nextSegments =
            Array.isArray(wp.after.segments) && wp.after.segments.length > 0
              ? wp.after.segments
              : [
                  {
                    id: "seg-approved-1",
                    work_mode: wp.after.work_mode || "OFFICE",
                    policy_name: wp.after.policy_name || "근무",
                    in_minutes: wp.after.in_minutes,
                    out_minutes: wp.after.out_minutes,
                    location_note: wp.after.location_note,
                    memo: wp.after.memo,
                  },
                ];
          const nextBreaks = (wp.after.breaks || []).map((b, idx) => ({
            id: `brk-approved-${idx}`,
            start_minutes: b.start_minutes,
            end_minutes: b.end_minutes,
          }));
          await patchRecognizedWorkSchedulesAtomic(supabaseAdmin, {
            setEntries: {
              [schedKey]: {
                key: schedKey,
                instructor_id: wp.target_member_id,
                work_date: wp.work_date,
                segments: nextSegments,
                breaks: nextBreaks,
                updated_at: nowIso,
              },
            },
          });
        } catch {
          // ignore
        }
      }
    }
  } catch {
    // 인정 근무 승인 후처리 중 예외가 결재 완료 자체를 막지 않도록 안전 처리
  }

  // 3) 외부 서비스 연동: Google Calendar 자동 일정 등록 & Slack 알림 (비동기 안전 처리)
  syncApprovalDocToGoogleCalendar(supabaseAdmin, doc).catch(() => {});
  notifySlackIfEnabled(
    supabaseAdmin,
    doc.doc_type === "LEAVE" ? "LEAVE" : "APPROVAL",
    `📌 *[워크플로우 승인완료]* ${doc.drafter_name}(${doc.drafter_dept || "본부"}) — ${doc.title} (${doc.effective_date || ""}${doc.end_date && doc.end_date !== doc.effective_date ? ` ~ ${doc.end_date}` : ""})`
  ).catch(() => {});
}

async function rollbackApprovalDocSideEffects(
  supabaseAdmin: SupabaseClient,
  doc: any,
  workspaceTenantId?: string | null
) {
  if (!doc) return;
  const nowIso = new Date().toISOString();

  // 1) 이미 승인되었던 휴가 문서가 취소·삭제되는 경우 연차 사용량 및 근태 휴가 행 복원
  if (doc.doc_type === "LEAVE") {
    if (doc.status === "APPROVED" && Number(doc.leave_days) > 0) {
      const leaveLabel = String(doc.leave_type || "");
      const leaveMeta = LEAVE_TYPES.find((lt) => lt.label === leaveLabel);
      const shouldDeduct = leaveMeta
        ? leaveMeta.deductAnnual
        : leaveLabel.includes("연차") ||
          leaveLabel.includes("반차") ||
          leaveLabel.includes("시간차");
      if (shouldDeduct && doc.drafter_id) {
        const { data: prof } = await supabaseAdmin
          .from("hq_member_profile")
          .select("annual_leave_used")
          .eq("instructor_id", doc.drafter_id)
          .maybeSingle();
        if (prof) {
          const prevUsed = Number(prof.annual_leave_used ?? 0);
          const nextUsed = Math.max(
            0,
            Number((prevUsed - Number(doc.leave_days)).toFixed(4))
          );
          await supabaseAdmin
            .from("hq_member_profile")
            .update({ annual_leave_used: nextUsed, updated_at: nowIso })
            .eq("instructor_id", doc.drafter_id);
        }
      }
    }

    try {
      await supabaseAdmin
        .from("hq_attendance")
        .delete()
        .eq("approval_id", doc.approval_id)
        .eq("work_mode", "LEAVE");
    } catch {
      // ignore
    }
  }

  // 2) Google Calendar에 등록되어 있던 휴가·외근 일정 즉시 삭제
  await removeApprovalDocFromGoogleCalendar(
    supabaseAdmin,
    doc,
    false,
    workspaceTenantId
  ).catch(() => 0);
}

export async function GET(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;

    const targetApprovalId = (req.nextUrl.searchParams.get("id") || "").trim();

    if (caller.schemaMissing) {
      return NextResponse.json({
        success: true,
        schemaMissing: true,
        data: targetApprovalId
          ? { doc: null }
          : {
              docs: [],
              myPendingCount: 0,
              meId: caller.userId,
              canViewCompanyArchive: false,
              canDeleteCompanyDoc: false,
            },
      });
    }

    if (
      targetApprovalId &&
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        targetApprovalId
      )
    ) {
      return apiFail("유효하지 않은 문서 ID입니다.", 400);
    }

    const supabaseAdmin = getSupabaseAdmin();
    const tid = caller.workspaceTenantId;
    const [docRes, stepRes, profRes, metaPayload] = await Promise.all([
      selectHqRowsByTenant(
        supabaseAdmin,
        tid,
        (withTid) => {
          let q = targetApprovalId
            ? supabaseAdmin
                .from("hq_approval_doc")
                .select("*")
                .eq("approval_id", targetApprovalId)
            : supabaseAdmin
                .from("hq_approval_doc")
                .select("*")
                .order("submitted_at", { ascending: false })
                .limit(1000);
          if (withTid) q = applyHqTenantFilter(q, tid);
          return q;
        },
        ["drafter_id"]
      ),
      targetApprovalId
        ? supabaseAdmin
            .from("hq_approval_step")
            .select("*")
            .eq("approval_id", targetApprovalId)
            .order("step_order", { ascending: true })
        : supabaseAdmin
            .from("hq_approval_step")
            .select("*")
            .order("step_order", { ascending: true }),
      supabaseAdmin
        .from("hq_member_profile")
        .select(
          "instructor_id, department, rank_code, job_title, is_dept_head, profile_extra"
        ),
      readWorkflowMetaPayload(supabaseAdmin),
    ]);

    if (docRes.error) {
      if (isMissingHqTableError(docRes.error)) {
        return NextResponse.json({
          success: true,
          schemaMissing: true,
          data: targetApprovalId
            ? { doc: null }
            : {
                docs: [],
                myPendingCount: 0,
                meId: caller.userId,
                canViewCompanyArchive: false,
                canDeleteCompanyDoc: false,
              },
        });
      }
      return apiFail(docRes.error.message, 500);
    }
    if (stepRes.error) return apiFail(stepRes.error.message, 500);

    const profById = new Map<string, any>();
    (profRes.data || []).forEach((p: any) => {
      profById.set(String(p.instructor_id), p);
    });

    const stepsByDoc = new Map<string, HqApprovalStep[]>();
    (stepRes.data || []).forEach((s: any) => {
      const key = String(s.approval_id);
      const approverId = String(s.approver_id);
      const liveProf = profById.get(approverId);
      const rawDept = String(
        s.approver_dept || liveProf?.department || ""
      ).trim();
      const resolvedDept = rawDept === "미지정" ? "" : rawDept;
      const resolvedTitle = liveProf
        ? resolveMemberDisplayPosition(liveProf)
        : !isNonPositionSystemLabel(s.approver_title)
          ? String(s.approver_title).trim()
          : "";
      const list = stepsByDoc.get(key) || [];
      list.push({
        step_id: s.step_id,
        approval_id: key,
        step_order: Number(s.step_order),
        step_role: s.step_role,
        approver_id: approverId,
        approver_name: s.approver_name,
        approver_dept: resolvedDept,
        approver_rank: s.approver_rank || "",
        approver_title: resolvedTitle,
        status: s.status,
        comment: s.comment || null,
        acted_at: s.acted_at || null,
      });
      stepsByDoc.set(key, list);
    });

    // 자동 진행(D+N) 기한 도래 승인 단계 자동 승인 처리
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    for (const d of docRes.data || []) {
      if (d.status !== "PENDING" && d.status !== "IN_PROGRESS") continue;
      const idStr = String(d.approval_id);
      const docMeta = metaPayload.docMetaById[idStr];
      const autoMap = docMeta?.step_auto_proceed;
      if (!autoMap || typeof autoMap !== "object") continue;

      const docSteps = stepsByDoc.get(idStr) || [];
      let curOrder = Number(d.current_step_order || 1);
      const totalSteps = Number(d.total_steps || docSteps.length || 1);
      let safety = 0;

      while (safety < 10) {
        safety += 1;
        const rule = autoMap[String(curOrder)];
        if (!rule?.enabled) break;
        const curStep = docSteps.find((s) => s.step_order === curOrder);
        if (!curStep || curStep.status !== "CURRENT") break;

        const prevStep =
          curOrder > 1
            ? docSteps.find((s) => s.step_order === curOrder - 1)
            : null;
        const baseTimeStr = prevStep?.acted_at || d.submitted_at;
        const baseMs = baseTimeStr ? new Date(baseTimeStr).getTime() : NaN;
        const waitDays = Math.max(1, Number(rule.days || 1));
        if (Number.isNaN(baseMs) || nowMs < baseMs + waitDays * 86400_000) {
          break;
        }

        const autoComment = `자동 진행 설정(D+${waitDays})에 의해 자동 승인됨`;
        curStep.status = "APPROVED";
        curStep.comment = autoComment;
        curStep.acted_at = nowIso;

        if (curStep.step_id) {
          await supabaseAdmin
            .from("hq_approval_step")
            .update({
              status: "APPROVED",
              comment: autoComment,
              acted_at: nowIso,
            })
            .eq("step_id", curStep.step_id);
        }

        if (curOrder >= totalSteps) {
          d.status = "APPROVED";
          d.completed_at = nowIso;
          d.updated_at = nowIso;
          await supabaseAdmin
            .from("hq_approval_doc")
            .update({
              status: "APPROVED",
              completed_at: nowIso,
              updated_at: nowIso,
            })
            .eq("approval_id", idStr);
          await applyPostApprovalSideEffects(
            supabaseAdmin,
            d,
            `${curStep.approver_name} (자동 진행)`
          );
          void sendWorkflowResultEmail(supabaseAdmin, {
            outcome: "APPROVED",
            doc: d,
            steps: docSteps,
            docMeta: docMeta || null,
            actorName: `${curStep.approver_name} (자동 진행)`,
            actorTitle: curStep.approver_title || "",
            comment: autoComment,
            tenantId: caller.workspaceTenantId,
          });
          break;
        } else {
          const nextOrder = curOrder + 1;
          const nextStep = docSteps.find((s) => s.step_order === nextOrder);
          if (nextStep) {
            nextStep.status = "CURRENT";
            if (nextStep.step_id) {
              await supabaseAdmin
                .from("hq_approval_step")
                .update({ status: "CURRENT" })
                .eq("step_id", nextStep.step_id);
            }
          }
          d.status = "IN_PROGRESS";
          d.current_step_order = nextOrder;
          d.updated_at = nowIso;
          await supabaseAdmin
            .from("hq_approval_doc")
            .update({
              status: "IN_PROGRESS",
              current_step_order: nextOrder,
              updated_at: nowIso,
            })
            .eq("approval_id", idStr);
          curOrder = nextOrder;
        }
      }
    }

    const allDocs: HqApprovalDoc[] = (docRes.data || []).map((d: any) => {
      const idStr = String(d.approval_id);
      return {
        approval_id: idStr,
        doc_no: d.doc_no,
        doc_type: d.doc_type,
        title: d.title,
        content: d.content || "",
        drafter_id: String(d.drafter_id),
        drafter_name: d.drafter_name,
        drafter_dept:
          String(
            d.drafter_dept || profById.get(String(d.drafter_id))?.department || ""
          ).trim() === "미지정"
            ? ""
            : String(
                d.drafter_dept ||
                  profById.get(String(d.drafter_id))?.department ||
                  ""
              ).trim(),
        drafter_rank: d.drafter_rank || "STAFF",
        drafter_title: profById.has(String(d.drafter_id))
          ? resolveMemberDisplayPosition(profById.get(String(d.drafter_id)))
          : !isNonPositionSystemLabel(d.drafter_title)
            ? String(d.drafter_title).trim()
            : "",
        status: d.status,
        current_step_order: Number(d.current_step_order || 1),
        total_steps: Number(d.total_steps || 1),
        is_auto_delegated: Boolean(d.is_auto_delegated),
        amount: Number(d.amount || 0),
        effective_date: d.effective_date || null,
        end_date: d.end_date || null,
        leave_type: d.leave_type || null,
        leave_days: Number(d.leave_days || 0),
        handover_name: d.handover_name || null,
        expense_category: d.expense_category || null,
        payment_method: d.payment_method || null,
        merchant_name: d.merchant_name || null,
        card_last4: d.card_last4 || null,
        receipt_url: d.receipt_url || null,
        items_json: Array.isArray(d.items_json) ? d.items_json : [],
        urgent: Boolean(d.urgent),
        submitted_at: d.submitted_at,
        completed_at: d.completed_at || null,
        updated_at: d.updated_at,
        steps: stepsByDoc.get(idStr) || [],
        workflow_meta: metaPayload.docMetaById[idStr] || null,
      };
    });

    const canViewFullCompanyArchive =
      caller.isDevSuperAdmin ||
      caller.isHqAdmin ||
      caller.isHrManager ||
      caller.rankLevel >= 4;
    const canViewDeptCompanyArchive = caller.rankLevel === 3;
    const canViewCompanyArchive =
      canViewFullCompanyArchive || canViewDeptCompanyArchive;
    const canDeleteCompanyDoc =
      caller.isDevSuperAdmin ||
      caller.isHqAdmin ||
      caller.isHrManager ||
      caller.rankLevel >= 5;

    const visibleDocs = allDocs.filter((doc) => {
      if (canViewFullCompanyArchive) return true;
      if (doc.drafter_id === caller.userId) return true;
      if (doc.steps.some((s) => s.approver_id === caller.userId)) return true;
      const ccIds = doc.workflow_meta?.cc_member_ids || [];
      const ccNames = doc.workflow_meta?.cc_member_names || [];
      if (ccIds.includes(caller.userId) || ccNames.includes(caller.name)) {
        return true;
      }
      if (canViewDeptCompanyArchive && doc.drafter_dept === caller.department) {
        return true;
      }
      return false;
    });

    if (targetApprovalId) {
      if (allDocs.length === 0) {
        return apiFail("연결된 품의 문서를 찾을 수 없습니다.", 404);
      }
      if (visibleDocs.length === 0) {
        return apiFail("해당 품의 문서의 열람 권한이 없습니다.", 403);
      }
      return NextResponse.json({
        success: true,
        schemaMissing: false,
        data: { doc: visibleDocs[0] },
      });
    }

    const myPendingCount = visibleDocs.filter((doc) => {
      if (doc.status !== "PENDING" && doc.status !== "IN_PROGRESS") return false;
      const cur = doc.steps.find((s) => s.step_order === doc.current_step_order);
      return cur && cur.approver_id === caller.userId && cur.status === "CURRENT";
    }).length;

    const myNotifications = Array.isArray(
      metaPayload.notificationsByUser?.[caller.userId]
    )
      ? metaPayload.notificationsByUser[caller.userId]
      : [];
    const unreadNotificationCount = myNotifications.filter(
      (n) => !n.read_at
    ).length;

    return NextResponse.json({
      success: true,
      schemaMissing: false,
      data: {
        meId: caller.userId,
        rankLevel: caller.rankLevel,
        isHrManager: caller.isHrManager,
        canViewCompanyArchive,
        canDeleteCompanyDoc,
        myPendingCount,
        notifications: myNotifications,
        unreadNotificationCount,
        docs: visibleDocs,
      },
    });
  } catch (e: any) {
    console.error("HQ approvals GET error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function POST(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (caller.schemaMissing) {
      return apiFail("먼저 본부 전용 DB 테이블(hq_schema.sql)을 생성해 주세요.", 400);
    }

    const body = await req.json();
    const docType = String(body?.doc_type || "GENERAL") as HqApprovalDocType;
    const title = String(body?.title || "").trim();
    if (!["GENERAL", "LEAVE", "PURCHASE", "EXPENSE"].includes(docType)) {
      return apiFail("유효하지 않은 결재 양식입니다.");
    }
    if (!title) {
      return apiFail("문서 제목을 입력해주세요.");
    }

    const rawSteps = Array.isArray(body?.steps) ? body.steps : [];
    const allowZeroSteps = Boolean(body?.allow_zero_steps);
    const instantComplete =
      rawSteps.length === 0 && (allowZeroSteps || caller.rankLevel >= 5);

    if (!instantComplete && rawSteps.length === 0) {
      return apiFail("최소 1명 이상의 승인자를 지정해야 합니다.");
    }

    const supabaseAdmin = getSupabaseAdmin();

    // 연차 차감형 휴가(연차·반차·반반차·시간차) 신청 시 인사관리자의 연차 확정 여부 서버 검증
    if (docType === "LEAVE" && isAnnualDeductibleLeaveType(body?.leave_type)) {
      const [{ data: drafterProf }, leavesLedger] = await Promise.all([
        supabaseAdmin
          .from("hq_member_profile")
          .select("rank_code, profile_extra")
          .eq("instructor_id", caller.userId)
          .maybeSingle(),
        readLeavesLedgerServer(supabaseAdmin),
      ]);
      const hasLedgerAdjustment =
        (leavesLedger.adjustments || []).some(
          (a) => String(a.member_id) === caller.userId
        ) ||
        (leavesLedger.uploadedMonthly || []).some(
          (u) => String(u.member_id) === caller.userId
        );
      const isLeaveConfirmed = resolveAnnualLeaveConfirmedState({
        profileExtra:
          drafterProf?.profile_extra &&
          typeof drafterProf.profile_extra === "object"
            ? drafterProf.profile_extra
            : null,
        rankCode: drafterProf?.rank_code || caller.rankCode,
        hasLedgerAdjustment,
      });

      if (!isLeaveConfirmed) {
        return apiFail(
          "아직 인사관리자의 연차 정보 확정이 완료되지 않아 연차를 신청할 수 없습니다. 입사일 기준 기존 사용 연차 반영 및 확정이 완료된 후 신청해 주세요.",
          403
        );
      }
    }

    const nowIso = new Date().toISOString();
    const docNo = generateDocNo("APR");

    // 프리셋(더미) 구성원(예: preset:천종현)이 승인자에 포함된 경우 FK(uuid) 안전 매핑 (이름·직함은 그대로 보존!)
    const uuidRegex =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const hasNonUuidStep = rawSteps.some(
      (s: any) => !uuidRegex.test(String(s?.approver_id || "").trim())
    );
    let instByName = new Map<string, string>();
    let fallbackApproverUuid = caller.userId;

    if (hasNonUuidStep) {
      const { data: instRows } = await supabaseAdmin
        .from("instructor")
        .select("instructor_id, name, position, role, status, tenant_id")
        .neq("status", "퇴사")
        .neq("status", "퇴직");

      const hqCandidates = (instRows || []).filter((r: any) => {
        const tid = r.tenant_id ? String(r.tenant_id) : "";
        return caller.hqTenantIds.has(tid);
      });
      const pool = hqCandidates;
      pool.forEach((r: any) => {
        if (r?.name && r?.instructor_id) {
          instByName.set(String(r.name).trim(), String(r.instructor_id));
        }
      });

      const nonSelfExec = pool.find(
        (r: any) =>
          String(r.instructor_id) !== caller.userId &&
          /대표|원장|본부장|이사/.test(String(r.position || ""))
      );
      const nonSelfAny = pool.find(
        (r: any) => String(r.instructor_id) !== caller.userId
      );
      fallbackApproverUuid = String(
        nonSelfExec?.instructor_id ||
          nonSelfAny?.instructor_id ||
          caller.userId
      );
    }

    const resolveValidApproverUuid = (s: any): string => {
      const rawId = String(s?.approver_id || "").trim();
      if (uuidRegex.test(rawId)) return rawId;
      const byName = instByName.get(String(s?.approver_name || "").trim());
      return byName || fallbackApproverUuid;
    };

    const docPayload: Record<string, any> = {
      tenant_id: caller.workspaceTenantId,
      doc_no: docNo,
      doc_type: docType,
      title,
      content: String(body?.content || "").trim(),
      drafter_id: caller.userId,
      drafter_name: caller.name,
      drafter_dept: caller.department,
      drafter_rank: caller.rankCode,
      drafter_title: caller.jobTitle,
      status: instantComplete ? "APPROVED" : "PENDING",
      current_step_order: 1,
      total_steps: instantComplete ? 1 : rawSteps.length,
      is_auto_delegated: Boolean(body?.is_auto_delegated),
      amount: Math.max(0, Math.round(Number(body?.amount || 0))),
      effective_date: body?.effective_date || null,
      end_date: body?.end_date || null,
      leave_type: body?.leave_type || null,
      leave_days: Number(body?.leave_days || 0),
      handover_name: body?.handover_name || null,
      expense_category: body?.expense_category || null,
      payment_method: body?.payment_method || null,
      merchant_name: body?.merchant_name || null,
      card_last4: body?.card_last4 || null,
      receipt_url: body?.receipt_url || null,
      items_json: Array.isArray(body?.items_json) ? body.items_json : [],
      urgent: Boolean(body?.urgent),
      submitted_at: nowIso,
      completed_at: instantComplete ? nowIso : null,
      updated_at: nowIso,
    };

    let { data: createdDoc, error: docErr } = await supabaseAdmin
      .from("hq_approval_doc")
      .insert(docPayload)
      .select("*")
      .single();

    if (docErr && isMissingTenantIdColumnError(docErr)) {
      const { tenant_id: _t, ...legacyDoc } = docPayload;
      void _t;
      const retry = await supabaseAdmin
        .from("hq_approval_doc")
        .insert(legacyDoc)
        .select("*")
        .single();
      createdDoc = retry.data;
      docErr = retry.error;
    }

    if (docErr || !createdDoc) {
      return apiFail(`워크플로우 문서 작성 실패: ${docErr?.message || ""}`, 500);
    }

    const stepRows = instantComplete
      ? [
          {
            approval_id: createdDoc.approval_id,
            step_order: 1,
            step_role: "FINAL_APPROVER",
            approver_id: caller.userId,
            approver_name: caller.name,
            approver_dept: caller.department,
            approver_rank: caller.rankCode,
            approver_title: caller.jobTitle,
            status: "APPROVED",
            comment: "승인 단계 없음 (작성 즉시 완료)",
            acted_at: nowIso,
          },
        ]
      : rawSteps.map((s: any, idx: number) => ({
          approval_id: createdDoc.approval_id,
          step_order: idx + 1,
          step_role:
            s.step_role || (idx + 1 === rawSteps.length ? "FINAL_APPROVER" : "REVIEWER"),
          approver_id: resolveValidApproverUuid(s),
          approver_name: s.approver_name,
          approver_dept: s.approver_dept || "",
          approver_rank: s.approver_rank || "TEAM_LEAD",
          approver_title: s.approver_title || "",
          status: idx === 0 ? "CURRENT" : "WAITING",
          comment: null,
          acted_at: null,
        }));

    const { error: stepErr } = await supabaseAdmin
      .from("hq_approval_step")
      .insert(stepRows);

    if (stepErr) {
      await supabaseAdmin
        .from("hq_approval_doc")
        .delete()
        .eq("approval_id", createdDoc.approval_id);
      return apiFail(`승인 단계 저장 실패: ${stepErr.message}`, 500);
    }

    // 워크플로우 양식 메타데이터 (양식명, 참조자, 참조알림옵션, 커스텀 필드값, 참조문서, 다중첨부) 저장
    const rawMeta = body?.workflow_meta;
    let savedDocMeta: HqWorkflowDocMeta | null = null;
    if (rawMeta && typeof rawMeta === "object") {
      try {
        const approvalIdStr = String(createdDoc.approval_id);
        const normalizedNotifyModes: Record<string, HqCcNotifyMode> = {};
        if (
          rawMeta.cc_notify_modes &&
          typeof rawMeta.cc_notify_modes === "object"
        ) {
          Object.entries(rawMeta.cc_notify_modes).forEach(([k, v]) => {
            if (v === "BOTH" || v === "COMPLETE_ONLY" || v === "NONE") {
              normalizedNotifyModes[String(k)] = v;
            }
          });
        }

        const docMeta: HqWorkflowDocMeta = {
          approval_id: approvalIdStr,
          form_id: rawMeta.form_id ? String(rawMeta.form_id) : null,
          form_title: String(rawMeta.form_title || ""),
          form_icon: String(rawMeta.form_icon || "📋"),
          cc_member_ids: Array.isArray(rawMeta.cc_member_ids)
            ? rawMeta.cc_member_ids.map(String)
            : [],
          cc_member_names: Array.isArray(rawMeta.cc_member_names)
            ? rawMeta.cc_member_names.map(String)
            : [],
          cc_notify_modes: normalizedNotifyModes,
          field_values:
            rawMeta.field_values && typeof rawMeta.field_values === "object"
              ? rawMeta.field_values
              : {},
          field_labels:
            rawMeta.field_labels && typeof rawMeta.field_labels === "object"
              ? rawMeta.field_labels
              : {},
          step_auto_proceed:
            rawMeta.step_auto_proceed &&
            typeof rawMeta.step_auto_proceed === "object"
              ? rawMeta.step_auto_proceed
              : undefined,
          ref_doc_id: rawMeta.ref_doc_id ? String(rawMeta.ref_doc_id) : null,
          ref_doc_no: rawMeta.ref_doc_no ? String(rawMeta.ref_doc_no) : null,
          ref_doc_title: rawMeta.ref_doc_title ? String(rawMeta.ref_doc_title) : null,
          attachments: Array.isArray(rawMeta.attachments)
            ? rawMeta.attachments
            : [],
          comments: [],
        };
        savedDocMeta = docMeta;
        await mutateWorkflowMetaPayload(supabaseAdmin, (metaStore) => {
          metaStore.docMetaById[approvalIdStr] = docMeta;
        });
      } catch {
        // 메타 저장 실패 시에도 본문 상신 유지
      }
    }

    const newNotifs: HqWorkflowNotificationItem[] = [];
    const resolvedCcList = await resolveCcRecipientsWithModes(
      supabaseAdmin,
      caller.hqTenantIds,
      savedDocMeta
    ).catch(() => [] as { memberId: string; mode: HqCcNotifyMode }[]);

    // 참조자 ID 배열에 이름으로만 등록된 실제 멤버 UUID도 보강 저장
    if (savedDocMeta && resolvedCcList.length > 0) {
      const mergedCcIds = Array.from(
        new Set([
          ...(savedDocMeta.cc_member_ids || []),
          ...resolvedCcList.map((r) => r.memberId),
        ])
      );
      if (mergedCcIds.length !== (savedDocMeta.cc_member_ids || []).length) {
        await mutateWorkflowMetaPayload(supabaseAdmin, (metaStore) => {
          const cur = metaStore.docMetaById[String(createdDoc.approval_id)];
          if (cur) cur.cc_member_ids = mergedCcIds;
        }).catch(() => {});
      }
    }

    if (instantComplete) {
      await applyPostApprovalSideEffects(supabaseAdmin, createdDoc, caller.name);

      const ccCompletedIds = resolvedCcList
        .filter(
          (r) =>
            r.memberId !== caller.userId &&
            (r.mode === "BOTH" || r.mode === "COMPLETE_ONLY")
        )
        .map((r) => r.memberId);

      void sendWorkflowResultEmail(supabaseAdmin, {
        outcome: "APPROVED",
        doc: createdDoc,
        steps: stepRows,
        docMeta: savedDocMeta,
        actorName: caller.name,
        actorTitle: caller.jobTitle,
        comment: "승인 단계 없음 (작성 즉시 완료)",
        ccRecipientIds: ccCompletedIds,
        tenantId: caller.workspaceTenantId,
      });

      ccCompletedIds.forEach((uid) => {
        newNotifs.push({
          id: makeNotifId(),
          recipient_id: uid,
          approval_id: String(createdDoc.approval_id),
          doc_no: docNo,
          doc_title: title,
          kind: "CC_COMPLETED",
          actor_name: caller.name,
          message: `${caller.name} 님의 「${title}」 참조 문서가 완료되었습니다.`,
          created_at: nowIso,
          read_at: null,
        });
      });

      if (ccCompletedIds.length > 0) {
        void sendHqPushToMembers(supabaseAdmin, {
          targetMemberIds: ccCompletedIds,
          excludeMemberId: caller.userId,
          title: "📌 참조 문서 승인 완료",
          body: `${caller.name}: ${title}`,
          data: {
            targetTab: "APPROVALS",
            approvalId: String(createdDoc.approval_id),
            eventType: "APPROVAL_CC_COMPLETED",
          },
        });
      }
    } else {
      const firstStepApprovers: string[] = Array.from(
        new Set(
          (Array.isArray(stepRows) ? stepRows : [])
            .filter(
              (s: { step_order?: number; approver_id?: string }) =>
                s.step_order === 1 &&
                Boolean(s.approver_id) &&
                String(s.approver_id) !== caller.userId
            )
            .map((s: { approver_id?: string }) => String(s.approver_id))
        )
      );

      firstStepApprovers.forEach((uid) => {
        newNotifs.push({
          id: makeNotifId(),
          recipient_id: uid,
          approval_id: String(createdDoc.approval_id),
          doc_no: docNo,
          doc_title: title,
          kind: "APPROVAL_TURN",
          actor_name: caller.name,
          message: `${caller.name} 님이 「${title}」 문서의 승인을 요청했습니다.`,
          created_at: nowIso,
          read_at: null,
        });
      });

      if (firstStepApprovers.length > 0) {
        void sendHqPushToMembers(supabaseAdmin, {
          targetMemberIds: firstStepApprovers,
          excludeMemberId: caller.userId,
          title: `${body?.urgent ? "🚨 [긴급] " : "✍️ "}새 결재 요청`,
          body: `${caller.name}: ${title}`,
          data: {
            targetTab: "APPROVALS",
            approvalId: String(createdDoc.approval_id),
            eventType: "APPROVAL_REQUESTED",
          },
        });
      }

      // 플렉스 참조 알림 규칙: 'BOTH'(승인 요청, 완료 시 알림)인 참조인에게만 요청 시점 알림 발송
      const ccRequestIds = resolvedCcList
        .filter((r) => r.memberId !== caller.userId && r.mode === "BOTH")
        .map((r) => r.memberId);

      ccRequestIds.forEach((uid) => {
        newNotifs.push({
          id: makeNotifId(),
          recipient_id: uid,
          approval_id: String(createdDoc.approval_id),
          doc_no: docNo,
          doc_title: title,
          kind: "CC_REQUESTED",
          actor_name: caller.name,
          message: `${caller.name} 님이 「${title}」 문서에 참조자로 지정했습니다.`,
          created_at: nowIso,
          read_at: null,
        });
      });

      if (ccRequestIds.length > 0) {
        void sendHqPushToMembers(supabaseAdmin, {
          targetMemberIds: ccRequestIds,
          excludeMemberId: caller.userId,
          title: Boolean(body?.is_auto_delegated)
            ? "📌 자동 전결 참조 문서"
            : "🔔 참조 문서 도착 (승인 요청)",
          body: `${caller.name}: ${title}`,
          data: {
            targetTab: "APPROVALS",
            approvalId: String(createdDoc.approval_id),
            eventType: "APPROVAL_CC",
          },
        });
      }
    }

    if (newNotifs.length > 0) {
      await appendWorkflowNotificationsServer(supabaseAdmin, newNotifs).catch(
        () => {}
      );
    }

    return NextResponse.json({
      success: true,
      data: { approval_id: createdDoc.approval_id, doc_no: docNo },
    });
  } catch (e: any) {
    console.error("HQ approvals POST error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}

export async function PATCH(req: NextRequest) {
  try {
    const caller = await requireHqCaller(req);
    if (caller instanceof NextResponse) return caller;
    if (caller.schemaMissing) {
      return apiFail("먼저 본부 전용 DB 테이블(hq_schema.sql)을 생성해 주세요.", 400);
    }

    const body = await req.json();
    const approvalId = String(body?.approval_id || "").trim();
    const action = String(body?.action || "").toUpperCase();
    const comment = String(body?.comment || "").trim();

    if (!approvalId) return apiFail("문서 ID가 없습니다.");
    if (!["APPROVE", "REJECT", "CANCEL", "DELETE_DOC"].includes(action)) {
      return apiFail("지원하지 않는 처리 명령입니다.");
    }

    const supabaseAdmin = getSupabaseAdmin();
    const nowIso = new Date().toISOString();

    // 회사 문서함 관리자 및 Lv.6 수퍼어드민 문서 강제 삭제 (연결된 경비·출퇴근 FK 해제 포함)
    if (action === "DELETE_DOC") {
      if (
        !caller.isDevSuperAdmin &&
        !caller.isHqAdmin &&
        !caller.isHrManager &&
        caller.rankLevel < 5
      ) {
        return apiFail("회사 문서함 삭제 권한이 없습니다.", 403);
      }
      const { data: docToDel } = await supabaseAdmin
        .from("hq_approval_doc")
        .select("*")
        .eq("approval_id", approvalId)
        .maybeSingle();
      if (!docToDel) return apiFail("문서를 찾을 수 없습니다.", 404);
      if (
        !(await belongsToHqWorkspace(
          supabaseAdmin,
          docToDel,
          caller.workspaceTenantId,
          ["drafter_id"]
        ))
      ) {
        return apiFail("타 워크스페이스의 결재 문서는 삭제할 수 없습니다.", 403);
      }
      await rollbackApprovalDocSideEffects(
        supabaseAdmin,
        docToDel,
        caller.workspaceTenantId
      );
      await Promise.all([
        supabaseAdmin
          .from("hq_expense")
          .update({ approval_id: null })
          .eq("approval_id", approvalId),
        supabaseAdmin
          .from("hq_attendance")
          .update({ approval_id: null })
          .eq("approval_id", approvalId),
        supabaseAdmin
          .from("hq_approval_step")
          .delete()
          .eq("approval_id", approvalId),
      ]);
      const { error: delErr } = await supabaseAdmin
        .from("hq_approval_doc")
        .delete()
        .eq("approval_id", approvalId);
      if (delErr) return apiFail(`문서 삭제 실패: ${delErr.message}`, 500);
      return NextResponse.json({ success: true, data: { deleted: true } });
    }

    const [docRes, stepRes] = await Promise.all([
      supabaseAdmin
        .from("hq_approval_doc")
        .select("*")
        .eq("approval_id", approvalId)
        .maybeSingle(),
      supabaseAdmin
        .from("hq_approval_step")
        .select("*")
        .eq("approval_id", approvalId)
        .order("step_order", { ascending: true }),
    ]);

    if (docRes.error || !docRes.data) {
      return apiFail("워크플로우 문서를 찾을 수 없습니다.", 404);
    }
    const doc = docRes.data;
    if (
      !(await belongsToHqWorkspace(
        supabaseAdmin,
        doc,
        caller.workspaceTenantId,
        ["drafter_id"]
      ))
    ) {
      return apiFail("타 워크스페이스의 결재 문서는 처리할 수 없습니다.", 403);
    }
    const steps = stepRes.data || [];

    // 작성자(또는 인사·최고관리자) 문서 취소 — 일반 문서는 PENDING 상태에서만, 휴가(LEAVE)는 승인 완료 후에도 취소 가능 (Google Calendar 연동 일정 함께 삭제)
    if (action === "CANCEL") {
      const isAuthor = String(doc.drafter_id) === caller.userId;
      const isLeaveAdmin =
        doc.doc_type === "LEAVE" &&
        (caller.isHrManager || caller.isHqAdmin || caller.rankLevel >= 5);
      if (!isAuthor && !isLeaveAdmin) {
        return apiFail("작성자 본인 또는 인사관리자만 취소할 수 있습니다.", 403);
      }

      const canCancelLeave =
        doc.doc_type === "LEAVE" &&
        (doc.status === "PENDING" ||
          doc.status === "IN_PROGRESS" ||
          doc.status === "APPROVED");
      if (!canCancelLeave && doc.status !== "PENDING") {
        return apiFail(
          "이미 승인이 진행되었거나 완료된 문서는 취소할 수 없습니다.",
          400
        );
      }

      const wasApproved = doc.status === "APPROVED";
      await rollbackApprovalDocSideEffects(
        supabaseAdmin,
        doc,
        caller.workspaceTenantId
      );

      await supabaseAdmin
        .from("hq_approval_doc")
        .update({ status: "CANCELLED", completed_at: nowIso, updated_at: nowIso })
        .eq("approval_id", approvalId);
      await supabaseAdmin
        .from("hq_approval_step")
        .update({
          status: "SKIPPED",
          comment: isAuthor ? "작성자 요청 취소" : `관리자(${caller.name}) 휴가 취소`,
        })
        .eq("approval_id", approvalId);

      if (wasApproved && doc.doc_type === "LEAVE") {
        notifySlackIfEnabled(
          supabaseAdmin,
          "LEAVE",
          `🗑️ *[휴가 취소]* ${doc.drafter_name}(${doc.drafter_dept || "본부"}) — ${doc.leave_type || "휴가"} (${doc.effective_date || ""}${doc.end_date && doc.end_date !== doc.effective_date ? ` ~ ${doc.end_date}` : ""})`
        ).catch(() => {});
      }

      return NextResponse.json({ success: true, data: { status: "CANCELLED" } });
    }

    if (doc.status !== "PENDING" && doc.status !== "IN_PROGRESS") {
      return apiFail("이미 처리가 완료된 문서입니다.", 400);
    }

    const currentStep = steps.find(
      (s: any) => Number(s.step_order) === Number(doc.current_step_order)
    );
    if (!currentStep) {
      return apiFail("현재 승인 단계 정보를 찾을 수 없습니다.", 400);
    }

    const isAssignedApprover = String(currentStep.approver_id) === caller.userId;
    const isExecutiveOverride = caller.rankLevel >= 5 || caller.isHqAdmin;

    if (!isAssignedApprover && !isExecutiveOverride) {
      return apiFail("현재 차례의 승인자만 처리할 수 있습니다.", 403);
    }

    const noteWithProxy =
      !isAssignedApprover && isExecutiveOverride
        ? `${comment ? `${comment} ` : ""}(대결: ${caller.name} ${caller.jobTitle})`.trim()
        : comment || null;

    if (action === "REJECT") {
      if (!comment) {
        return apiFail("반려 시에는 반려 사유를 입력해 주세요.", 400);
      }
      await supabaseAdmin
        .from("hq_approval_step")
        .update({
          status: "REJECTED",
          comment: noteWithProxy,
          acted_at: nowIso,
        })
        .eq("step_id", currentStep.step_id);

      await supabaseAdmin
        .from("hq_approval_step")
        .update({ status: "SKIPPED" })
        .eq("approval_id", approvalId)
        .gt("step_order", doc.current_step_order);

      await supabaseAdmin
        .from("hq_approval_doc")
        .update({
          status: "REJECTED",
          completed_at: nowIso,
          updated_at: nowIso,
        })
        .eq("approval_id", approvalId);

      await removeApprovalDocFromGoogleCalendar(
        supabaseAdmin,
        doc,
        false,
        caller.workspaceTenantId
      ).catch(() => 0);

      const rejectedStepsSnapshot = steps.map((s: any) => {
        if (Number(s.step_order) === Number(doc.current_step_order)) {
          return {
            ...s,
            status: "REJECTED",
            comment: noteWithProxy,
            acted_at: nowIso,
          };
        }
        if (Number(s.step_order) > Number(doc.current_step_order)) {
          return { ...s, status: "SKIPPED" };
        }
        return s;
      });

      void sendWorkflowResultEmail(supabaseAdmin, {
        outcome: "REJECTED",
        doc: { ...doc, status: "REJECTED", completed_at: nowIso, updated_at: nowIso },
        steps: rejectedStepsSnapshot,
        actorName: caller.name,
        actorTitle: caller.jobTitle,
        comment: noteWithProxy || comment,
        tenantId: caller.workspaceTenantId,
      });

      if (doc.drafter_id && String(doc.drafter_id) !== caller.userId) {
        await appendWorkflowNotificationsServer(supabaseAdmin, [
          {
            id: makeNotifId(),
            recipient_id: String(doc.drafter_id),
            approval_id: approvalId,
            doc_no: doc.doc_no || undefined,
            doc_title: String(doc.title || ""),
            kind: "DOC_REJECTED",
            actor_name: caller.name,
            message: `${caller.name} 님이 「${doc.title}」 문서를 반려했습니다: ${comment}`,
            created_at: nowIso,
            read_at: null,
          },
        ]).catch(() => {});

        void sendHqPushToMembers(supabaseAdmin, {
          targetMemberIds: [String(doc.drafter_id)],
          excludeMemberId: caller.userId,
          title: "↩️ 결재 문서 반려 알림",
          body: `${caller.name} 님이 [${doc.title}] 문서를 반려했습니다: ${comment}`,
          data: {
            targetTab: "APPROVALS",
            approvalId,
            eventType: "APPROVAL_REJECTED",
          },
        });
      }

      return NextResponse.json({ success: true, data: { status: "REJECTED" } });
    }

    // 순차 승인 (APPROVE)
    const isLastStep = Number(doc.current_step_order) >= Number(doc.total_steps);

    if (isLastStep) {
      await supabaseAdmin
        .from("hq_approval_step")
        .update({
          status: "APPROVED",
          comment: noteWithProxy,
          acted_at: nowIso,
        })
        .eq("step_id", currentStep.step_id);

      await supabaseAdmin
        .from("hq_approval_doc")
        .update({
          status: "APPROVED",
          completed_at: nowIso,
          updated_at: nowIso,
        })
        .eq("approval_id", approvalId);

      await applyPostApprovalSideEffects(supabaseAdmin, doc, caller.name);

      const completionNotifs: HqWorkflowNotificationItem[] = [];

      if (doc.drafter_id && String(doc.drafter_id) !== caller.userId) {
        completionNotifs.push({
          id: makeNotifId(),
          recipient_id: String(doc.drafter_id),
          approval_id: approvalId,
          doc_no: doc.doc_no || undefined,
          doc_title: String(doc.title || ""),
          kind: "DOC_APPROVED",
          actor_name: caller.name,
          message: `「${doc.title}」 문서가 최종 승인 완료되었습니다.`,
          created_at: nowIso,
          read_at: null,
        });

        void sendHqPushToMembers(supabaseAdmin, {
          targetMemberIds: [String(doc.drafter_id)],
          excludeMemberId: caller.userId,
          title: "✅ 결재 최종 승인 완료",
          body: `[${doc.title}] 문서가 최종 승인되었습니다.`,
          data: {
            targetTab: "APPROVALS",
            approvalId,
            eventType: "APPROVAL_APPROVED",
          },
        });
      }

      // 플렉스 참조 알림 규칙 + 기안자(및 설정 시 참조자)에게 최종 승인 이메일 발송
      let finalDocMeta: HqWorkflowDocMeta | null = null;
      let ccCompleteTargetsForEmail: string[] = [];
      try {
        const metaStore = await readWorkflowMetaPayload(supabaseAdmin);
        const docMeta = metaStore.docMetaById?.[approvalId] || null;
        finalDocMeta = docMeta;
        const resolvedCc = await resolveCcRecipientsWithModes(
          supabaseAdmin,
          caller.hqTenantIds,
          docMeta
        );
        const ccCompleteTargets = resolvedCc
          .filter(
            (r) =>
              r.memberId !== caller.userId &&
              r.memberId !== String(doc.drafter_id || "") &&
              (r.mode === "BOTH" || r.mode === "COMPLETE_ONLY")
          )
          .map((r) => r.memberId);
        ccCompleteTargetsForEmail = ccCompleteTargets;

        ccCompleteTargets.forEach((uid) => {
          completionNotifs.push({
            id: makeNotifId(),
            recipient_id: uid,
            approval_id: approvalId,
            doc_no: doc.doc_no || undefined,
            doc_title: String(doc.title || ""),
            kind: "CC_COMPLETED",
            actor_name: caller.name,
            message: `${doc.drafter_name} 님의 「${doc.title}」 참조 문서가 최종 승인되었습니다.`,
            created_at: nowIso,
            read_at: null,
          });
        });

        if (ccCompleteTargets.length > 0) {
          void sendHqPushToMembers(supabaseAdmin, {
            targetMemberIds: ccCompleteTargets,
            excludeMemberId: caller.userId,
            title: "📌 참조 문서 승인 완료",
            body: `${doc.drafter_name}: ${doc.title} (최종 승인)`,
            data: {
              targetTab: "APPROVALS",
              approvalId,
              eventType: "APPROVAL_CC_COMPLETED",
            },
          });
        }
      } catch {
        // ignore CC notification errors
      }

      if (completionNotifs.length > 0) {
        await appendWorkflowNotificationsServer(
          supabaseAdmin,
          completionNotifs
        ).catch(() => {});
      }

      const approvedStepsSnapshot = steps.map((s: any) =>
        Number(s.step_order) === Number(doc.current_step_order)
          ? {
              ...s,
              status: "APPROVED",
              comment: noteWithProxy,
              acted_at: nowIso,
            }
          : s
      );

      void sendWorkflowResultEmail(supabaseAdmin, {
        outcome: "APPROVED",
        doc: { ...doc, status: "APPROVED", completed_at: nowIso, updated_at: nowIso },
        steps: approvedStepsSnapshot,
        docMeta: finalDocMeta,
        actorName: caller.name,
        actorTitle: caller.jobTitle,
        comment: noteWithProxy,
        ccRecipientIds: ccCompleteTargetsForEmail,
        tenantId: caller.workspaceTenantId,
      });

      return NextResponse.json({ success: true, data: { status: "APPROVED" } });
    }

    // 다음 승인 단계로 이동
    const nextOrder = Number(doc.current_step_order) + 1;
    await supabaseAdmin
      .from("hq_approval_step")
      .update({
        status: "APPROVED",
        comment: noteWithProxy,
        acted_at: nowIso,
      })
      .eq("step_id", currentStep.step_id);

    await supabaseAdmin
      .from("hq_approval_step")
      .update({ status: "CURRENT" })
      .eq("approval_id", approvalId)
      .eq("step_order", nextOrder);

    await supabaseAdmin
      .from("hq_approval_doc")
      .update({
        status: "IN_PROGRESS",
        current_step_order: nextOrder,
        updated_at: nowIso,
      })
      .eq("approval_id", approvalId);

    const nextStepRow = steps.find(
      (s: any) => Number(s.step_order) === nextOrder
    );
    if (
      nextStepRow?.approver_id &&
      String(nextStepRow.approver_id) !== caller.userId
    ) {
      await appendWorkflowNotificationsServer(supabaseAdmin, [
        {
          id: makeNotifId(),
          recipient_id: String(nextStepRow.approver_id),
          approval_id: approvalId,
          doc_no: doc.doc_no || undefined,
          doc_title: String(doc.title || ""),
          kind: "APPROVAL_TURN",
          actor_name: caller.name,
          message: `${doc.drafter_name} 님의 「${doc.title}」 (${nextOrder}단계) 승인 차례입니다.`,
          created_at: nowIso,
          read_at: null,
        },
      ]).catch(() => {});

      void sendHqPushToMembers(supabaseAdmin, {
        targetMemberIds: [String(nextStepRow.approver_id)],
        excludeMemberId: caller.userId,
        title: "✍️ 결재 차례 알림",
        body: `${doc.drafter_name}: ${doc.title} (${nextOrder}단계 승인 요청)`,
        data: {
          targetTab: "APPROVALS",
          approvalId,
          eventType: "APPROVAL_NEXT_STEP",
        },
      });
    }

    return NextResponse.json({
      success: true,
      data: { status: "IN_PROGRESS", current_step_order: nextOrder },
    });
  } catch (e: any) {
    console.error("HQ approvals PATCH error:", e);
    return apiFail(String(e?.message || e), 500);
  }
}
