// src/lib/hq/leavesLedgerServer.ts
import type { SupabaseClient } from "@supabase/supabase-js";
import {
  mutateHqKvPayload,
  patchHqKvMapAtomic,
  readHqKvPayload,
  writeHqKvPayload,
} from "./hqKvStoreServer";
import type {
  HqAnnualLeavePlanItem,
  HqAttendanceLockItem,
  HqCompLeaveGrantItem,
  HqCustomLeaveGrantItem,
  HqHolidaySubstituteItem,
  HqLeaveAdjustmentItem,
  HqLeavePromotionCampaign,
  HqLeavePromotionTargetItem,
  HqRealtimeWorkLog,
  HqRecognizedDaySchedule,
  HqUploadedMonthlyUsageItem,
} from "./types";

export const LEAVES_LEDGER_SETTING_KEY = "LEAVES_LEDGER";
export const WORK_MGMT_SETTING_KEY = "WORK_MGMT_STATE";
export const REALTIME_LOGS_SETTING_KEY = "HQ_REALTIME_WORK_LOGS";
export const RECOGNIZED_SCHEDULES_SETTING_KEY = "HQ_RECOGNIZED_WORK_SEGMENTS";
export const LEAVES_LEDGER_PATH = "hq_system_config/leaves_ledger.json";
export const WORK_MGMT_STORAGE_PATH = "hq_system_config/work_management.json";
export const REALTIME_LOGS_STORAGE_PATH =
  "hq_system_config/realtime_work_logs.json";
export const RECOGNIZED_SCHEDULES_STORAGE_PATH =
  "hq_system_config/recognized_work_segments.json";

export interface StoredLeavesLedger {
  adjustments: HqLeaveAdjustmentItem[];
  promotions: HqLeavePromotionCampaign[];
  promotionTargets: HqLeavePromotionTargetItem[];
  plans: HqAnnualLeavePlanItem[];
  customGrants: HqCustomLeaveGrantItem[];
  uploadedMonthly: HqUploadedMonthlyUsageItem[];
}

export const EMPTY_LEAVES_LEDGER: StoredLeavesLedger = {
  adjustments: [],
  promotions: [],
  promotionTargets: [],
  plans: [],
  customGrants: [],
  uploadedMonthly: [],
};

function normalizeLeavesLedger(
  parsed: Partial<StoredLeavesLedger> | null | undefined
): StoredLeavesLedger {
  if (!parsed) {
    return {
      adjustments: [],
      promotions: [],
      promotionTargets: [],
      plans: [],
      customGrants: [],
      uploadedMonthly: [],
    };
  }
  return {
    adjustments: Array.isArray(parsed.adjustments)
      ? [...parsed.adjustments]
      : [],
    promotions: Array.isArray(parsed.promotions) ? [...parsed.promotions] : [],
    promotionTargets: Array.isArray(parsed.promotionTargets)
      ? [...parsed.promotionTargets]
      : [],
    plans: Array.isArray(parsed.plans) ? [...parsed.plans] : [],
    customGrants: Array.isArray(parsed.customGrants)
      ? [...parsed.customGrants]
      : [],
    uploadedMonthly: Array.isArray(parsed.uploadedMonthly)
      ? [...parsed.uploadedMonthly]
      : [],
  };
}

export async function readLeavesLedgerServer(
  supabaseAdmin: SupabaseClient
): Promise<StoredLeavesLedger> {
  const parsed = await readHqKvPayload<Partial<StoredLeavesLedger>>(
    supabaseAdmin,
    LEAVES_LEDGER_SETTING_KEY,
    LEAVES_LEDGER_PATH
  );
  return normalizeLeavesLedger(parsed);
}

export async function writeLeavesLedgerServer(
  supabaseAdmin: SupabaseClient,
  ledger: StoredLeavesLedger
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    LEAVES_LEDGER_SETTING_KEY,
    ledger,
    LEAVES_LEDGER_PATH
  );
}

/**
 * 휴가 원장(LEAVES_LEDGER) CAS 기반 원자적 변경 헬퍼.
 * 동시 연차 조정·연차계획 제출·보상휴가 부여 시 타 구성원의 변경분이 유실되지 않도록 보장합니다.
 */
