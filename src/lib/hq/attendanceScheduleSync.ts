// src/lib/hq/attendanceScheduleSync.ts
// =============================================================================
// 인정 근무 '일정(굵은 막대)' 저장 시 hq_attendance(실제 출퇴근 기록) 동기화 규칙
//
// - 지난 날짜  : 일정 = 확정 근무 기록 → 호출부에서 기존처럼 DONE 기록으로 반영
// - 오늘       : 실제 출근 체크인/퇴근 기록은 보존 (일정 수정만으로 퇴근 처리 금지)
// - 다가올 날짜 : 출퇴근 기록을 만들지 않음 (일정 저장소에만 반영)
//
// 또한 '근무 일정 삭제'는 일정 저장소에 빈 일정(segments: [])을 남겨
// 근무 유형 기본 일정·자동 근무 기록이 다시 생성되지 않도록 한다.
// =============================================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import { readRealtimeWorkLogsServer } from "@/lib/hq/leavesLedgerServer";
import type {
  HqAttendanceStatus,
  HqRealtimeWorkLog,
  HqRecognizedDaySchedule,
} from "@/lib/hq/types";

export function kstMinutesToIso(workDate: string, minutes: number): string {
  const baseMs = new Date(`${workDate}T00:00:00+09:00`).getTime();
  return new Date(baseMs + Math.round(minutes) * 60000).toISOString();
}

export function buildDeletedScheduleMarker(
  instructorId: string,
  workDate: string,
  nowIso: string
): HqRecognizedDaySchedule {
  return {
    key: `${instructorId}__${workDate}`,
    instructor_id: instructorId,
    work_date: workDate,
    segments: [],
    breaks: [],
    updated_at: nowIso,
  };
}

export function isLeaveAttendanceRow(row: any): boolean {
  return Boolean(
    row &&
      (row.work_mode === "LEAVE" ||
        row.status === "LEAVE" ||
        row.status === "HALF_LEAVE")
  );
}

/**
 * 오늘자 실제 출퇴근 행의 상태를 실시간 근무 기록(얇은 줄)/현재 시각 기준으로 바로잡는다.
 * (이전 버그로 일정 시각이 출퇴근 시각으로 덮어써진 경우 복구 포함)
 */
export function repairTodayActualAttendance(
  existing: any,
  rtLog: HqRealtimeWorkLog | undefined,
  workDate: string,
  nowMs: number
): {
  check_in_at: string | null;
  check_out_at: string | null;
  status: HqAttendanceStatus;
  worked_minutes: number;
  overtime_minutes: number;
} {
  let checkIn: string | null = existing?.check_in_at || null;
  let checkOut: string | null = existing?.check_out_at || null;
  let status: HqAttendanceStatus = (existing?.status ||
    "WORKING") as HqAttendanceStatus;

  if (rtLog && typeof rtLog.start_min === "number") {
    checkIn = kstMinutesToIso(workDate, rtLog.start_min);
    if (rtLog.is_active || rtLog.end_min === null || rtLog.end_min === undefined) {
      checkOut = null;
      status = "WORKING";
    } else {
      checkOut = kstMinutesToIso(workDate, rtLog.end_min);
      status = "DONE";
    }
  } else if (checkOut && new Date(checkOut).getTime() > nowMs) {
    // 아직 오지 않은 퇴근 시각은 실제 퇴근일 수 없음 → 근무 중으로 복구
    checkOut = null;
    status = "WORKING";
  }

  if (status === "DONE" && checkIn && checkOut) {
    const gross = Math.max(
      0,
      Math.round(
        (new Date(checkOut).getTime() - new Date(checkIn).getTime()) / 60000
      )
    );
    const brk = Math.max(0, Number(existing?.break_minutes ?? 0));
    const worked = Math.max(0, gross - Math.min(brk, gross));
    return {
      check_in_at: checkIn,
      check_out_at: checkOut,
      status,
      worked_minutes: worked,
      overtime_minutes: Math.max(0, worked - 480),
    };
  }

  return {
    check_in_at: checkIn,
    check_out_at: status === "DONE" ? checkOut : null,
    status: status === "DONE" ? status : "WORKING",
    worked_minutes: 0,
    overtime_minutes: 0,
  };
}

/**
 * 오늘 또는 다가올 날짜의 일정 저장/삭제 시 hq_attendance 행 동기화.
 * proposedRow: 일정 기준으로 계산된 행(휴가 등록 등 판단용). DELETE 시 null 가능.
 */
export async function syncAttendanceRowForNonPastSchedule(
  supabaseAdmin: SupabaseClient,
  opts: {
    instructorId: string;
    workDate: string;
    todayStr: string;
    nowIso: string;
    mode: "UPSERT" | "DELETE";
    proposedRow?: Record<string, any> | null;
    realtimeLogs?: Record<string, HqRealtimeWorkLog>;
  }
): Promise<void> {
  const { instructorId, workDate, todayStr, nowIso, mode, proposedRow } = opts;

  const { data: existing } = await supabaseAdmin
    .from("hq_attendance")
    .select("*")
    .eq("instructor_id", instructorId)
    .eq("work_date", workDate)
    .maybeSingle();

  const deleteExisting = async () => {
    if (!existing) return;
    await supabaseAdmin
      .from("hq_attendance")
      .delete()
      .eq("attendance_id", existing.attendance_id);
  };

  // 휴가(연차·반차) 등록은 미래/오늘 모두 그대로 반영
  if (mode === "UPSERT" && proposedRow && isLeaveAttendanceRow(proposedRow)) {
    await supabaseAdmin
      .from("hq_attendance")
      .upsert(proposedRow, { onConflict: "instructor_id,work_date" });
    return;
  }

  // 다가올 날짜: 출퇴근 기록은 존재할 수 없으므로 만들지 않고, 잘못 생성된 근무 행은 정리
  if (workDate > todayStr) {
    if (existing && (mode === "DELETE" || !isLeaveAttendanceRow(existing))) {
      await deleteExisting();
    }
    return;
  }

  // 오늘
  if (!existing) return; // 아직 출근 전 → 새 출퇴근 기록을 만들지 않음
  if (isLeaveAttendanceRow(existing)) {
    if (mode === "DELETE") await deleteExisting();
    return;
  }
  if (!existing.check_in_at) {
    await deleteExisting();
    return;
  }

  let rtLogs = opts.realtimeLogs;
  if (!rtLogs) {
    rtLogs = await readRealtimeWorkLogsServer(supabaseAdmin).catch(
      () => ({}) as Record<string, HqRealtimeWorkLog>
    );
  }
  const rtLog = rtLogs[`${instructorId}__${workDate}`];
  const repaired = repairTodayActualAttendance(
    existing,
    rtLog,
    workDate,
    Date.now()
  );

  await supabaseAdmin
    .from("hq_attendance")
    .update({
      ...repaired,
      work_mode:
        mode === "UPSERT" && proposedRow?.work_mode
          ? proposedRow.work_mode
          : existing.work_mode,
      location_note:
        mode === "UPSERT" && proposedRow?.location_note
          ? proposedRow.location_note
          : existing.location_note,
      memo:
        mode === "UPSERT" && proposedRow?.memo
          ? proposedRow.memo
          : existing.memo,
      updated_at: nowIso,
    })
    .eq("attendance_id", existing.attendance_id);
}
