// src/app/actions/auth.ts
"use server";

import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { resolveVerifiedStaffCaller } from "@/lib/serverTenant";
import { invalidateStaffActiveStatusCache } from "@/lib/staffSessionServer";
import { runRealtimeQuestionCalibration } from "@/lib/questionRateCalibrationServer";
import {
  getCleanSupabaseServiceRoleKey,
  getCleanSupabaseUrl,
} from "@/lib/supabaseEnvSanitizer";

const getAdminClient = () =>
  createClient(
    getCleanSupabaseUrl(),
    getCleanSupabaseServiceRoleKey(),
    { auth: { persistSession: false, autoRefreshToken: false } }
  );

const safeParseIds = (raw: any): number[] => {
  if (!raw) return [];
  try {
    let val = raw;
    if (typeof val === "string") {
      if (val === "null" || val.trim() === "") return [];
      val = JSON.parse(val);
    }
    if (Array.isArray(val)) return val.map(Number).filter((n) => !Number.isNaN(n));
  } catch {
    // 파싱 실패 시 빈 배열 반환
  }
  return [];
};

async function getCallerTenant(clientTenantId?: string): Promise<{
  callerTenant: string;
  isSuperCaller: boolean;
}> {
  const verified = await resolveVerifiedStaffCaller(clientTenantId);
  if (!verified) {
    return { callerTenant: "", isSuperCaller: false };
  }
  const callerTenant =
    verified.effectiveTenantId || (verified.isSuperAdmin ? "hq" : "");
  return {
    callerTenant,
    isSuperCaller: verified.isSuperAdmin,
  };
}

async function verifyClassAndResolveTenant(
  supabaseAdmin: SupabaseClient,
  classId: string,
  clientTenantId?: string
): Promise<{ ok: true; resolvedTenantId: string | null } | { ok: false; message: string }> {
  if (!classId) {
    return { ok: false, message: "반(class_id) 정보가 없습니다." };
  }

  const { callerTenant, isSuperCaller } = await getCallerTenant(clientTenantId);
  if (!callerTenant && !isSuperCaller) {
    return { ok: false, message: "로그인 지점 정보가 없습니다. 다시 로그인해 주세요." };
  }

  const { data: classRow, error: classErr } = await supabaseAdmin
    .from("class")
    .select("class_id, tenant_id")
    .eq("class_id", classId)
    .maybeSingle();

  if (classErr) {
    return { ok: false, message: `반 정보 확인 실패: ${classErr.message}` };
  }
  if (!classRow) {
    return { ok: false, message: "존재하지 않는 반입니다." };
  }

  const classTenantId = classRow.tenant_id ? String(classRow.tenant_id).trim() : null;

  if (
    !isSuperCaller &&
    classTenantId &&
    classTenantId !== callerTenant
  ) {
    return { ok: false, message: "타 지점의 반 진도/과제는 변경할 수 없습니다." };
  }

  const resolvedTenantId =
    classTenantId || (callerTenant && callerTenant !== "hq" ? callerTenant : null);

  return { ok: true, resolvedTenantId };
}

// homework_assignment / student_homework_result 테이블은 별도 tenant_id 컬럼 없이
// class_id(→ class.tenant_id) 및 student_id(→ student.tenant_id)로 소속 지점을 식별합니다.
async function insertHomeworkAssignmentSafe(
  supabaseAdmin: SupabaseClient,
  payload: Record<string, any>,
  _resolvedTenantId?: string | null
): Promise<{ homework_id: number }> {
  void _resolvedTenantId;
  const { data, error } = await supabaseAdmin
    .from("homework_assignment")
    .insert(payload)
    .select("homework_id")
    .single();

  if (error || !data) throw error || new Error("homework_assignment 생성 실패");
  return data as { homework_id: number };
}

async function insertStudentHomeworkResultSafe(
  supabaseAdmin: SupabaseClient,
  payload: Record<string, any>,
  _resolvedTenantId?: string | null
): Promise<void> {
  void _resolvedTenantId;
  const { error } = await supabaseAdmin.from("student_homework_result").insert(payload);
  if (error) throw error;
}

function computeNextSessionDueDate(
  kstNowMs: number,
  scheduleInfo?: { days: string[]; holidays: string[]; extras: string[] }
): string {
  const days = scheduleInfo?.days || [];
  const holidays = scheduleInfo?.holidays || [];
  const extras = scheduleInfo?.extras || [];

  const getFallback = () => {
    const fbDate = new Date(kstNowMs + 7 * 24 * 3600000);
    return `${fbDate.getUTCFullYear()}-${String(fbDate.getUTCMonth() + 1).padStart(2, "0")}-${String(
      fbDate.getUTCDate()
    ).padStart(2, "0")}T22:00:00+09:00`;
  };

  if (days.length === 0 && extras.length === 0) return getFallback();

  const DAY_LABELS = ["일", "월", "화", "수", "목", "금", "토"];
  let cursorMs = kstNowMs;

  for (let i = 1; i <= 30; i++) {
    cursorMs += 24 * 3600000;
    const targetDate = new Date(cursorMs);
    const ty = targetDate.getUTCFullYear();
    const tm = String(targetDate.getUTCMonth() + 1).padStart(2, "0");
    const td = String(targetDate.getUTCDate()).padStart(2, "0");
    const ymd = `${ty}-${tm}-${td}`;
    const dayLabel = DAY_LABELS[targetDate.getUTCDay()];

    if (extras.includes(ymd) || (days.includes(dayLabel) && !holidays.includes(ymd))) {
      return `${ymd}T22:00:00+09:00`;
    }
  }
  return getFallback();
}