export async function mutateLeavesLedgerServer<R = StoredLeavesLedger>(
  supabaseAdmin: SupabaseClient,
  mutator: (ledger: StoredLeavesLedger) => {
    nextLedger?: StoredLeavesLedger;
    result?: R;
    skipWrite?: boolean;
  } | void
): Promise<R> {
  return mutateHqKvPayload<Partial<StoredLeavesLedger>, R>(
    supabaseAdmin,
    LEAVES_LEDGER_SETTING_KEY,
    (raw) => {
      const working = normalizeLeavesLedger(raw);
      const out = mutator(working);
      const nextLedger = out && out.nextLedger ? out.nextLedger : working;
      const result =
        out && out.result !== undefined
          ? out.result
          : (nextLedger as unknown as R);
      return {
        nextPayload: nextLedger,
        result,
        skipWrite: out ? out.skipWrite : false,
      };
    },
    { legacyStoragePath: LEAVES_LEDGER_PATH }
  );
}

export interface StoredWorkManagementState {
  compGrants: HqCompLeaveGrantItem[];
  holidaySubstitutes: HqHolidaySubstituteItem[];
  attendanceLocks: HqAttendanceLockItem[];
}

export const EMPTY_WORK_MGMT_STATE: StoredWorkManagementState = {
  compGrants: [],
  holidaySubstitutes: [],
  attendanceLocks: [],
};

function normalizeWorkMgmtState(
  parsed: Partial<StoredWorkManagementState> | null | undefined
): StoredWorkManagementState {
  if (!parsed) {
    return {
      compGrants: [],
      holidaySubstitutes: [],
      attendanceLocks: [],
    };
  }
  return {
    compGrants: Array.isArray(parsed.compGrants) ? [...parsed.compGrants] : [],
    holidaySubstitutes: Array.isArray(parsed.holidaySubstitutes)
      ? [...parsed.holidaySubstitutes]
      : [],
    attendanceLocks: Array.isArray(parsed.attendanceLocks)
      ? [...parsed.attendanceLocks]
      : [],
  };
}

export async function readWorkMgmtStateServer(
  supabaseAdmin: SupabaseClient
): Promise<StoredWorkManagementState> {
  const parsed = await readHqKvPayload<Partial<StoredWorkManagementState>>(
    supabaseAdmin,
    WORK_MGMT_SETTING_KEY,
    WORK_MGMT_STORAGE_PATH
  );
  return normalizeWorkMgmtState(parsed);
}

export async function writeWorkMgmtStateServer(
  supabaseAdmin: SupabaseClient,
  state: StoredWorkManagementState
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    WORK_MGMT_SETTING_KEY,
    state,
    WORK_MGMT_STORAGE_PATH
  );
}

export async function mutateWorkMgmtStateServer<R = StoredWorkManagementState>(
  supabaseAdmin: SupabaseClient,
  mutator: (state: StoredWorkManagementState) => {
    nextState?: StoredWorkManagementState;
    result?: R;
    skipWrite?: boolean;
  } | void
): Promise<R> {
  return mutateHqKvPayload<Partial<StoredWorkManagementState>, R>(
    supabaseAdmin,
    WORK_MGMT_SETTING_KEY,
    (raw) => {
      const working = normalizeWorkMgmtState(raw);
      const out = mutator(working);
      const nextState = out && out.nextState ? out.nextState : working;
      const result =
        out && out.result !== undefined
          ? out.result
          : (nextState as unknown as R);
      return {
        nextPayload: nextState,
        result,
        skipWrite: out ? out.skipWrite : false,
      };
    },
    { legacyStoragePath: WORK_MGMT_STORAGE_PATH }
  );
}

export interface StoredRealtimeWorkLogs {
  logsByKey: Record<string, HqRealtimeWorkLog>;
}

export async function readRealtimeWorkLogsServer(
  supabaseAdmin: SupabaseClient
): Promise<Record<string, HqRealtimeWorkLog>> {
  const parsed = await readHqKvPayload<Partial<StoredRealtimeWorkLogs>>(
    supabaseAdmin,
    REALTIME_LOGS_SETTING_KEY,
    REALTIME_LOGS_STORAGE_PATH
  );
  if (!parsed || !parsed.logsByKey || typeof parsed.logsByKey !== "object") {
    return {};
  }
  return parsed.logsByKey;
}

