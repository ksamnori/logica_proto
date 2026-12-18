// src/app/api/question-disputes/route.ts
import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getClinicServiceClient } from "@/lib/clinicServerClients";
import { fetchQuestionsWithFallback } from "@/lib/examItemIntegrity";
import { isLockedQuestionError } from "@/lib/questionDbRow";
import {
  authenticateQuestionActor,
  executeAuditedQuestionUpdate,
} from "@/lib/questionMutationAuditServer";
import {
  isMissingStage0SchemaError,
  type FieldIssueType,
} from "@/lib/studentProfileDiagnosis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface DisputeStaffContext {
  instructorId: string;
  name: string;
  roleUpper: string;
  tenantId: string | null;
  isSuperOrHq: boolean;
  canManageDisputes: boolean;
  db: SupabaseClient;
}

function extractAccessToken(req: NextRequest): string | null {
  const authHeader = req.headers.get("authorization") || "";
  if (authHeader.toLowerCase().startsWith("bearer ")) {
    const tok = authHeader.slice(7).trim();
    if (tok) return tok;
  }
  const cookieTok = req.cookies.get("sb-access-token")?.value;
  if (cookieTok && cookieTok.trim()) return cookieTok.trim();
  return null;
}

async function verifyDisputeStaff(
  req: NextRequest
): Promise<{ ok: true; staff: DisputeStaffContext } | { ok: false; status: number; error: string }> {
  const token = extractAccessToken(req);
  if (!token) {
    return { ok: false, status: 401, error: "교직원 로그인이 필요합니다." };
  }

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || "";
  const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY || "";
  if (!url || !anonKey) {
    return { ok: false, status: 500, error: "서버 DB 설정이 누락되었습니다." };
  }

  const userScopedClient = createClient(url, anonKey, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

  const db = getClinicServiceClient() || userScopedClient;
  const { data: userData, error: userErr } = await userScopedClient.auth.getUser(token);
  const userId = userData?.user?.id;
  if (userErr || !userId) {
    return { ok: false, status: 401, error: "만료되었거나 유효하지 않은 로그인 세션입니다." };
  }

  const { data: inst, error: instErr } = await db
    .from("instructor")
    .select("instructor_id, name, role, position, status, tenant_id")
    .eq("instructor_id", userId)
    .maybeSingle();

  if (instErr || !inst) {
    return { ok: false, status: 403, error: "교직원 계정만 이용할 수 있습니다." };
  }

  const st = String(inst.status || "재직").trim();
  if (st === "퇴직" || st === "퇴사" || st === "가입대기") {
    return { ok: false, status: 403, error: "비활성 교직원 계정입니다." };
  }

  const roleUpper = String(inst.role || "").toUpperCase();
  const pos = String(inst.position || "");
  const isTeacherMode = roleUpper === "TEACHER";
  const isSuperOrHq =
    !isTeacherMode &&
    (roleUpper === "SUPER_ADMIN" ||
      roleUpper === "HQ" ||
      pos.includes("최고관리자") ||
      pos.includes("대장"));
  const isPrincipal =
    !isTeacherMode &&
    (roleUpper === "ADMIN" || (pos.includes("원장") && !pos.includes("부원장")));

  let canManageDisputes = isSuperOrHq || isPrincipal;
  if (!canManageDisputes && inst.tenant_id && roleUpper && roleUpper !== "TA") {
    try {
      const { data: permRow } = await db
        .from("tenant_role_permissions")
        .select("allowed_menus")
        .eq("tenant_id", inst.tenant_id)
        .eq("role_name", roleUpper)
        .maybeSingle();
      const menus: string[] = Array.isArray(permRow?.allowed_menus) ? permRow.allowed_menus : [];
      if (menus.includes("/question-disputes") || menus.includes("action_edit_question")) {
        canManageDisputes = true;
      }
    } catch {}
  }

  return {
    ok: true,
    staff: {
      instructorId: String(inst.instructor_id),
      name: String(inst.name || "선생님"),
      roleUpper,
      tenantId: inst.tenant_id ? String(inst.tenant_id) : null,
      isSuperOrHq,
      canManageDisputes,
      db,
    },
  };
}

// 1. 제보 목록 조회 (관리자·허용된 직급 전용)
export async function GET(req: NextRequest) {
  try {
    const auth = await verifyDisputeStaff(req);
    if (!auth.ok) {
      return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
    }
    const { staff } = auth;
    if (!staff.canManageDisputes) {
      return NextResponse.json(
        { success: false, error: "문항 오류 제보 관리 페이지 접근 권한이 없습니다." },
        { status: 403 }
      );
    }

    const sp = req.nextUrl.searchParams;
    const statusFilter = String(sp.get("status") || "OPEN").trim().toUpperCase();

    // 상태별 전체 카운트
    const allStatusRes = await staff.db
      .from("question_field_dispute_report")
      .select("status");

    if (allStatusRes.error) {
      if (isMissingStage0SchemaError(allStatusRes.error)) {
        return NextResponse.json({
          success: true,
          migrationApplied: false,
          counts: { OPEN: 0, CONFIRMED_FIXED: 0, REJECTED: 0, ALL: 0 },
          reports: [],
        });
      }
      throw new Error(allStatusRes.error.message);
    }

    const counts = { OPEN: 0, CONFIRMED_FIXED: 0, REJECTED: 0, ALL: 0 };
    (allStatusRes.data || []).forEach((r: any) => {
      const s = String(r.status || "OPEN");
      counts.ALL++;
      if (s === "OPEN") counts.OPEN++;
      else if (s === "CONFIRMED_FIXED") counts.CONFIRMED_FIXED++;
      else if (s === "REJECTED") counts.REJECTED++;
    });

    let query = staff.db
      .from("question_field_dispute_report")
      .select("*")
      .order("created_at", { ascending: false })
      .limit(200);

    if (["OPEN", "CONFIRMED_FIXED", "REJECTED"].includes(statusFilter)) {
      query = query.eq("status", statusFilter);
    }

    const { data: rows, error: listErr } = await query;
    if (listErr) throw new Error(listErr.message);

    const reports = rows || [];
    const qids = Array.from(
      new Set(reports.map((r: any) => String(r.question_id || "").trim()).filter(Boolean))
    );
    const studentIds = Array.from(
      new Set(reports.map((r: any) => String(r.student_id || "").trim()).filter(Boolean))
    );
    const tenantIds = Array.from(
      new Set(reports.map((r: any) => String(r.tenant_id || "").trim()).filter(Boolean))
    );

    // 문항 상세 정보 병합 (fetchQuestionsWithFallback으로 question_db + textbook_question 안전 조회)
    const qMap = qids.length > 0 ? await fetchQuestionsWithFallback(staff.db, qids) : new Map<string, any>();

    const stuMap = new Map<string, string>();
    if (studentIds.length > 0) {
      const { data: sRows } = await staff.db
        .from("student")
        .select("student_id, name")
        .in("student_id", studentIds);
      (sRows || []).forEach((s: any) => stuMap.set(String(s.student_id), String(s.name || "")));
    }

    const tenantMap = new Map<string, string>();
    if (tenantIds.length > 0) {
      const { data: tRows } = await staff.db
        .from("academy_tenant")
        .select("tenant_id, name")
        .in("tenant_id", tenantIds);
      (tRows || []).forEach((t: any) => tenantMap.set(String(t.tenant_id), String(t.name || "")));
    }

    const enriched = reports.map((r: any) => ({
      ...r,
      question_detail: qMap.get(String(r.question_id)) || null,
      student_name: r.student_id ? stuMap.get(String(r.student_id)) || null : null,
      tenant_name: r.tenant_id ? tenantMap.get(String(r.tenant_id)) || null : null,
    }));

    return NextResponse.json({
      success: true,
      migrationApplied: true,
      counts,
      reports: enriched,
    });
  } catch (err: unknown) {
    console.error("[question-disputes GET]", err);
    const msg = err instanceof Error ? err.message : "제보 목록 조회 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

// 2. 현장 문항·정답 오류 제보 등록 (채점 중인 모든 재직 강사·조교 가능)
export async function POST(req: NextRequest) {
  try {
    const auth = await verifyDisputeStaff(req);
    if (!auth.ok) {
      return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
    }
    const { staff } = auth;

    const body = await req.json();
    let questionId = String(body?.questionId || "").trim();
    const studentId = body?.studentId ? String(body.studentId).trim() : null;
    const issueType = String(body?.issueType || "WRONG_ANSWER") as FieldIssueType;

    // 숫자형 tq_id로 넘어온 경우 실제 question_db.question_id가 있으면 우선 역추적
    if (/^\d+$/.test(questionId)) {
      try {
        const { data: tqRow } = await staff.db
          .from("textbook_question")
          .select("question_id, raw_metadata")
          .eq("tq_id", Number(questionId))
          .maybeSingle();
        const linked = String(tqRow?.question_id || tqRow?.raw_metadata?.question_id || "").trim();
        if (linked) questionId = linked;
      } catch {}
    }
    const currentDbAnswer = body?.currentDbAnswer
      ? String(body.currentDbAnswer).trim().slice(0, 240)
      : null;
    const suggestedAnswer = body?.suggestedAnswer
      ? String(body.suggestedAnswer).trim().slice(0, 240)
      : null;
    const reportNote = String(body?.reportNote || "").trim().slice(0, 1000);

    if (!questionId) {
      return NextResponse.json({ success: false, error: "문항 ID가 필요합니다." }, { status: 400 });
    }
    if (
      !["WRONG_ANSWER", "TYPO_OR_IMAGE", "WRONG_TAXONOMY", "AMBIGUOUS_GRADING", "OTHER"].includes(
        issueType
      )
    ) {
      return NextResponse.json({ success: false, error: "유효하지 않은 제보 유형입니다." }, { status: 400 });
    }

    const { error: insErr } = await staff.db.from("question_field_dispute_report").insert({
      question_id: questionId,
      student_id: studentId || null,
      tenant_id: staff.tenantId,
      issue_type: issueType,
      current_db_answer: currentDbAnswer,
      suggested_answer: suggestedAnswer,
      report_note: reportNote,
      reported_by: staff.instructorId,
      reported_by_name: staff.name,
    });

    if (insErr) {
      if (isMissingStage0SchemaError(insErr)) {
        return NextResponse.json(
          {
            success: false,
            error:
              "제보 테이블이 아직 생성되지 않았습니다. Supabase에 20번 마이그레이션(stage0_student_profile_diagnosis.sql)을 먼저 실행해 주세요.",
          },
          { status: 503 }
        );
      }
      throw new Error(insErr.message);
    }

    if (issueType === "WRONG_ANSWER" || issueType === "AMBIGUOUS_GRADING") {
      try {
        const noteLine = `[현장제보:${staff.name}] ${
          suggestedAnswer ? `제안정답=${suggestedAnswer} · ` : ""
        }${reportNote || "정답 확인 요청"}`.slice(0, 500);
        await staff.db
          .from("question_db")
          .update({
            answer_verification_status: "NEEDS_HUMAN",
            answer_verification_note: noteLine,
          })
          .eq("question_id", questionId)
          .eq("answer_verification_status", "UNVERIFIED");
      } catch {}
    }

    return NextResponse.json({ success: true });
  } catch (err: unknown) {
    console.error("[question-disputes POST]", err);
    const msg = err instanceof Error ? err.message : "제보 등록 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

// 3. 답안·지문 수정 반영 및 완료/반려 처리 (관리자·허용된 직급 전용)
export async function PATCH(req: NextRequest) {
  try {
    const auth = await verifyDisputeStaff(req);
    if (!auth.ok) {
      return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
    }
    const { staff } = auth;
    if (!staff.canManageDisputes) {
      return NextResponse.json(
        { success: false, error: "문항 답안 수정 및 제보 처리 권한이 없습니다." },
        { status: 403 }
      );
    }

    const body = await req.json();
    const action = String(body?.action || "").trim();
    const reportId = String(body?.reportId || "").trim();
    const questionId = String(body?.questionId || "").trim();
    const nowIso = new Date().toISOString();

    if (!reportId) {
      return NextResponse.json({ success: false, error: "reportId가 필요합니다." }, { status: 400 });
    }

    if (action === "resolve_fix") {
      if (!questionId) {
        return NextResponse.json({ success: false, error: "questionId가 필요합니다." }, { status: 400 });
      }
      const newAnswer = String(body?.newAnswer ?? "").trim();
      if (!newAnswer) {
        return NextResponse.json({ success: false, error: "확정할 정답을 입력해 주세요." }, { status: 400 });
      }
      const newQuestionText =
        typeof body?.newQuestionText === "string" && body.newQuestionText.trim()
          ? body.newQuestionText.trim()
          : undefined;
      const resolutionMemo = String(body?.resolutionMemo || "").trim().slice(0, 500);
      const resolveAllForQuestion = body?.resolveAllForQuestion !== false;

      // 1) 통합 감사·인플레이스 업데이트 엔진 적용 (최고관리자 무로그 보장 & 일반 관리자 상세 전·후 비교 기록)
      const authActorRes = await authenticateQuestionActor(req);
      const basePatch: Record<string, any> = { answer: newAnswer };
      if (newQuestionText !== undefined) {
        basePatch.question = newQuestionText;
      }

      const v21MetaOnly: Record<string, any> = {
        official_answer: newAnswer,
        answer_source: "TEACHER",
        answer_verification_status: "HUMAN_RESOLVED",
        answer_verification_note:
          resolutionMemo || `[현장제보 반영:${staff.name}] 정답 수정 확정`,
        answer_verified_at: nowIso,
        answer_verified_by: staff.name,
      };

      if (authActorRes.ok) {
        const updRes = await executeAuditedQuestionUpdate({
          actor: authActorRes.actor,
          questionId,
          updateData: basePatch,
          textbookUpdateData: { answer: newAnswer },
          sourceScreen: "/question-disputes",
          sourceLabel: "문항 오류 제보 관리",
          changeKind: "DISPUTE_RESOLVE",
          actionLabel: "현장 오류 제보 정정 확정",
          extraNote: resolutionMemo || `제보 #${reportId} 반영`,
        });
        if (!updRes.ok) {
          throw new Error(`잠긴 문항 정정 실패: ${updRes.error}`);
        }
        // V2.1 검증 메타 컬럼 보조 반영 (미존재 환경에서도 무시)
        await staff.db.from("question_db").update(v21MetaOnly).eq("question_id", questionId);
      } else {
        const v21Patch: Record<string, any> = { ...basePatch, ...v21MetaOnly };
        const updV21 = await staff.db
          .from("question_db")
          .update(v21Patch)
          .eq("question_id", questionId);

        if (updV21.error && isLockedQuestionError(updV21.error)) {
          const { error: corrErr } = await staff.db.rpc("correct_locked_question", {
            p_question_id: questionId,
            p_patch: basePatch,
            p_reason: resolutionMemo || `현장 제보 반영 (제보 ${reportId})`,
            p_changed_by: staff.name,
          });
          if (corrErr) {
            throw new Error(`잠긴 문항 정정 실패: ${corrErr.message}`);
          }
          await staff.db.from("question_db").update(v21MetaOnly).eq("question_id", questionId);
        } else if (updV21.error) {
          const updBase = await staff.db
            .from("question_db")
            .update(basePatch)
            .eq("question_id", questionId);
          if (updBase.error) {
            throw new Error(`question_db 수정 실패: ${updBase.error.message}`);
          }
        }
      }

      // 2) textbook_question.answer 동시 갱신 (숙제 채점이 구 정답을 참조하지 않도록 동기화)
      await staff.db
        .from("textbook_question")
        .update({ answer: newAnswer })
        .eq("question_id", questionId);
      if (/^\d+$/.test(questionId)) {
        await staff.db
          .from("textbook_question")
          .update({ answer: newAnswer })
          .eq("tq_id", Number(questionId));
      }

      // 3) 제보 상태 완료(CONFIRMED_FIXED) 처리
      let repUpd = staff.db
        .from("question_field_dispute_report")
        .update({
          status: "CONFIRMED_FIXED",
          resolved_by: staff.name,
          resolved_at: nowIso,
        });

      if (resolveAllForQuestion) {
        repUpd = repUpd.eq("question_id", questionId).eq("status", "OPEN");
      } else {
        repUpd = repUpd.eq("report_id", reportId);
      }

      const { error: repErr } = await repUpd;
      if (repErr) throw new Error(repErr.message);

      // 이미 닫혔던 단일 건 재확정인 경우에도 본인 report_id 보장
      await staff.db
        .from("question_field_dispute_report")
        .update({
          status: "CONFIRMED_FIXED",
          resolved_by: staff.name,
          resolved_at: nowIso,
        })
        .eq("report_id", reportId);

      return NextResponse.json({ success: true });
    }

    if (action === "reject") {
      const { error: rejErr } = await staff.db
        .from("question_field_dispute_report")
        .update({
          status: "REJECTED",
          resolved_by: staff.name,
          resolved_at: nowIso,
        })
        .eq("report_id", reportId);

      if (rejErr) throw new Error(rejErr.message);

      // 해당 문항에 열린 제보가 더 이상 없고 NEEDS_HUMAN 상태였으면 HUMAN_RESOLVED로 정리
      if (questionId) {
        try {
          const { count } = await staff.db
            .from("question_field_dispute_report")
            .select("report_id", { count: "exact", head: true })
            .eq("question_id", questionId)
            .eq("status", "OPEN");
          if ((count || 0) === 0) {
            await staff.db
              .from("question_db")
              .update({
                answer_verification_status: "HUMAN_RESOLVED",
                answer_verified_at: nowIso,
                answer_verified_by: staff.name,
              })
              .eq("question_id", questionId)
              .eq("answer_verification_status", "NEEDS_HUMAN");
          }
        } catch {}
      }

      return NextResponse.json({ success: true });
    }

    if (action === "reopen") {
      const { error: openErr } = await staff.db
        .from("question_field_dispute_report")
        .update({
          status: "OPEN",
          resolved_by: null,
          resolved_at: null,
        })
        .eq("report_id", reportId);
      if (openErr) throw new Error(openErr.message);
      return NextResponse.json({ success: true });
    }

    return NextResponse.json({ success: false, error: "지원하지 않는 action입니다." }, { status: 400 });
  } catch (err: unknown) {
    console.error("[question-disputes PATCH]", err);
    const msg = err instanceof Error ? err.message : "제보 처리 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