async function cancelProgressOnServer(
  supabaseAdmin: SupabaseClient,
  classId: string,
  tqIds: number[],
  targetStudentIds: string[]
) {
  if (!tqIds.length || !classId || !targetStudentIds.length) return;

  const tqSet = new Set<number>(tqIds);
  const targetStuSet = new Set<string>(targetStudentIds);

  const { data: assignments, error: getErr } = await supabaseAdmin
    .from("homework_assignment")
    .select("homework_id, target_questions, homework_title, target_student_id")
    .eq("class_id", classId);

  if (getErr) throw getErr;
  if (!assignments || assignments.length === 0) return;

  const relevantHws = assignments.filter(
    (hw: any) => !hw.target_student_id || targetStuSet.has(hw.target_student_id)
  );
  if (relevantHws.length === 0) return;

  const hwIds = relevantHws.map((hw: any) => hw.homework_id);
  const allResults: any[] = [];
  for (let i = 0; i < hwIds.length; i += 200) {
    const chunk = hwIds.slice(i, i + 200);
    const { data: resRows, error: resErr } = await supabaseAdmin
      .from("student_homework_result")
      .select("hw_result_id, homework_id, student_id, completed_tq_ids")
      .in("homework_id", chunk);
    if (resErr) throw resErr;
    if (resRows) allResults.push(...resRows);
  }

  const resultsByHw = new Map<number, any[]>();
  allResults.forEach((r) => {
    const arr = resultsByHw.get(r.homework_id) || [];
    arr.push(r);
    resultsByHw.set(r.homework_id, arr);
  });

  for (const hw of relevantHws) {
    const hwResults = resultsByHw.get(hw.homework_id) || [];

    for (const r of hwResults) {
      if (!targetStuSet.has(r.student_id)) continue;
      const comp = safeParseIds(r.completed_tq_ids);
      const newComp = comp.filter((id: number) => !tqSet.has(id));
      if (newComp.length !== comp.length) {
        const { error: updErr } = await supabaseAdmin
          .from("student_homework_result")
          .update({ completed_tq_ids: newComp })
          .eq("hw_result_id", r.hw_result_id);
        if (updErr) throw updErr;
        r.completed_tq_ids = newComp;
      }
    }

    if (hw.target_student_id !== null && targetStuSet.has(hw.target_student_id)) {
      const tqArr = safeParseIds(hw.target_questions);
      const remaining = tqArr.filter((id: number) => !tqSet.has(id));
      const targetChanged = remaining.length !== tqArr.length;

      let allResultsEmpty = true;
      hwResults.forEach((r) => {
        if (safeParseIds(r.completed_tq_ids).length > 0) allResultsEmpty = false;
      });

      if (
        remaining.length === 0 &&
        allResultsEmpty &&
        hw.homework_title !== "[시스템] 수업 진도 완료 기록"
      ) {
        await supabaseAdmin.from("student_homework_result").delete().eq("homework_id", hw.homework_id);
        const { error: delHwErr } = await supabaseAdmin
          .from("homework_assignment")
          .delete()
          .eq("homework_id", hw.homework_id);
        if (delHwErr) throw delHwErr;
      } else if (targetChanged) {
        const { error: updHwErr } = await supabaseAdmin
          .from("homework_assignment")
          .update({ target_questions: remaining })
          .eq("homework_id", hw.homework_id);
        if (updHwErr) throw updHwErr;
      }
    }
  }
}

async function syncProgressExclusionsOnServer(
  supabaseAdmin: SupabaseClient,
  classId: string,
  tqIds: number[],
  studentIds: string[],
  mode: "ADD" | "REMOVE"
) {
  if (!tqIds.length || !studentIds.length || !classId) return;

  if (mode === "ADD") {
    const rows = studentIds.flatMap((sId) =>
      tqIds.map((tq_id) => ({ class_id: classId, student_id: sId, tq_id }))
    );
    for (let i = 0; i < rows.length; i += 500) {
      const { error } = await supabaseAdmin
        .from("progress_exclusion")
        .upsert(rows.slice(i, i + 500), {
          onConflict: "class_id,student_id,tq_id",
          ignoreDuplicates: true,
        });
      if (error) {
        console.warn("progress_exclusion 저장 경고(무시 가능):", error.message);
        return;
      }
    }
  } else {
    for (let i = 0; i < tqIds.length; i += 200) {
      const { error } = await supabaseAdmin
        .from("progress_exclusion")
        .delete()
        .eq("class_id", classId)
        .in("student_id", studentIds)
        .in("tq_id", tqIds.slice(i, i + 200));
      if (error) {
        console.warn("progress_exclusion 삭제 경고(무시 가능):", error.message);
        return;
      }
    }
  }
}

async function markProgressCompleteOnServer(
  supabaseAdmin: SupabaseClient,
  classId: string,
  bookId: string,
  tqIds: number[],
  targetStudentIds: string[],
  resolvedTenantId: string | null
) {
  if (!tqIds.length || !bookId || !targetStudentIds.length) return;

  const { data: existingHws, error: existingErr } = await supabaseAdmin
    .from("homework_assignment")
    .select("homework_id, target_student_id")
    .eq("class_id", classId)
    .eq("book_id", bookId)
    .in("target_student_id", targetStudentIds)
    .eq("homework_title", "[시스템] 수업 진도 완료 기록");

  if (existingErr) throw existingErr;

  const hwIdByStudent = new Map<string, number>();
  (existingHws || []).forEach((row: any) => {
    if (row.target_student_id && !hwIdByStudent.has(row.target_student_id)) {
      hwIdByStudent.set(row.target_student_id, row.homework_id);
    }
  });

  await Promise.all(
    targetStudentIds.map(async (sId) => {
      let hwId = hwIdByStudent.get(sId);
      if (!hwId) {
        const ins = await insertHomeworkAssignmentSafe(
          supabaseAdmin,
          {
            book_id: bookId,
            target_questions: [],
            due_date: "2099-12-31T22:00:00+09:00",
            homework_title: "[시스템] 수업 진도 완료 기록",
            class_id: classId,
            target_student_id: sId,
          },
          resolvedTenantId
        );
        hwId = ins.homework_id;
      }

      const { data: res, error: resFetchErr } = await supabaseAdmin
        .from("student_homework_result")
        .select("hw_result_id, completed_tq_ids")
        .eq("homework_id", hwId)
        .eq("student_id", sId)
        .maybeSingle();

      if (resFetchErr) throw resFetchErr;

      const nowIso = new Date().toISOString();
      if (res) {
        const comp = safeParseIds(res.completed_tq_ids);
        const newComp = Array.from(new Set([...comp, ...tqIds]));
        const { error: updErr } = await supabaseAdmin
          .from("student_homework_result")
          .update({ completed_tq_ids: newComp, status: "채점완료", checked_at: nowIso })
          .eq("hw_result_id", res.hw_result_id);
        if (updErr) throw updErr;
      } else {
        await insertStudentHomeworkResultSafe(
          supabaseAdmin,
          {
            homework_id: hwId,
            student_id: sId,
            status: "채점완료",
            completed_tq_ids: tqIds,
            checked_at: nowIso,
          },
          resolvedTenantId
        );
      }
    })
  );
}

