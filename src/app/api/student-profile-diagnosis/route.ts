// src/app/api/student-profile-diagnosis/route.ts
import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { getClinicServiceClient } from "@/lib/clinicServerClients";
import { fetchQuestionsWithFallback } from "@/lib/examItemIntegrity";
import {
  computeStage0ProfileFallback,
  extractWrongHandwritingImages,
  isHandwritingImageValue,
  isMissingStage0SchemaError,
  parseWrongAttemptsList,
  type DisagreementReason,
  type DiagnosisVerdict,
  type EvidenceQuestionItem,
  type FeedbackScope,
  type FieldIssueType,
  type Stage0ValidationMetrics,
  type WrongHandwritingImageItem,
} from "@/lib/studentProfileDiagnosis";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface VerifiedInstructor {
  instructorId: string;
  name: string;
  roleUpper: string;
  tenantId: string | null;
  isSuperOrHq: boolean;
  canViewDiagnosisProfile: boolean;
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

async function verifyStaffAndStudentAccess(
  req: NextRequest,
  studentId: string
): Promise<
  | { ok: true; staff: VerifiedInstructor; studentTenantId: string | null }
  | { ok: false; status: number; error: string }
> {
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
    return { ok: false, status: 401, error: "만료되었거나 유효하지 않은 세션입니다." };
  }

  const { data: inst, error: instErr } = await db
    .from("instructor")
    .select("instructor_id, name, role, position, status, tenant_id")
    .eq("instructor_id", userId)
    .maybeSingle();

  if (instErr || !inst) {
    return { ok: false, status: 403, error: "교직원 전용 기능입니다." };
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

  const { data: stu, error: stuErr } = await db
    .from("student")
    .select("student_id, tenant_id")
    .eq("student_id", studentId)
    .maybeSingle();

  if (stuErr || !stu) {
    return { ok: false, status: 404, error: "학생 정보를 찾을 수 없습니다." };
  }

  if (!isSuperOrHq && inst.tenant_id && stu.tenant_id && inst.tenant_id !== stu.tenant_id) {
    return { ok: false, status: 403, error: "다른 지점 학생의 진단은 조회할 수 없습니다." };
  }

  let canViewDiagnosisProfile = isSuperOrHq;
  if (!canViewDiagnosisProfile && inst.tenant_id && roleUpper) {
    try {
      const { data: permRow } = await db
        .from("tenant_role_permissions")
        .select("allowed_menus")
        .eq("tenant_id", inst.tenant_id)
        .eq("role_name", roleUpper)
        .maybeSingle();
      const menus = Array.isArray(permRow?.allowed_menus) ? permRow.allowed_menus : [];
      if (menus.includes("action_view_diagnosis_profile")) {
        canViewDiagnosisProfile = true;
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
      canViewDiagnosisProfile,
      db,
    },
    studentTenantId: stu.tenant_id ? String(stu.tenant_id) : null,
  };
}

async function fetchValidationMetrics(
  db: SupabaseClient,
  tenantId: string | null
): Promise<Stage0ValidationMetrics | null> {
  try {
    let q = db.from("v_stage0_validation_metrics").select("*");
    if (tenantId) q = q.eq("tenant_id", tenantId);
    const { data, error } = await q;
    if (error || !data || data.length === 0) {
      return {
        total_feedback_count: 0,
        validated_student_count: 0,
        accurate_count: 0,
        partial_count: 0,
        inaccurate_count: 0,
        exact_agreement_pct: null,
        weighted_agreement_pct: null,
        answer_error_feedback_count: 0,
      };
    }
    if (data.length === 1) return data[0] as Stage0ValidationMetrics;
    const tot = data.reduce((s, r: any) => s + (Number(r.total_feedback_count) || 0), 0);
    const valStu = data.reduce((s, r: any) => s + (Number(r.validated_student_count) || 0), 0);
    const acc = data.reduce((s, r: any) => s + (Number(r.accurate_count) || 0), 0);
    const par = data.reduce((s, r: any) => s + (Number(r.partial_count) || 0), 0);
    const inacc = data.reduce((s, r: any) => s + (Number(r.inaccurate_count) || 0), 0);
    const ansErr = data.reduce((s, r: any) => s + (Number(r.answer_error_feedback_count) || 0), 0);
    return {
      total_feedback_count: tot,
      validated_student_count: valStu,
      accurate_count: acc,
      partial_count: par,
      inaccurate_count: inacc,
      exact_agreement_pct: tot > 0 ? Math.round((acc * 1000) / tot) / 10 : null,
      weighted_agreement_pct: tot > 0 ? Math.round(((acc + 0.5 * par) * 1000) / tot) / 10 : null,
      answer_error_feedback_count: ansErr,
    };
  } catch {
    return null;
  }
}

async function loadEvidenceQuestions(
  db: SupabaseClient,
  studentId: string,
  questionIds: string[]
): Promise<EvidenceQuestionItem[]> {
  const cleanQids = Array.from(new Set(questionIds.map((q) => q.trim()).filter(Boolean))).slice(0, 8);
  if (cleanQids.length === 0) return [];
  const targetQidSet = new Set(cleanQids);

  // 1) 문항 본체 (question_db + textbook_question 안전 병합 조회 — page_number 미존재 42703 에러 원천 차단)
  const qById = await fetchQuestionsWithFallback(db, cleanQids);

  // 2) textbook_question 역참조 (직접 question_id 매칭 + 이 학생이 푼 숙제 tq_id의 raw_metadata->>'question_id' 매칭까지 포괄)
  const [{ data: tqDirectRows }, { data: studentAllHwRows }] = await Promise.all([
    db
      .from("textbook_question")
      .select("tq_id, question_id, page_number, question_number")
      .in("question_id", cleanQids),
    db
      .from("student_homework_answer")
      .select("tq_id, question_id, student_input, grading_code, wrong_attempts_log, updated_at, homework_assignment(display_title, homework_title)")
      .eq("student_id", studentId)
      .not("grading_code", "is", null)
      .order("updated_at", { ascending: false })
      .limit(1500),
  ]);

  const tqToQid = new Map<number, string>();
  const tqMetaByQid = new Map<string, { page_number: any; question_number: any }>();

  (tqDirectRows || []).forEach((t: any) => {
    const tqNum = Number(t.tq_id);
    const qStr = String(t.question_id || "").trim();
    if (!Number.isNaN(tqNum) && qStr) {
      tqToQid.set(tqNum, qStr);
      if (!tqMetaByQid.has(qStr) && t.page_number != null) {
        tqMetaByQid.set(qStr, { page_number: t.page_number, question_number: t.question_number });
      }
    }
  });

  // 숙제 답안 중 question_id가 비어 있고 아직 매핑 안 된 tq_id들을 조회해 raw_metadata->>'question_id'까지 역추적
  const unresolvedHwTqIds = Array.from(
    new Set(
      (studentAllHwRows || [])
        .filter((r: any) => !r.question_id && r.tq_id != null && !tqToQid.has(Number(r.tq_id)))
        .map((r: any) => Number(r.tq_id))
        .filter((n) => !Number.isNaN(n))
    )
  ).slice(0, 400);

  if (unresolvedHwTqIds.length > 0) {
    for (let i = 0; i < unresolvedHwTqIds.length; i += 150) {
      const part = unresolvedHwTqIds.slice(i, i + 150);
      const { data: extraTqs } = await db
        .from("textbook_question")
        .select("tq_id, question_id, page_number, question_number, raw_metadata")
        .in("tq_id", part);
      (extraTqs || []).forEach((t: any) => {
        const resolved = String(t.question_id || t.raw_metadata?.question_id || "").trim();
        if (resolved && targetQidSet.has(resolved)) {
          tqToQid.set(Number(t.tq_id), resolved);
          if (!tqMetaByQid.has(resolved) && t.page_number != null) {
            tqMetaByQid.set(resolved, { page_number: t.page_number, question_number: t.question_number });
          }
        }
      });
    }
  }

  // 3) 시험 답안 (이 4~8개 문항에 대한 모든 시도 + 손글씨 이력 조회)
  const matchingTqIdStrings = Array.from(tqToQid.keys()).map((n) => String(n));
  const examLookupIds = Array.from(new Set([...cleanQids, ...matchingTqIdStrings]));

  const exAnsRes = await db
    .from("student_answer")
    .select("question_id, student_input, grading_code, wrong_attempts_log, updated_at, exam_assignment(exam_master(title))")
    .eq("student_id", studentId)
    .in("question_id", examLookupIds)
    .order("updated_at", { ascending: false })
    .limit(80);

  type CandidateAns = {
    student_input: string | null;
    is_handwriting_image: boolean;
    wrong_handwriting_images: WrongHandwritingImageItem[];
    grading_code: string | null;
    wrong_attempts: string[];
    graded_at: string | null;
    source_label: string;
    scoreRank: number;
  };
  const bestAnsByQid = new Map<string, CandidateAns>();
  const extraWrongImgsByQid = new Map<string, WrongHandwritingImageItem[]>();

  const pushExtraImgs = (qid: string, imgs: WrongHandwritingImageItem[]) => {
    if (!imgs.length) return;
    const prev = extraWrongImgsByQid.get(qid) || [];
    const seen = new Set(prev.map((x) => x.image_src));
    imgs.forEach((im) => {
      if (!seen.has(im.image_src)) {
        seen.add(im.image_src);
        prev.push(im);
      }
    });
    extraWrongImgsByQid.set(qid, prev.slice(-4));
  };

  const consider = (qid: string, cand: CandidateAns) => {
    pushExtraImgs(qid, cand.wrong_handwriting_images);
    if (cand.is_handwriting_image && cand.student_input && cand.grading_code && cand.grading_code !== "O") {
      pushExtraImgs(qid, [{ image_src: cand.student_input, at: cand.graded_at }]);
    }
    const prev = bestAnsByQid.get(qid);
    if (!prev || cand.scoreRank > prev.scoreRank) {
      bestAnsByQid.set(qid, cand);
    }
  };

  (exAnsRes.data || []).forEach((r: any) => {
    const rawQ = String(r.question_id || "").trim();
    const qid = targetQidSet.has(rawQ) ? rawQ : tqToQid.get(Number(rawQ)) || "";
    if (!qid || !targetQidSet.has(qid)) return;
    const ea = Array.isArray(r.exam_assignment) ? r.exam_assignment[0] : r.exam_assignment;
    const em = Array.isArray(ea?.exam_master) ? ea.exam_master[0] : ea?.exam_master;
    const inp = r.student_input ? String(r.student_input).trim() : null;
    const hasDirectImg = isHandwritingImageValue(inp);
    const wrongImgs = extractWrongHandwritingImages(r.wrong_attempts_log);
    const hasAnyImg = hasDirectImg || wrongImgs.length > 0;
    const isWrongCode = Boolean(r.grading_code && r.grading_code !== "O");
    const ts = new Date(r.updated_at || 0).getTime();
    consider(qid, {
      student_input: inp,
      is_handwriting_image: hasDirectImg,
      wrong_handwriting_images: wrongImgs,
      grading_code: r.grading_code || null,
      wrong_attempts: parseWrongAttemptsList(r.wrong_attempts_log),
      graded_at: r.updated_at || null,
      source_label: em?.title ? `[시험] ${em.title}` : "시험/클리닉",
      scoreRank: (hasAnyImg ? 1e15 : 0) + (isWrongCode ? 5e14 : 0) + ts,
    });
  });

  (studentAllHwRows || []).forEach((r: any) => {
    const directQ = String(r.question_id || "").trim();
    const qid = targetQidSet.has(directQ) ? directQ : tqToQid.get(Number(r.tq_id)) || "";
    if (!qid || !targetQidSet.has(qid)) return;
    const ha = Array.isArray(r.homework_assignment) ? r.homework_assignment[0] : r.homework_assignment;
    const title = ha?.display_title || ha?.homework_title || "과제";
    const inp = r.student_input ? String(r.student_input).trim() : null;
    const hasDirectImg = isHandwritingImageValue(inp);
    const wrongImgs = extractWrongHandwritingImages(r.wrong_attempts_log);
    const hasAnyImg = hasDirectImg || wrongImgs.length > 0;
    const isWrongCode = Boolean(r.grading_code && r.grading_code !== "O");
    const ts = new Date(r.updated_at || 0).getTime();
    consider(qid, {
      student_input: inp,
      is_handwriting_image: hasDirectImg,
      wrong_handwriting_images: wrongImgs,
      grading_code: r.grading_code || null,
      wrong_attempts: parseWrongAttemptsList(r.wrong_attempts_log),
      graded_at: r.updated_at || null,
      source_label: `[과제] ${String(title).replace(/^\[시스템\]\s*/, "")}`,
      scoreRank: (hasAnyImg ? 1e15 : 0) + (isWrongCode ? 5e14 : 0) + ts,
    });
  });

  // 4) V2 손글씨 오답 판독 로그 & 미해결 현장 오류 제보 건수
  const mistakeByQid = new Map<string, any>();
  try {
    const { data: mRows, error: mErr } = await db
      .from("student_mistake_log")
      .select("question_id, recognized_answer, recognized_work_steps, error_category, canvas_image_path, created_at")
      .eq("student_id", studentId)
      .in("question_id", cleanQids)
      .order("created_at", { ascending: false });
    if (!mErr && mRows) {
      mRows.forEach((m: any) => {
        const k = String(m.question_id);
        if (!mistakeByQid.has(k)) mistakeByQid.set(k, m);
        if (m.canvas_image_path && isHandwritingImageValue(m.canvas_image_path)) {
          pushExtraImgs(k, [{ image_src: String(m.canvas_image_path), at: m.created_at || null }]);
        }
      });
    }
  } catch {}

  const disputeCountByQid = new Map<string, number>();
  try {
    const { data: dRows, error: dErr } = await db
      .from("question_field_dispute_report")
      .select("question_id")
      .in("question_id", cleanQids)
      .eq("status", "OPEN");
    if (!dErr && dRows) {
      dRows.forEach((d: any) => {
        const k = String(d.question_id);
        disputeCountByQid.set(k, (disputeCountByQid.get(k) || 0) + 1);
      });
    }
  } catch {}

  return cleanQids
    .map((qid) => {
      const q = qById.get(qid);
      if (!q) return null;
      const ans = bestAnsByQid.get(qid);
      const ml = mistakeByQid.get(qid);
      const tqMeta = tqMetaByQid.get(qid);
      const inp = ans?.student_input || null;
      const isDirectImg = Boolean(ans?.is_handwriting_image && inp);
      // student_input 자체가 이미 표시될 이미지라면 중복 노출되지 않도록 필터링
      const mergedWrongImgs = (extraWrongImgsByQid.get(qid) || []).filter(
        (im) => !isDirectImg || im.image_src !== inp
      );
      return {
        question_id: qid,
        question: String(q.question || ""),
        image_url: q.image_url ? String(q.image_url) : null,
        answer: String(q.answer || ""),
        official_answer: q.official_answer ? String(q.official_answer) : null,
        answer_verification_status: String(q.answer_verification_status || "UNVERIFIED"),
        difficulty: q.difficulty ? String(q.difficulty) : null,
        solving_probability:
          typeof q.solving_probability === "number" ? q.solving_probability : null,
        book_name: q.book_name || q.source_book_name || null,
        page_number:
          tqMeta?.page_number ??
          q.page_number ??
          q.final_printed_page ??
          q.detected_page_num ??
          null,
        question_number: q.question_number ?? tqMeta?.question_number ?? null,
        student_input: inp,
        is_handwriting_image: isDirectImg,
        wrong_handwriting_images: mergedWrongImgs,
        grading_code: ans?.grading_code || null,
        wrong_attempts: ans?.wrong_attempts || [],
        recognized_answer: ml?.recognized_answer || null,
        recognized_work_steps: ml?.recognized_work_steps || null,
        error_category: ml?.error_category || null,
        graded_at: ans?.graded_at || null,
        source_label: ans?.source_label || "",
        open_dispute_count: disputeCountByQid.get(qid) || 0,
      } satisfies EvidenceQuestionItem;
    })
    .filter((x): x is EvidenceQuestionItem => x !== null);
}

export async function GET(req: NextRequest) {
  try {
    const sp = req.nextUrl.searchParams;
    const studentId = String(sp.get("studentId") || "").trim();
    const mode = String(sp.get("mode") || "profile").trim();
    const lookbackDays = Math.max(14, Math.min(730, Number(sp.get("lookbackDays")) || 120));
    const includeDiagnostic = sp.get("includeDiagnostic") === "1";
    const forceRefresh = sp.get("refresh") === "1";

    if (!studentId) {
      return NextResponse.json({ success: false, error: "studentId가 필요합니다." }, { status: 400 });
    }

    const auth = await verifyStaffAndStudentAccess(req, studentId);
    if (!auth.ok) {
      return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
    }
    const { staff, studentTenantId } = auth;
    if (!staff.canViewDiagnosisProfile) {
      return NextResponse.json(
        {
          success: false,
          error: "학습 프로필 진단은 현재 최고관리자(또는 권한이 부여된 직급)만 열람할 수 있습니다.",
        },
        { status: 403 }
      );
    }

    if (mode === "evidence") {
      const qids = String(sp.get("questionIds") || "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const items = await loadEvidenceQuestions(staff.db, studentId, qids);
      return NextResponse.json({ success: true, items });
    }

    // 1) 캐시 확인 -> 필요 시 SQL RPC(refresh_student_learning_profile) 호출
    const existingRes = await staff.db
      .from("student_profile_summary")
      .select("*")
      .eq("student_id", studentId)
      .maybeSingle();

    if (existingRes.error && isMissingStage0SchemaError(existingRes.error)) {
      const fallback = await computeStage0ProfileFallback(
        staff.db,
        studentId,
        studentTenantId,
        lookbackDays,
        includeDiagnostic
      );
      return NextResponse.json({
        success: true,
        migrationApplied: false,
        summary: fallback.summary,
        nodes: fallback.nodes,
        feedbacks: [],
        validationMetrics: null,
      });
    }

    const existing = existingRes.data;
    const isStale =
      !existing ||
      Number(existing.lookback_days) !== lookbackDays ||
      Boolean(existing.include_diagnostic) !== includeDiagnostic ||
      Date.now() - new Date(existing.computed_at || 0).getTime() > 4 * 3600_000;

    if (forceRefresh || isStale) {
      const rpcRes = await staff.db.rpc("refresh_student_learning_profile", {
        p_student_id: studentId,
        p_lookback_days: lookbackDays,
        p_include_diagnostic: includeDiagnostic,
      });
      if (rpcRes.error && isMissingStage0SchemaError(rpcRes.error)) {
        const fallback = await computeStage0ProfileFallback(
          staff.db,
          studentId,
          studentTenantId,
          lookbackDays,
          includeDiagnostic
        );
        return NextResponse.json({
          success: true,
          migrationApplied: false,
          summary: fallback.summary,
          nodes: fallback.nodes,
          feedbacks: [],
          validationMetrics: null,
        });
      }
      if (rpcRes.error) {
        throw new Error(rpcRes.error.message);
      }
    }

    const [sumRes, nodesRes, fbRes, metrics] = await Promise.all([
      staff.db.from("student_profile_summary").select("*").eq("student_id", studentId).maybeSingle(),
      staff.db
        .from("student_node_mastery")
        .select("*")
        .eq("student_id", studentId)
        .order("mastery_score", { ascending: true }),
      staff.db
        .from("student_diagnosis_feedback")
        .select("*")
        .eq("student_id", studentId)
        .order("updated_at", { ascending: false }),
      fetchValidationMetrics(staff.db, studentTenantId || staff.tenantId),
    ]);

    return NextResponse.json({
      success: true,
      migrationApplied: true,
      summary: sumRes.data,
      nodes: nodesRes.data || [],
      feedbacks: fbRes.data || [],
      validationMetrics: metrics,
    });
  } catch (err: unknown) {
    console.error("[student-profile-diagnosis GET]", err);
    const msg = err instanceof Error ? err.message : "학생 학습 프로필 조회 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const action = String(body?.action || "").trim();
    const studentId = String(body?.studentId || "").trim();

    if (!studentId) {
      return NextResponse.json({ success: false, error: "studentId가 필요합니다." }, { status: 400 });
    }

    const auth = await verifyStaffAndStudentAccess(req, studentId);
    if (!auth.ok) {
      return NextResponse.json({ success: false, error: auth.error }, { status: auth.status });
    }
    const { staff, studentTenantId } = auth;
    const effectiveTenantId = studentTenantId || staff.tenantId;

    if (
      (action === "save_feedback" || action === "save_observation") &&
      !staff.canViewDiagnosisProfile
    ) {
      return NextResponse.json(
        {
          success: false,
          error: "학습 프로필 진단 검증 권한이 없습니다.",
        },
        { status: 403 }
      );
    }

    // 1. "이 진단 맞나요?" 검증 피드백 저장
    if (action === "save_feedback") {
      const targetScope = String(body?.targetScope || "OVERALL") as FeedbackScope;
      const targetKey = String(body?.targetKey || "OVERALL").trim().slice(0, 160);
      const targetLabel = String(body?.targetLabel || "").trim().slice(0, 240);
      const verdict = String(body?.verdict || "") as DiagnosisVerdict;
      const reason = body?.disagreementReason
        ? (String(body.disagreementReason) as DisagreementReason)
        : null;
      const suspectQid = body?.suspectQuestionId
        ? String(body.suspectQuestionId).trim().slice(0, 120)
        : null;
      const comment = body?.teacherComment
        ? String(body.teacherComment).trim().slice(0, 1000)
        : null;
      const snapshotMetrics =
        body?.snapshotMetrics && typeof body.snapshotMetrics === "object"
          ? body.snapshotMetrics
          : {};

      if (!["ACCURATE", "PARTIAL", "INACCURATE"].includes(verdict)) {
        return NextResponse.json({ success: false, error: "유효하지 않은 판정 값입니다." }, { status: 400 });
      }
      if (!["OVERALL", "NODE_MASTERY", "ERROR_HABIT", "HINT_ATTITUDE"].includes(targetScope)) {
        return NextResponse.json({ success: false, error: "유효하지 않은 진단 범위입니다." }, { status: 400 });
      }

      const { error: upErr } = await staff.db.from("student_diagnosis_feedback").upsert(
        {
          student_id: studentId,
          tenant_id: effectiveTenantId,
          target_scope: targetScope,
          target_key: targetKey,
          target_label: targetLabel,
          verdict,
          disagreement_reason: verdict === "ACCURATE" ? null : reason,
          suspect_question_id: verdict === "ACCURATE" ? null : suspectQid,
          teacher_comment: comment,
          snapshot_metrics: snapshotMetrics,
          instructor_id: staff.instructorId,
          instructor_name: staff.name,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "student_id,target_scope,target_key,instructor_id" }
      );

      if (upErr) {
        if (isMissingStage0SchemaError(upErr)) {
          return NextResponse.json(
            {
              success: false,
              error:
                "검증 결과를 저장하려면 Supabase에 20번 마이그레이션(stage0_student_profile_diagnosis.sql)을 먼저 실행해 주세요.",
            },
            { status: 503 }
          );
        }
        throw new Error(upErr.message);
      }

      // 문항 정답·분류 오류 의심 + 특정 문항 지정 시 현장 제보 테이블에도 자동 등재
      if (verdict !== "ACCURATE" && reason === "QUESTION_OR_ANSWER_ERROR" && suspectQid) {
        try {
          await staff.db.from("question_field_dispute_report").insert({
            question_id: suspectQid,
            student_id: studentId,
            tenant_id: effectiveTenantId,
            issue_type: "WRONG_ANSWER",
            report_note: comment || `[진단검증 중 제보] ${targetLabel}`,
            reported_by: staff.instructorId,
            reported_by_name: staff.name,
          });
        } catch {}
      }

      const [fbRes, metrics] = await Promise.all([
        staff.db
          .from("student_diagnosis_feedback")
          .select("*")
          .eq("student_id", studentId)
          .order("updated_at", { ascending: false }),
        fetchValidationMetrics(staff.db, effectiveTenantId),
      ]);

      return NextResponse.json({
        success: true,
        feedbacks: fbRes.data || [],
        validationMetrics: metrics,
      });
    }

    // 2. 선생님 구조화 관찰 태그 & 메모 저장
    if (action === "save_observation") {
      const tags: string[] = Array.isArray(body?.tags)
        ? body.tags
            .map((t: unknown) => String(t || "").trim())
            .filter(Boolean)
            .slice(0, 12)
        : [];
      const memo = String(body?.memo || "").trim().slice(0, 1000);

      const { error: updErr } = await staff.db
        .from("student_profile_summary")
        .update({
          teacher_observation_tags: tags,
          teacher_observation_memo: memo,
          observation_updated_by: staff.instructorId,
          observation_updated_by_name: staff.name,
          observation_updated_at: new Date().toISOString(),
        })
        .eq("student_id", studentId);

      if (updErr) {
        if (isMissingStage0SchemaError(updErr)) {
          return NextResponse.json(
            {
              success: false,
              error:
                "관찰 메모를 저장하려면 Supabase에 20번 마이그레이션(stage0_student_profile_diagnosis.sql)을 먼저 실행해 주세요.",
            },
            { status: 503 }
          );
        }
        throw new Error(updErr.message);
      }

      return NextResponse.json({
        success: true,
        tags,
        memo,
        updatedByName: staff.name,
        updatedAt: new Date().toISOString(),
      });
    }

    // 3. 학원 현장 문항 정답·분류·오탈자 제보 (출판사 검수 대기열 직결)
    if (action === "report_question_issue") {
      const questionId = String(body?.questionId || "").trim();
      const issueType = String(body?.issueType || "WRONG_ANSWER") as FieldIssueType;
      const currentDbAnswer = body?.currentDbAnswer ? String(body.currentDbAnswer).trim().slice(0, 240) : null;
      const suggestedAnswer = body?.suggestedAnswer ? String(body.suggestedAnswer).trim().slice(0, 240) : null;
      const reportNote = String(body?.reportNote || "").trim().slice(0, 1000);

      if (!questionId) {
        return NextResponse.json({ success: false, error: "문항 ID가 필요합니다." }, { status: 400 });
      }
      if (!["WRONG_ANSWER", "TYPO_OR_IMAGE", "WRONG_TAXONOMY", "AMBIGUOUS_GRADING", "OTHER"].includes(issueType)) {
        return NextResponse.json({ success: false, error: "유효하지 않은 제보 유형입니다." }, { status: 400 });
      }

      const { error: insErr } = await staff.db.from("question_field_dispute_report").insert({
        question_id: questionId,
        student_id: studentId,
        tenant_id: effectiveTenantId,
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
                "문항 오류 제보를 저장하려면 Supabase에 20번 마이그레이션(stage0_student_profile_diagnosis.sql)을 먼저 실행해 주세요.",
            },
            { status: 503 }
          );
        }
        throw new Error(insErr.message);
      }

      // V2.1 정답 검증 컬럼이 존재하고 아직 미검증(UNVERIFIED) 상태면 출판 검수 대기열(answer_verification_queue)로 자동 편입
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
    }

    return NextResponse.json({ success: false, error: "지원하지 않는 action입니다." }, { status: 400 });
  } catch (err: unknown) {
    console.error("[student-profile-diagnosis POST]", err);
    const msg = err instanceof Error ? err.message : "요청 처리 중 오류가 발생했습니다.";
    return NextResponse.json({ success: false, error: msg }, { status: 500 });
  }
}