export async function writeRealtimeWorkLogsServer(
  supabaseAdmin: SupabaseClient,
  logsByKey: Record<string, HqRealtimeWorkLog>
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    REALTIME_LOGS_SETTING_KEY,
    { logsByKey },
    REALTIME_LOGS_STORAGE_PATH
  );
}

/**
 * 특정 구성원·날짜(key)의 실시간 출퇴근 로그만 단일 쿼리로 원자적 병합·삭제합니다.
 * 오전 9시 동시 출근 타각 시 타 구성원의 출퇴근 기록 덮어쓰기를 원천 방지합니다.
 */
export async function patchRealtimeWorkLogsAtomic(
  supabaseAdmin: SupabaseClient,
  params: {
    setEntries?: Record<string, HqRealtimeWorkLog>;
    deleteKeys?: string[];
  }
): Promise<void> {
  await patchHqKvMapAtomic(supabaseAdmin, {
    settingKey: REALTIME_LOGS_SETTING_KEY,
    subKey: "logsByKey",
    setEntries: params.setEntries,
    deleteKeys: params.deleteKeys,
    legacyStoragePath: REALTIME_LOGS_STORAGE_PATH,
  });
}

export async function mutateRealtimeWorkLogsServer<
  R = Record<string, HqRealtimeWorkLog>,
>(
  supabaseAdmin: SupabaseClient,
  mutator: (logsByKey: Record<string, HqRealtimeWorkLog>) => {
    nextLogsByKey?: Record<string, HqRealtimeWorkLog>;
    result?: R;
    skipWrite?: boolean;
  } | void
): Promise<R> {
  return mutateHqKvPayload<Partial<StoredRealtimeWorkLogs>, R>(
    supabaseAdmin,
    REALTIME_LOGS_SETTING_KEY,
    (raw) => {
      const working =
        raw?.logsByKey && typeof raw.logsByKey === "object"
          ? { ...raw.logsByKey }
          : {};
      const out = mutator(working);
      const nextLogs = out && out.nextLogsByKey ? out.nextLogsByKey : working;
      const result =
        out && out.result !== undefined
          ? out.result
          : (nextLogs as unknown as R);
      return {
        nextPayload: { logsByKey: nextLogs },
        result,
        skipWrite: out ? out.skipWrite : false,
      };
    },
    { legacyStoragePath: REALTIME_LOGS_STORAGE_PATH }
  );
}

export interface StoredRecognizedWorkSchedules {
  schedulesByKey: Record<string, HqRecognizedDaySchedule>;
}

export async function readRecognizedWorkSchedulesServer(
  supabaseAdmin: SupabaseClient
): Promise<Record<string, HqRecognizedDaySchedule>> {
  const parsed = await readHqKvPayload<Partial<StoredRecognizedWorkSchedules>>(
    supabaseAdmin,
    RECOGNIZED_SCHEDULES_SETTING_KEY,
    RECOGNIZED_SCHEDULES_STORAGE_PATH
  );
  if (
    !parsed ||
    !parsed.schedulesByKey ||
    typeof parsed.schedulesByKey !== "object"
  ) {
    return {};
  }
  return parsed.schedulesByKey;
}

export async function writeRecognizedWorkSchedulesServer(
  supabaseAdmin: SupabaseClient,
  schedulesByKey: Record<string, HqRecognizedDaySchedule>
): Promise<void> {
  await writeHqKvPayload(
    supabaseAdmin,
    RECOGNIZED_SCHEDULES_SETTING_KEY,
    { schedulesByKey },
    RECOGNIZED_SCHEDULES_STORAGE_PATH
  );
}

export async function patchRecognizedWorkSchedulesAtomic(
  supabaseAdmin: SupabaseClient,
  params: {
    setEntries?: Record<string, HqRecognizedDaySchedule>;
    deleteKeys?: string[];
  }
): Promise<void> {
  await patchHqKvMapAtomic(supabaseAdmin, {
    settingKey: RECOGNIZED_SCHEDULES_SETTING_KEY,
    subKey: "schedulesByKey",
    setEntries: params.setEntries,
    deleteKeys: params.deleteKeys,
    legacyStoragePath: RECOGNIZED_SCHEDULES_STORAGE_PATH,
  });
}