async function saveHomeworkOnServer(
  supabaseAdmin: SupabaseClient,
  classId: string,
  bookId: string,
  tqIds: number[],
  isWorkbook: boolean,
  targetStudentIds: string[],
  scheduleInfo: { days: string[]; holidays: string[]; extras: string[] } | undefined,
  resolvedTenantId: string | null
) {
  if (!tqIds.length || !bookId || !targetStudentIds.length) return;

  const kstNowMs = Date.now() + 9 * 3600000;
  const kstNowDate = new Date(kstNowMs);
  const y = kstNowDate.getUTCFullYear();
  const m = String(kstNowDate.getUTCMonth() + 1).padStart(2, "0");
  const d = String(kstNowDate.getUTCDate()).padStart(2, "0");
  const dateStr = `${y}-${m}-${d}`;
  const expectedTitle = `[시스템] ${isWorkbook ? "워크북 과제" : "본교재 과제"} (${dateStr})`;
  const nextSessionStr = computeNextSessionDueDate(kstNowMs, scheduleInfo);

  const { data: todayHws, error: todayErr } = await supabaseAdmin
    .from("homework_assignment")
    .select("homework_id, target_questions, target_student_id, homework_title, due_date")
    .eq("class_id", classId)
    .eq("book_id", bookId)
    .not("homework_title", "eq", "[시스템] 수업 진도 완료 기록")
    .gte("created_at", `${dateStr}T00:00:00+09:00`)
    .lte("created_at", `${dateStr}T23:59:59.999+09:00`);

  if (todayErr) throw todayErr;

  const individualHws = (todayHws || []).filter((hw: any) => hw.target_student_id !== null);
  const baseDueDate = individualHws.length > 0 ? individualHws[0].due_date : nextSessionStr;

  const indHwIds = individualHws.map((hw: any) => hw.homework_id);
  const statusMapByHwStu = new Map<string, string>();
  if (indHwIds.length > 0) {
    const { data: resRows } = await supabaseAdmin
      .from("student_homework_result")
      .select("homework_id, student_id, status")
      .in("homework_id", indHwIds)
      .in("student_id", targetStudentIds);

    (resRows || []).forEach((r: any) => {
      statusMapByHwStu.set(`${r.homework_id}_${r.student_id}`, r.status);
    });
  }

  await Promise.all(
    targetStudentIds.map(async (stuId) => {
      const indHwsForStudent = individualHws.filter((hw: any) => hw.target_student_id === stuId);
      let targetHwToMerge: any = null;

      for (const hw of indHwsForStudent) {
        const st = statusMapByHwStu.get(`${hw.homework_id}_${stuId}`);
        if (st && !["채점완료", "제출완료", "완료", "최종완료"].includes(st)) {
          targetHwToMerge = hw;
          break;
        }
      }

      if (targetHwToMerge) {
        const existingInd = safeParseIds(targetHwToMerge.target_questions);
        const combinedTqs = Array.from(new Set([...existingInd, ...tqIds]));

        const { error: updErr } = await supabaseAdmin
          .from("homework_assignment")
          .update({ target_questions: combinedTqs, due_date: baseDueDate })
          .eq("homework_id", targetHwToMerge.homework_id);
        if (updErr) throw updErr;
      } else {
        const insData = await insertHomeworkAssignmentSafe(
          supabaseAdmin,
          {
            book_id: bookId,
            target_questions: tqIds,
            class_id: classId,
            target_student_id: stuId,
            due_date: baseDueDate,
            homework_title: expectedTitle,
          },
          resolvedTenantId
        );

        await insertStudentHomeworkResultSafe(
          supabaseAdmin,
          {
            homework_id: insData.homework_id,
            student_id: stuId,
            status: "미제출",
            completed_tq_ids: [],
          },
          resolvedTenantId
        );
      }
    })
  );
}

interface ApplyProgressBatchParams {
  actionType: string;
  classId: string;
  mainBookId?: string;
  wbBookId?: string;
  mainIds: number[];
  wbIds: number[];
  targetStudentIds: string[];
  scheduleInfo?: {
    days: string[];
    holidays: string[];
    extras: string[];
  };
  clientTenantId?: string;
}

export async function applyProgressBatchAction(params: ApplyProgressBatchParams) {
  const supabaseAdmin = getAdminClient();

  try {
    const {
      actionType,
      classId,
      mainBookId,
      wbBookId,
      mainIds = [],
      wbIds = [],
      targetStudentIds = [],
      scheduleInfo,
      clientTenantId,
    } = params;

    if (!targetStudentIds.length || (!mainIds.length && !wbIds.length)) {
      return { success: true };
    }

    const authCheck = await verifyClassAndResolveTenant(supabaseAdmin, classId, clientTenantId);
    if (!authCheck.ok) {
      return { success: false, message: authCheck.message };
    }
    const { resolvedTenantId } = authCheck;

    const allIds = Array.from(new Set([...mainIds, ...wbIds]));

    await cancelProgressOnServer(supabaseAdmin, classId, allIds, targetStudentIds);

    if (actionType === "CANCEL") {
      await syncProgressExclusionsOnServer(supabaseAdmin, classId, allIds, targetStudentIds, "ADD");
    } else {
      await syncProgressExclusionsOnServer(
        supabaseAdmin,
        classId,
        allIds,
        targetStudentIds,
        "REMOVE"
      );
    }

    if (actionType === "DONE_AND_WB_HW") {
      if (mainIds.length > 0 && mainBookId) {
        await markProgressCompleteOnServer(
          supabaseAdmin,
          classId,
          mainBookId,
          mainIds,
          targetStudentIds,
          resolvedTenantId
        );
      }
      if (wbIds.length > 0 && wbBookId) {
        await saveHomeworkOnServer(
          supabaseAdmin,
          classId,
          wbBookId,
          wbIds,
          true,
          targetStudentIds,
          scheduleInfo,
          resolvedTenantId
        );
      }
    } else if (actionType === "MAIN_HW_AND_WB_HW") {
      if (mainIds.length > 0 && mainBookId) {
        await saveHomeworkOnServer(
          supabaseAdmin,
          classId,
          mainBookId,
          mainIds,
          false,
          targetStudentIds,
          scheduleInfo,
          resolvedTenantId
        );
      }
      if (wbIds.length > 0 && wbBookId) {
        await saveHomeworkOnServer(
          supabaseAdmin,
          classId,
          wbBookId,
          wbIds,
          true,
          targetStudentIds,
          scheduleInfo,
          resolvedTenantId
        );
      }
    } else if (actionType === "DONE_ONLY") {
      if (mainIds.length > 0 && mainBookId) {
        await markProgressCompleteOnServer(
          supabaseAdmin,
          classId,
          mainBookId,
          mainIds,
          targetStudentIds,
          resolvedTenantId
        );
      }
      if (wbIds.length > 0 && wbBookId) {
        await markProgressCompleteOnServer(
          supabaseAdmin,
          classId,
          wbBookId,
          wbIds,
          targetStudentIds,
          resolvedTenantId
        );
      }
    }

    return { success: true };
  } catch (err: any) {
    console.error("applyProgressBatchAction 오류:", err);
    return {
      success: false,
      message: err?.message || "진도/과제 DB 저장 중 오류가 발생했습니다.",
    };
  }
}

