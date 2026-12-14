// src/app/api/bridge/board/context/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  maskStudentNameForBoard,
  recordBridgeAuditLog,
  requireBridgeCaller,
} from "@/lib/bridge/boardBridgeServer";
import {
  filterNonConfidentialQids,
  isConfidentialQuestionObj,
} from "@/lib/confidentialExamGuard";
import {
  fetchSupersededLineageInfo,
  filterLatestQuestionsAcrossPool,
} from "@/lib/questionLatestVersionFilter";

const ENDED_ENROLLMENT_STATUSES = new Set(["수강종료", "종료", "퇴원", "취소"]);

export async function GET(req: NextRequest) {
  const sp = req.nextUrl.searchParams;
  const scope = String(sp.get("scope") || "classes").toLowerCase();
  const privacy = String(sp.get("privacy") || "board").toLowerCase(); // 'board'(기본 마스킹) | 'teacher'(실명)

  const auth = await requireBridgeCaller(req, {
    tenantId: sp.get("tenantId"),
    boardAcademyId: sp.get("boardAcademyId"),
    businessNumber: sp.get("businessNumber"),
    instructorId: sp.get("instructorId"),
  });

  if (!auth.ok) {
    return NextResponse.json(
      { success: false, error: auth.error },
      { status: auth.status }
    );
  }

  const { supabaseAdmin, caller } = auth;
  const tenantId = caller.tenant.tenantId;
  const includeFullName = privacy === "teacher";

  const responsePayload: Record<string, unknown> = {
    success: true,
    tenant: caller.tenant,
    privacyMode: includeFullName ? "teacher" : "board",
  };

  // 1) 학원 반 + 수강생 명단 조회 (scope=classes | all)
  if (scope === "classes" || scope === "all") {
    const includeAllClasses =
      sp.get("includeAllClasses") === "1" && caller.isBranchAdmin;

    let classQuery = supabaseAdmin
      .from("class")
      .select("class_id, name, instructor_id, tenant_id")
      .eq("tenant_id", tenantId)
      .order("name", { ascending: true });

    if (!includeAllClasses && caller.instructorId && !caller.isBranchAdmin) {
      classQuery = classQuery.eq("instructor_id", caller.instructorId);
    }

    const { data: classRows, error: classErr } = await classQuery;
    if (classErr) {
      return NextResponse.json(
        { success: false, error: `반 목록 조회 실패: ${classErr.message}` },
        { status: 500 }
      );
    }

    const classes = classRows || [];
    const classIds = classes.map((c: any) => c.class_id).filter(Boolean);

    const studentsByClass = new Map<
      string,
      Array<{
        studentId: string;
        displayName: string;
        maskedName: string;
        grade: string | null;
      }>
    >();

    if (classIds.length > 0) {
      const { data: enrollRows } = await supabaseAdmin
        .from("enrollment")
        .select(
          "class_id, status, end_date, student:student_id(student_id, name, grade, status, tenant_id)"
        )
        .in("class_id", classIds);

      for (const e of enrollRows || []) {
        const stStatus = String((e as any).status || "").trim();
        if (ENDED_ENROLLMENT_STATUSES.has(stStatus) || (e as any).end_date) {
          continue;
        }
        const stuRaw = Array.isArray((e as any).student)
          ? (e as any).student[0]
          : (e as any).student;
        if (!stuRaw || !stuRaw.student_id) continue;
        if (stuRaw.tenant_id && String(stuRaw.tenant_id) !== tenantId) continue;
        if (["퇴원", "휴원"].includes(String(stuRaw.status || "").trim())) continue;

        const cid = String((e as any).class_id);
        const rawName = String(stuRaw.name || "");
        const masked = maskStudentNameForBoard(rawName);
        const list = studentsByClass.get(cid) || [];
        list.push({
          studentId: String(stuRaw.student_id),
          displayName: includeFullName ? rawName : masked,
          maskedName: masked,
          grade: stuRaw.grade ? String(stuRaw.grade) : null,
        });
        studentsByClass.set(cid, list);
      }
    }

    responsePayload.classes = classes.map((c: any) => {
      const cid = String(c.class_id);
      const roster = (studentsByClass.get(cid) || []).sort((a, b) =>
        a.displayName.localeCompare(b.displayName, "ko")
      );
      return {
        classId: cid,
        name: String(c.name || ""),
        instructorId: c.instructor_id ? String(c.instructor_id) : null,
        studentCount: roster.length,
        students: roster,
      };
    });
  }

  // 2) 전자칠판 수업용 문항 · 사고력 분류 조회 (scope=questions | all — 대외비 진단/입학 문항 원천 차단)
  if (scope === "questions" || scope === "all") {
    const rawIdsParam = String(sp.get("questionIds") || "").trim();
    const pdfSource = String(sp.get("pdfSource") || "").trim();
    const pageNum = sp.get("page") ? Number(sp.get("page")) : null;
    const thkCategoryId = String(sp.get("thkCategoryId") || "").trim();
    const limit = Math.min(Math.max(Number(sp.get("limit") || 30), 1), 100);

    let qRows: any[] = [];

    if (rawIdsParam) {
      const requestedIds = rawIdsParam
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 100);
      const safeIds = await filterNonConfidentialQids(supabaseAdmin, requestedIds);
      if (safeIds.length > 0) {
        const { data } = await supabaseAdmin
          .from("question_db")
          .select(
            "question_id, item_id, taxonomy_id, sub_taxonomy_id, thk_taxonomy_id, difficulty, solving_probability, pdf_source, final_printed_page, detected_page_num, question_number, question_1, image_1_url, answer_1, step_1_concept, step_2_approach, step_3_solution"
          )
          .in("question_id", safeIds);
        qRows = (data || []).filter((q) => !isConfidentialQuestionObj(q));
      }
    } else if (pdfSource || thkCategoryId) {
      let qQuery = supabaseAdmin
        .from("question_db")
        .select(
          "question_id, origin_question_id, book_name, source_book_name, item_id, taxonomy_id, sub_taxonomy_id, thk_taxonomy_id, difficulty, solving_probability, pdf_source, final_printed_page, detected_page_num, question_number, sub_num, sub_sub_num, question_1, image_1_url, answer_1, step_1_concept, step_2_approach, step_3_solution, created_at, is_hidden"
        )
        .or("is_hidden.is.null,is_hidden.eq.false")
        .limit(Math.min(limit * 3, 300));

      if (pdfSource) {
        qQuery = qQuery.ilike("pdf_source", `%${pdfSource}%`);
      }
      if (pageNum !== null && Number.isFinite(pageNum)) {
        qQuery = qQuery.or(
          `final_printed_page.eq.${pageNum},detected_page_num.eq.${pageNum}`
        );
      }
      if (thkCategoryId) {
        qQuery = qQuery.eq("thk_taxonomy_id", thkCategoryId);
      }

      const [{ data }, lineageInfo] = await Promise.all([
        qQuery,
        fetchSupersededLineageInfo(supabaseAdmin),
      ]);
      const candidates = filterLatestQuestionsAcrossPool(
        (data || []).filter((q) => !isConfidentialQuestionObj(q)),
        {
          allowOldEdition: pdfSource.includes("구판"),
          lineage: lineageInfo,
        }
      ).slice(0, limit);
      const safeIds = new Set(
        await filterNonConfidentialQids(
          supabaseAdmin,
          candidates.map((c) => String(c.question_id))
        )
      );
      qRows = candidates.filter((c) => safeIds.has(String(c.question_id)));
    }

    responsePayload.questions = qRows;

    if (sp.get("includeThinkingCategories") === "1") {
      const { data: thkRows } = await supabaseAdmin
        .from("thinking_category")
        .select("category_id, depth1, depth2, depth3, full_path, sort_order")
        .eq("is_active", true)
        .order("sort_order", { ascending: true });
      responsePayload.thinkingCategories = thkRows || [];
    }
  }

  await recordBridgeAuditLog(supabaseAdmin, {
    eventType: "BOARD_CONTEXT_READ",
    tenantId,
    instructorId: caller.instructorId,
    boardAcademyId: caller.tenant.boardAcademyId,
    clientIp: caller.clientIp,
    summary: { scope, privacyMode: includeFullName ? "teacher" : "board" },
  });

  return NextResponse.json(responsePayload);
}