export async function getProgressStatusMapAction(params: {
  classId: string;
  studentIds: string[];
  clientTenantId?: string;
}) {
  const supabaseAdmin = getAdminClient();

  try {
    const { classId, studentIds = [], clientTenantId } = params;
    const authCheck = await verifyClassAndResolveTenant(supabaseAdmin, classId, clientTenantId);
    if (!authCheck.ok) {
      return { success: false, message: authCheck.message, statusMap: {}, startPages: {} };
    }

    const [
      { data: assignments, error: hwErr },
      { data: examAssignments },
      { data: startRows },
    ] = await Promise.all([
      supabaseAdmin
        .from("homework_assignment")
        .select(
          "homework_id, target_questions, target_student_id, student_homework_result(student_id, completed_tq_ids, status)"
        )
        .eq("class_id", classId),
      supabaseAdmin
        .from("exam_assignment")
        .select(
          `
          assignment_id, student_id, status,
          exam_master!inner(
            exam_type,
            exam_item(question_id)
          )
        `
        )
        .eq("class_id", classId)
        .in("exam_master.exam_type", ["과제", "과제프린트"]),
      supabaseAdmin
        .from("student_textbook_start")
        .select("student_id, book_id, start_page")
        .eq("class_id", classId),
    ]);

    if (hwErr) throw hwErr;

    const startPages: Record<string, number> = {};
    (startRows || []).forEach((r: any) => {
      startPages[`${r.student_id}_${r.book_id}`] = Number(r.start_page);
    });

    const excludedSet = new Set<string>();
    if (studentIds.length > 0) {
      let fromEx = 0;
      while (true) {
        const { data: exRows, error: exErr } = await supabaseAdmin
          .from("progress_exclusion")
          .select("student_id, tq_id")
          .eq("class_id", classId)
          .in("student_id", studentIds)
          .range(fromEx, fromEx + 999);
        if (exErr || !exRows || exRows.length === 0) break;
        exRows.forEach((r: any) => excludedSet.add(`${r.tq_id}_${r.student_id}`));
        if (exRows.length < 1000) break;
        fromEx += 1000;
      }
    }

    const tqStudentStatus: Record<number, Record<string, string>> = {};

    (assignments || []).forEach((hw: any) => {
      const targetQs = safeParseIds(hw.target_questions);

      if (hw.target_student_id) {
        targetQs.forEach((tqId: number) => {
          if (!tqStudentStatus[tqId]) tqStudentStatus[tqId] = {};
          if (tqStudentStatus[tqId][hw.target_student_id] !== "done") {
            tqStudentStatus[tqId][hw.target_student_id] = "homework";
          }
        });
      } else {
        studentIds.forEach((sId) => {
          targetQs.forEach((tqId: number) => {
            if (!tqStudentStatus[tqId]) tqStudentStatus[tqId] = {};
            if (tqStudentStatus[tqId][sId] !== "done") {
              tqStudentStatus[tqId][sId] = "homework";
            }
          });
        });
      }

      (hw.student_homework_result || []).forEach((res: any) => {
        const sId = res.student_id;
        const isFullyDone = ["채점완료", "제출완료", "완료", "최종완료"].includes(res.status);

        if (isFullyDone) {
          targetQs.forEach((tqId: number) => {
            if (!tqStudentStatus[tqId]) tqStudentStatus[tqId] = {};
            tqStudentStatus[tqId][sId] = "done";
          });
        }

        const completedQs = safeParseIds(res.completed_tq_ids);
        completedQs.forEach((tqId: number) => {
          if (!tqStudentStatus[tqId]) tqStudentStatus[tqId] = {};
          tqStudentStatus[tqId][sId] = "done";
        });
      });
    });

    const examQuestionIds = new Set<number>();
    (examAssignments || []).forEach((ea: any) => {
      const m = Array.isArray(ea.exam_master) ? ea.exam_master[0] : ea.exam_master;
      const items = m?.exam_item || [];
      items.forEach((item: any) => {
        if (item.question_id) examQuestionIds.add(item.question_id);
      });
    });

    const qIdToTqId = new Map<number, number>();
    if (examQuestionIds.size > 0) {
      const qIdsArr = Array.from(examQuestionIds);
      for (let i = 0; i < qIdsArr.length; i += 300) {
        const { data: tqMapping } = await supabaseAdmin
          .from("textbook_question")
          .select("tq_id, question_id")
          .in("question_id", qIdsArr.slice(i, i + 300));
        (tqMapping || []).forEach((t: any) => {
          if (t.question_id) qIdToTqId.set(t.question_id, t.tq_id);
        });
      }
    }

    (examAssignments || []).forEach((ea: any) => {
      const sId = ea.student_id;
      const isDone = ["채점완료", "제출완료", "완료", "최종완료"].includes(ea.status);
      const m = Array.isArray(ea.exam_master) ? ea.exam_master[0] : ea.exam_master;
      const items = m?.exam_item || [];

      items.forEach((item: any) => {
        const tqId = qIdToTqId.get(item.question_id);
        if (tqId) {
          if (excludedSet.has(`${tqId}_${sId}`)) return;
          if (!tqStudentStatus[tqId]) tqStudentStatus[tqId] = {};
          const currentSt = tqStudentStatus[tqId][sId];
          if (currentSt !== "done") {
            tqStudentStatus[tqId][sId] = isDone ? "done" : "homework";
          }
        }
      });
    });

    const statusMap: Record<string, string> = {};
    Object.keys(tqStudentStatus).forEach((tqIdStr) => {
      const tqId = Number(tqIdStr);
      studentIds.forEach((sId) => {
        const st = tqStudentStatus[tqId]?.[sId];
        if (st) statusMap[`${classId}_${tqId}_${sId}`] = st;
      });
    });

    return { success: true, statusMap, startPages };
  } catch (err: any) {
    console.error("getProgressStatusMapAction 오류:", err);
    return {
      success: false,
      message: err?.message || "진도 현황을 불러오지 못했습니다.",
      statusMap: {},
      startPages: {},
    };
  }
}

export async function saveStudentStartPageAction(params: {
  classId: string;
  studentId: string;
  bookId: string;
  page: number | null;
  clientTenantId?: string;
}) {
  const supabaseAdmin = getAdminClient();

  try {
    const { classId, studentId, bookId, page, clientTenantId } = params;
    const authCheck = await verifyClassAndResolveTenant(supabaseAdmin, classId, clientTenantId);
    if (!authCheck.ok) {
      return { success: false, message: authCheck.message };
    }

    if (page === null) {
      const { error } = await supabaseAdmin
        .from("student_textbook_start")
        .delete()
        .eq("class_id", classId)
        .eq("student_id", studentId)
        .eq("book_id", bookId);
      if (error) throw error;
    } else {
      const { error } = await supabaseAdmin.from("student_textbook_start").upsert(
        {
          class_id: classId,
          student_id: studentId,
          book_id: bookId,
          start_page: page,
          updated_at: new Date().toISOString(),
        },
        { onConflict: "class_id,student_id,book_id" }
      );
      if (error) throw error;
    }

    return { success: true };
  } catch (err: any) {
    console.error("saveStudentStartPageAction 오류:", err);
    return {
      success: false,
      message: err?.message || "시작 페이지 저장에 실패했습니다.",
    };
  }
}

// ============================================================================
// 🌟 [통합 과제 관리 서버 액션] /learning, /homework, /exam/viewer 에서 발생하는
// homework_assignment · student_homework_result RLS(42501) 오류 및 completed_tq_ids 누락 원천 해결
// ============================================================================

export async function renameHomeworkAssignmentAction(params: {
  homeworkId: number | string;
  newTitle: string;
  clientTenantId?: string;
}) {
  const supabaseAdmin = getAdminClient();
  try {
    const hwId = Number(params.homeworkId);
    const trimmed = String(params.newTitle || "").trim();
    if (!hwId || !trimmed) return { success: false, message: "유효하지 않은 과제 정보입니다." };

    const { data: hwRow } = await supabaseAdmin
      .from("homework_assignment")
      .select("homework_id, class_id")
      .eq("homework_id", hwId)
      .maybeSingle();

    if (!hwRow) return { success: false, message: "과제를 찾을 수 없습니다." };
    if (hwRow.class_id) {
      const authCheck = await verifyClassAndResolveTenant(supabaseAdmin, hwRow.class_id, params.clientTenantId);
      if (!authCheck.ok) return { success: false, message: authCheck.message };
    }

    const { error } = await supabaseAdmin
      .from("homework_assignment")
      .update({ homework_title: trimmed })
      .eq("homework_id", hwId);

    if (error) throw error;
    return { success: true };
  } catch (err: any) {
    console.error("renameHomeworkAssignmentAction 오류:", err);
    return { success: false, message: err?.message || "과제 이름 변경 실패" };
  }
}

export async function deleteHomeworkAssignmentAction(params: {
  homeworkId: number | string;
  studentId?: string;
  deleteAllStudents?: boolean;
  clientTenantId?: string;
}) {
  const supabaseAdmin = getAdminClient();
  try {
    const hwId = Number(params.homeworkId);
    if (!hwId) return { success: false, message: "유효하지 않은 과제 ID입니다." };

    const { data: hwRow } = await supabaseAdmin
      .from("homework_assignment")
      .select("homework_id, class_id, target_questions")
      .eq("homework_id", hwId)
      .maybeSingle();

    if (!hwRow) return { success: true };
    if (hwRow.class_id) {
      const authCheck = await verifyClassAndResolveTenant(supabaseAdmin, hwRow.class_id, params.clientTenantId);
      if (!authCheck.ok) return { success: false, message: authCheck.message };
    }

    let rawTargetQs: any = hwRow.target_questions;
    if (typeof rawTargetQs === "string") {
      try {
        rawTargetQs = JSON.parse(rawTargetQs);
      } catch {
        rawTargetQs = [];
      }
    }
    const deletedTqOrQids: Array<string | number> = Array.isArray(rawTargetQs) ? rawTargetQs : [];

    if (params.deleteAllStudents || !params.studentId) {
      await supabaseAdmin.from("student_homework_answer").delete().eq("homework_id", hwId);
      await supabaseAdmin.from("student_homework_result").delete().eq("homework_id", hwId);
      const { error } = await supabaseAdmin.from("homework_assignment").delete().eq("homework_id", hwId);
      if (error) throw error;
    } else {
      await supabaseAdmin
        .from("student_homework_answer")
        .delete()
        .eq("homework_id", hwId)
        .eq("student_id", params.studentId);
      await supabaseAdmin
        .from("student_homework_result")
        .delete()
        .eq("homework_id", hwId)
        .eq("student_id", params.studentId);

      const { count } = await supabaseAdmin
        .from("student_homework_result")
        .select("*", { count: "exact", head: true })
        .eq("homework_id", hwId);

      if (count === 0) {
        await supabaseAdmin.from("homework_assignment").delete().eq("homework_id", hwId);
      }
    }

    if (deletedTqOrQids.length > 0) {
      void runRealtimeQuestionCalibration(supabaseAdmin, {
        tqIds: deletedTqOrQids,
        studentIds: params.studentId ? [params.studentId] : [],
      }).catch(() => {});
    }

    return { success: true };
  } catch (err: any) {
    console.error("deleteHomeworkAssignmentAction 오류:", err);
    return { success: false, message: err?.message || "과제 삭제 실패" };
  }
}

export async function forceCompleteHomeworkBatchAction(params: {
  items: { homeworkId: number | string; studentId: string }[];
  clientTenantId?: string;
}) {
  const supabaseAdmin = getAdminClient();
  try {
    const validItems = (params.items || [])
      .map((it) => ({ homeworkId: Number(it.homeworkId), studentId: String(it.studentId || "") }))
      .filter((it) => it.homeworkId > 0 && it.studentId);

    if (validItems.length === 0) return { success: true };

    const hwIds = Array.from(new Set(validItems.map((it) => it.homeworkId)));
    const { data: hwRows, error: hwErr } = await supabaseAdmin
      .from("homework_assignment")
      .select("homework_id, class_id, target_questions")
      .in("homework_id", hwIds);

    if (hwErr) throw hwErr;

    const hwMap = new Map<number, { class_id: string | null; targetQs: number[] }>();
    let firstClassId: string | null = null;
    (hwRows || []).forEach((h: any) => {
      if (!firstClassId && h.class_id) firstClassId = h.class_id;
      hwMap.set(Number(h.homework_id), {
        class_id: h.class_id || null,
        targetQs: safeParseIds(h.target_questions),
      });
    });

    let resolvedTenantId: string | null = null;
    if (firstClassId) {
      const authCheck = await verifyClassAndResolveTenant(supabaseAdmin, firstClassId, params.clientTenantId);
      if (!authCheck.ok) return { success: false, message: authCheck.message };
      resolvedTenantId = authCheck.resolvedTenantId;
    }

    const nowIso = new Date().toISOString();
    await Promise.all(
      validItems.map(async ({ homeworkId, studentId }) => {
        const targetQs = hwMap.get(homeworkId)?.targetQs || [];
        const { data: existing } = await supabaseAdmin
          .from("student_homework_result")
          .select("hw_result_id, completed_tq_ids")
          .eq("homework_id", homeworkId)
          .eq("student_id", studentId)
          .maybeSingle();

        if (existing) {
          const prevComp = safeParseIds(existing.completed_tq_ids);
          const mergedComp = Array.from(new Set([...prevComp, ...targetQs]));
          const { error } = await supabaseAdmin
            .from("student_homework_result")
            .update({
              status: "채점완료",
              completed_tq_ids: mergedComp,
              checked_at: nowIso,
            })
            .eq("hw_result_id", existing.hw_result_id);
          if (error) throw error;
        } else {
          await insertStudentHomeworkResultSafe(
            supabaseAdmin,
            {
              homework_id: homeworkId,
              student_id: studentId,
              status: "채점완료",
              completed_tq_ids: targetQs,
              checked_at: nowIso,
            },
            resolvedTenantId
          );
        }
      })
    );

    return { success: true };
  } catch (err: any) {
    console.error("forceCompleteHomeworkBatchAction 오류:", err);
    return { success: false, message: err?.message || "과제 완료 처리 실패" };
  }
}

export async function processExamViewerHomeworkAndAssignAction(params: {
  editOriginalHwId?: number | null;
  editOriginalExamAssignId?: number | string | null;
  splitHwIds?: number[];
  splitCommonTqIds?: number[];
  examId?: string | null;
  targetStudents?: string[];
  targetStudentId?: string | null;
  targetClassId?: string | null;
  flatQIds?: string[];
  clientTenantId?: string;
}) {
  const supabaseAdmin = getAdminClient();
  try {
    const { callerTenant, isSuperCaller } = await getCallerTenant(params.clientTenantId);
    if (!callerTenant && !isSuperCaller) {
      return { success: false, message: "인증 정보가 없습니다. 다시 로그인해 주세요." };
    }
    const resolvedTenant = callerTenant && callerTenant !== "hq" ? callerTenant : null;

    let finalStudentId = params.targetStudentId || null;
    let finalClassId = params.targetClassId || null;

    const uniqueFlatQIds = Array.from(
      new Set(
        (params.flatQIds || [])
          .map((qId) => String(qId || "").trim().replace(/_added_\d+$/, ""))
          .filter(Boolean)
      )
    );
    const validQIdSet = new Set(uniqueFlatQIds);

    // 🌟 개별 학생의 기존 시험 배정(editOriginalExamAssignId)에서 [문제 수정]으로 진입한 경우:
    // 공용 시험지 보호를 위해 사본(forked examId)이 생성되었다면 해당 배정의 exam_id만 새 시험지로 연결하고,
    // 삭제된 문항의 잔여 student_answer만 정리합니다.
    if (params.editOriginalExamAssignId && params.examId) {
      const assignNum = Number(params.editOriginalExamAssignId);
      if (Number.isFinite(assignNum) && assignNum > 0) {
        const { data: origAssign } = await supabaseAdmin
          .from("exam_assignment")
          .select("assignment_id, exam_id, student_id, class_id")
          .eq("assignment_id", assignNum)
          .maybeSingle();

        if (origAssign) {
          if (!finalStudentId) finalStudentId = origAssign.student_id;
          if (!finalClassId) finalClassId = origAssign.class_id;

          if (String(origAssign.exam_id) !== String(params.examId)) {
            await supabaseAdmin
              .from("exam_assignment")
              .update({ exam_id: params.examId })
              .eq("assignment_id", assignNum);
          }

          if (validQIdSet.size > 0) {
            const { data: prevAnswers } = await supabaseAdmin
              .from("student_answer")
              .select("answer_id, question_id")
              .eq("exam_assignment_id", assignNum);

            const removedAnswerIds = (prevAnswers || [])
              .filter((a: any) => !validQIdSet.has(String(a.question_id || "").trim()))
              .map((a: any) => a.answer_id)
              .filter((id: any) => id != null);

            if (removedAnswerIds.length > 0) {
              await supabaseAdmin
                .from("student_answer")
                .delete()
                .in("answer_id", removedAnswerIds);
            }
          }
        }
      }
    }

    if (params.editOriginalHwId) {
      const hwNum = Number(params.editOriginalHwId);
      const { data: origHw } = await supabaseAdmin
        .from("homework_assignment")
        .select("*")
        .eq("homework_id", hwNum)
        .maybeSingle();

      if (origHw) {
        if (!finalStudentId) finalStudentId = origHw.target_student_id;
        if (!finalClassId) finalClassId = origHw.class_id;

        if (origHw.target_student_id) {
          await supabaseAdmin.from("student_homework_answer").delete().eq("homework_id", hwNum);
          await supabaseAdmin.from("student_homework_result").delete().eq("homework_id", hwNum);
          await supabaseAdmin.from("homework_assignment").delete().eq("homework_id", hwNum);
        } else if (finalStudentId) {
          await supabaseAdmin
            .from("student_homework_answer")
            .delete()
            .eq("homework_id", hwNum)
            .eq("student_id", finalStudentId);
          await supabaseAdmin
            .from("student_homework_result")
            .delete()
            .eq("homework_id", hwNum)
            .eq("student_id", finalStudentId);
        }
      }
    }

    if (params.splitHwIds && params.splitHwIds.length > 0 && params.splitCommonTqIds) {
      const splitSet = new Set(params.splitCommonTqIds.map(Number));
      const { data: hwData } = await supabaseAdmin
        .from("homework_assignment")
        .select("homework_id, target_questions")
        .in("homework_id", params.splitHwIds);

      for (const hw of hwData || []) {
        const originalTqs = safeParseIds(hw.target_questions);
        const remainderTqs = originalTqs.filter((id: number) => !splitSet.has(id));
        if (remainderTqs.length === 0) {
          await supabaseAdmin.from("student_homework_answer").delete().eq("homework_id", hw.homework_id);
          await supabaseAdmin.from("student_homework_result").delete().eq("homework_id", hw.homework_id);
          await supabaseAdmin.from("homework_assignment").delete().eq("homework_id", hw.homework_id);
        } else {
          await supabaseAdmin
            .from("homework_assignment")
            .update({ target_questions: remainderTqs })
            .eq("homework_id", hw.homework_id);
        }
      }
    }

    const students = Array.from(
      new Set(
        (params.targetStudents && params.targetStudents.length > 0
          ? params.targetStudents
          : finalStudentId
          ? [finalStudentId]
          : []
        ).filter(Boolean)
      )
    );

    if (students.length > 0 && params.examId) {
      let assignTenantId = resolvedTenant;
      if (!assignTenantId && finalClassId) {
        const { data: cls } = await supabaseAdmin
          .from("class")
          .select("tenant_id")
          .eq("class_id", finalClassId)
          .maybeSingle();
        if (cls?.tenant_id) assignTenantId = cls.tenant_id;
      }

      const { data: existingAssigns } = await supabaseAdmin
        .from("exam_assignment")
        .select("student_id")
        .eq("exam_id", params.examId)
        .in("student_id", students);

      const alreadySet = new Set((existingAssigns || []).map((a: any) => String(a.student_id)));
      const newAssignRows = students
        .filter((sId) => !alreadySet.has(String(sId)))
        .map((sId) => ({
          exam_id: params.examId,
          student_id: sId,
          class_id: finalClassId || null,
          status: "미응시",
          ...(assignTenantId ? { tenant_id: assignTenantId } : {}),
        }));

      if (newAssignRows.length > 0) {
        const { error: insErr } = await supabaseAdmin.from("exam_assignment").insert(newAssignRows);
        if (insErr) throw insErr;
      }

      if (uniqueFlatQIds.length > 0 && !params.editOriginalExamAssignId) {
        const allTasks = students.flatMap((stuId) =>
          uniqueFlatQIds.map((qId) => ({
            student_id: stuId,
            task_type: "유형오답클리닉",
            question_id: String(qId),
            status: "대기",
          }))
        );
        for (let i = 0; i < allTasks.length; i += 200) {
          await supabaseAdmin.from("clinic_task").insert(allTasks.slice(i, i + 200));
        }
      }
    }

    return { success: true, targetStudentId: finalStudentId, targetClassId: finalClassId };
  } catch (err: any) {
    console.error("processExamViewerHomeworkAndAssignAction 오류:", err);
    return { success: false, message: err?.message || "과제 분할/배정 처리 실패" };
  }
}

export async function notifyInstructorStatusChangedAction(instructorId: string) {
  const cleanId = String(instructorId || "").trim();
  if (!cleanId) return { ok: false };
  invalidateStaffActiveStatusCache(cleanId);
  return { ok: true };
}

export async function updateLearningPortalExposureAction(params: {
  mode: "HOLD" | "RESUME";
  items: { kind: "exam" | "hw"; id: number | string; studentId: string }[];
  clientTenantId?: string;
}) {
  const supabaseAdmin = getAdminClient();
  try {
    const { isCompletedGradeCode, isIncompleteGradeCode, shouldPreferAnswerCandidate } =
      await import("@/lib/gradingCodes");
    const { needsTeacherGradingVerification } = await import("@/lib/clinicGradingVerify");

    const { callerTenant, isSuperCaller } = await getCallerTenant(params.clientTenantId);
    if (!callerTenant && !isSuperCaller) {
      return {
        success: false,
        message: "인증 정보가 없습니다. 다시 로그인해 주세요.",
        updatedCount: 0,
        alreadyAllSolvedCount: 0,
        lastRestoredStatus: "",
      };
    }
    const resolvedTenant = callerTenant && callerTenant !== "hq" ? callerTenant : null;

    const validItems = (params.items || [])
      .map((it) => ({
        kind: it.kind,
        numId: Number(it.id),
        studentId: String(it.studentId || "").trim(),
      }))
      .filter((it) => (it.kind === "exam" || it.kind === "hw") && it.numId > 0 && it.studentId);

    if (validItems.length === 0) {
      return { success: true, updatedCount: 0, alreadyAllSolvedCount: 0, lastRestoredStatus: "" };
    }

    let updatedCount = 0;
    let alreadyAllSolvedCount = 0;
    let lastRestoredStatus = "";

    const examItems = validItems.filter((it) => it.kind === "exam");
    const hwItems = validItems.filter((it) => it.kind === "hw");

    // 1) 시험/프린트(exam_assignment) 처리
    if (examItems.length > 0) {
      const assignIds = Array.from(new Set(examItems.map((it) => it.numId)));
      let assignQuery = supabaseAdmin
        .from("exam_assignment")
        .select(
          "assignment_id, exam_id, student_id, status, total_score, tenant_id, exam_master(exam_type, title, sub_title, total_questions)"
        )
        .in("assignment_id", assignIds);
      if (resolvedTenant) {
        assignQuery = assignQuery.eq("tenant_id", resolvedTenant);
      }
      const { data: assignRows, error: assignErr } = await assignQuery;
      if (assignErr) throw assignErr;

      if (params.mode === "HOLD") {
        const targetIds = (assignRows || [])
          .filter((r: any) => r.status !== "보류")
          .map((r: any) => r.assignment_id);
        if (targetIds.length > 0) {
          const { error: upErr } = await supabaseAdmin
            .from("exam_assignment")
            .update({ status: "보류" })
            .in("assignment_id", targetIds);
          if (upErr) throw upErr;
          updatedCount += targetIds.length;
        }
      } else {
        // RESUME: 완료 취소 또는 보류 해제 -> 실제 답안(student_answer) 상태에 맞춰 '채점확정'(오답고치기) / '진행중' / '미응시'로 복원
        const validAssignRows = assignRows || [];
        const validAssignIds = validAssignRows.map((r: any) => r.assignment_id);
        const masterIds = Array.from(
          new Set(validAssignRows.map((r: any) => r.exam_id).filter(Boolean))
        );

        const [{ data: ansRows }, { data: masterItemRows }] = await Promise.all([
          validAssignIds.length > 0
            ? supabaseAdmin
                .from("student_answer")
                .select("exam_assignment_id, question_id, grading_code, earned_score, is_correct")
                .in("exam_assignment_id", validAssignIds)
            : Promise.resolve({ data: [] as any[] }),
          masterIds.length > 0
            ? supabaseAdmin
                .from("exam_item")
                .select("exam_id, question_id")
                .in("exam_id", masterIds)
            : Promise.resolve({ data: [] as any[] }),
        ]);

        const validQSetByExam = new Map<string, Set<string>>();
        (masterItemRows || []).forEach((it: any) => {
          const eid = String(it.exam_id);
          if (!validQSetByExam.has(eid)) validQSetByExam.set(eid, new Set());
          if (it.question_id != null) validQSetByExam.get(eid)!.add(String(it.question_id));
        });

        const dedupByAssign = new Map<number, Map<string, any>>();
        const assignById = new Map<number, any>();
        validAssignRows.forEach((r: any) => assignById.set(Number(r.assignment_id), r));

        (ansRows || []).forEach((a: any) => {
          const aid = Number(a.exam_assignment_id);
          const asg = assignById.get(aid);
          if (!asg) return;
          const validQs = validQSetByExam.get(String(asg.exam_id));
          const qid = String(a.question_id || "");
          if (validQs && validQs.size > 0 && !validQs.has(qid)) return;

          if (!dedupByAssign.has(aid)) dedupByAssign.set(aid, new Map());
          const qMap = dedupByAssign.get(aid)!;
          const existing = qMap.get(qid);
          if (shouldPreferAnswerCandidate(existing, a)) {
            qMap.set(qid, a);
          }
        });

        for (const asg of validAssignRows) {
          const aid = Number(asg.assignment_id);
          const master = Array.isArray(asg.exam_master) ? asg.exam_master[0] : asg.exam_master;
          const eType = String(master?.exam_type || "").trim();
          const rawTitle = String(master?.title || "").trim();
          const rawSub = String(master?.sub_title || "").trim();
          const validQs = validQSetByExam.get(String(asg.exam_id));
          const totalQ =
            validQs && validQs.size > 0
              ? validQs.size
              : Number(master?.total_questions || 0);

          const ansMap = dedupByAssign.get(aid);
          const ansList = ansMap ? Array.from(ansMap.values()) : [];

          let completedCnt = 0;
          let incompleteCnt = 0;
          ansList.forEach((a: any) => {
            if (isCompletedGradeCode(a.grading_code)) completedCnt++;
            else if (isIncompleteGradeCode(a.grading_code) || !a.grading_code) incompleteCnt++;
          });

          // 🌟 관제탑 채점 확인을 기다리던(제출완료) 평가는 학습관리에서 '채점 확인/완료취소' 시 항상 '채점확정'으로 넘깁니다.
          //    - 오답이 있으면 학생 태블릿이 '오답 고치기'로 전환
          //    - 100점(틀린 문항 없음)이면 즉시 '최종완료'로 확정하여 '채점 결과 확인 중' 화면에 갇히지 않음
          if (
            String(asg.status || "").trim() === "제출완료" &&
            needsTeacherGradingVerification(master) &&
            ansList.length > 0
          ) {
            // 틀린 문항이 하나도 없으면(100점) 고칠 오답이 없으므로 바로 '최종완료', 오답이 있으면 '채점확정'(오답 고치기)
            const allSolvedNow = totalQ > 0 && completedCnt >= totalQ && incompleteCnt === 0;
            const confirmedStatus = allSolvedNow ? "최종완료" : "채점확정";
            const { error: confirmErr } = await supabaseAdmin
              .from("exam_assignment")
              .update({ status: confirmedStatus })
              .eq("assignment_id", aid);
            if (confirmErr) throw confirmErr;
            lastRestoredStatus = confirmedStatus;
            updatedCount++;
            continue;
          }

          // 모든 문항이 이미 실제로 해결(O, RO, TO, TC 등) 완료된 상태라면 포털에 띄워도 즉시 완료 처리되므로 유지 후 안내
          if (totalQ > 0 && completedCnt >= totalQ && incompleteCnt === 0) {
            if (asg.status === "보류") {
              await supabaseAdmin
                .from("exam_assignment")
                .update({ status: "최종완료" })
                .eq("assignment_id", aid);
            }
            alreadyAllSolvedCount++;
            continue;
          }

          const isWeeklyIncorrect =
            !rawTitle.includes("[통합]") &&
            rawSub !== "누적 오답 모음" &&
            (eType === "오답프린트" ||
              eType === "오답" ||
              ((/([0-9xX]+\s*주차|주차)/.test(rawTitle) && /오답\s*(프린트)?/.test(rawTitle)) ||
                (/([0-9xX]+\s*주차|주차)/.test(eType) && /오답\s*(프린트)?/.test(eType))));

          const isNonTimedClinicOrHwExam =
            isWeeklyIncorrect ||
            ["오답유사", "과제오답유사", "오답프린트", "오답", "과제", "과제프린트", "미완료과제"].includes(
              eType
            );

          let nextStatus = "미응시";
          if (ansList.length === 0) {
            nextStatus = "미응시";
          } else if (isNonTimedClinicOrHwExam) {
            nextStatus = "진행중";
          } else {
            // 정규 시험에 채점된 답안과 미해결 문항이 있으면 학생 태블릿에서 즉시 '✍️ 시험지 오답 고치기'로 열리도록 '채점확정' 복원
            nextStatus = "채점확정";
          }

          const { error: upErr } = await supabaseAdmin
            .from("exam_assignment")
            .update({ status: nextStatus })
            .eq("assignment_id", aid);
          if (upErr) throw upErr;
          lastRestoredStatus = nextStatus;
          updatedCount++;
        }
      }
    }

    // 2) 교재 과제(homework_assignment / student_homework_result) 처리
    if (hwItems.length > 0) {
      const hwIds = Array.from(new Set(hwItems.map((it) => it.numId)));
      const { data: hwRows, error: hwErr } = await supabaseAdmin
        .from("homework_assignment")
        .select("homework_id, class_id, target_questions")
        .in("homework_id", hwIds);
      if (hwErr) throw hwErr;

      const hwMap = new Map<number, { classId: string | null; targetQs: number[] }>();
      let firstClassId: string | null = null;
      (hwRows || []).forEach((h: any) => {
        if (!firstClassId && h.class_id) firstClassId = h.class_id;
        hwMap.set(Number(h.homework_id), {
          classId: h.class_id || null,
          targetQs: safeParseIds(h.target_questions),
        });
      });

      let verifiedTenantId: string | null = resolvedTenant;
      if (firstClassId) {
        const authCheck = await verifyClassAndResolveTenant(
          supabaseAdmin,
          firstClassId,
          params.clientTenantId
        );
        if (!authCheck.ok) {
          return {
            success: false,
            message: authCheck.message,
            updatedCount,
            alreadyAllSolvedCount,
            lastRestoredStatus,
          };
        }
        verifiedTenantId = authCheck.resolvedTenantId;
      }

      for (const { numId: homeworkId, studentId } of hwItems) {
        const hwMeta = hwMap.get(homeworkId);
        if (!hwMeta) continue;
        const targetQs = hwMeta.targetQs || [];
        const targetSet = new Set<number>(targetQs);

        const [{ data: existingRes }, { data: ansRows }] = await Promise.all([
          supabaseAdmin
            .from("student_homework_result")
            .select("hw_result_id, status, completed_tq_ids")
            .eq("homework_id", homeworkId)
            .eq("student_id", studentId)
            .maybeSingle(),
          supabaseAdmin
            .from("student_homework_answer")
            .select("tq_id, grading_code, earned_score, is_correct")
            .eq("homework_id", homeworkId)
            .eq("student_id", studentId),
        ]);

        const dedupTqMap = new Map<number, any>();
        (ansRows || []).forEach((a: any) => {
          const tq = Number(a.tq_id);
          if (!Number.isFinite(tq) || (targetSet.size > 0 && !targetSet.has(tq))) return;
          const ex = dedupTqMap.get(tq);
          if (shouldPreferAnswerCandidate(ex, a)) {
            dedupTqMap.set(tq, a);
          }
        });

        const actualSolvedTqIds: number[] = [];
        dedupTqMap.forEach((a, tq) => {
          if (isCompletedGradeCode(a.grading_code)) {
            actualSolvedTqIds.push(tq);
          }
        });

        if (params.mode === "HOLD") {
          if (existingRes) {
            const { error: upErr } = await supabaseAdmin
              .from("student_homework_result")
              .update({
                status: "보류",
                completed_tq_ids: actualSolvedTqIds,
              })
              .eq("hw_result_id", existingRes.hw_result_id);
            if (upErr) throw upErr;
          } else {
            await insertStudentHomeworkResultSafe(
              supabaseAdmin,
              {
                homework_id: homeworkId,
                student_id: studentId,
                status: "보류",
                completed_tq_ids: actualSolvedTqIds,
              },
              verifiedTenantId
            );
          }
          updatedCount++;
        } else {
          // RESUME
          if (targetQs.length > 0 && actualSolvedTqIds.length >= targetQs.length) {
            if (existingRes && existingRes.status === "보류") {
              await supabaseAdmin
                .from("student_homework_result")
                .update({
                  status: "채점완료",
                  completed_tq_ids: actualSolvedTqIds,
                })
                .eq("hw_result_id", existingRes.hw_result_id);
            }
            alreadyAllSolvedCount++;
            continue;
          }

          const nextHwStatus = dedupTqMap.size > 0 ? "진행중" : "미제출";
          if (existingRes) {
            const { error: upErr } = await supabaseAdmin
              .from("student_homework_result")
              .update({
                status: nextHwStatus,
                completed_tq_ids: actualSolvedTqIds,
              })
              .eq("hw_result_id", existingRes.hw_result_id);
            if (upErr) throw upErr;
          } else {
            await insertStudentHomeworkResultSafe(
              supabaseAdmin,
              {
                homework_id: homeworkId,
                student_id: studentId,
                status: nextHwStatus,
                completed_tq_ids: actualSolvedTqIds,
              },
              verifiedTenantId
            );
          }
          lastRestoredStatus = nextHwStatus;
          updatedCount++;
        }
      }
    }

    return {
      success: true,
      updatedCount,
      alreadyAllSolvedCount,
      lastRestoredStatus,
    };
  } catch (err: any) {
    console.error("updateLearningPortalExposureAction 오류:", err);
    return {
      success: false,
      message: err?.message || "상태 변경 처리 중 오류가 발생했습니다.",
      updatedCount: 0,
      alreadyAllSolvedCount: 0,
      lastRestoredStatus: "",
    };
  }
}
