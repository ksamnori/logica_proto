// src/lib/questionRateCalibrationClient.ts
// 채점·수정·삭제 발생 시 UI 흐름 및 DB 트랜잭션 락(55P03)을 절대 방해하지 않도록
// 연속 이벤트를 디바운스 병합하고 단일 인플라이트(Single-Flight)로 백그라운드 보정을 실행합니다.

export interface RealtimeCalibrationPayload {
  questionIds?: Array<string | number | null | undefined>;
  tqIds?: Array<string | number | null | undefined>;
  assignmentIds?: Array<string | number | null | undefined>;
  examIds?: Array<string | null | undefined>;
  homeworkIds?: Array<string | number | null | undefined>;
  studentIds?: Array<string | null | undefined>;
}

const CALIBRATION_DEBOUNCE_MS = 1800;

interface PendingCalibrationBucket {
  questionIds: Set<string>;
  tqIds: Set<string>;
  assignmentIds: Set<number>;
  examIds: Set<string>;
  homeworkIds: Set<number>;
  studentIds: Set<string>;
}

const pendingBucket: PendingCalibrationBucket = {
  questionIds: new Set<string>(),
  tqIds: new Set<string>(),
  assignmentIds: new Set<number>(),
  examIds: new Set<string>(),
  homeworkIds: new Set<number>(),
  studentIds: new Set<string>(),
};

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let isFlushing = false;
let lifecycleHookAttached = false;

function hasPendingItems(): boolean {
  return (
    pendingBucket.questionIds.size > 0 ||
    pendingBucket.tqIds.size > 0 ||
    pendingBucket.assignmentIds.size > 0 ||
    pendingBucket.examIds.size > 0 ||
    pendingBucket.homeworkIds.size > 0
  );
}

function drainPendingSnapshot() {
  const snapshot = {
    questionIds: Array.from(pendingBucket.questionIds),
    tqIds: Array.from(pendingBucket.tqIds),
    assignmentIds: Array.from(pendingBucket.assignmentIds),
    examIds: Array.from(pendingBucket.examIds),
    homeworkIds: Array.from(pendingBucket.homeworkIds),
    studentIds: Array.from(pendingBucket.studentIds),
  };
  pendingBucket.questionIds.clear();
  pendingBucket.tqIds.clear();
  pendingBucket.assignmentIds.clear();
  pendingBucket.examIds.clear();
  pendingBucket.homeworkIds.clear();
  pendingBucket.studentIds.clear();
  return snapshot;
}

async function flushCalibrationQueue(immediateKeepalive: boolean = false): Promise<void> {
  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  if (!hasPendingItems()) return;

  // 이미 이전 보정 요청이 진행 중이면 완료 후 다음 루프에서 합쳐서 전송 (페이지 종료 시 제외)
  if (isFlushing && !immediateKeepalive) {
    debounceTimer = setTimeout(() => {
      void flushCalibrationQueue(false);
    }, CALIBRATION_DEBOUNCE_MS);
    return;
  }

  const snapshot = drainPendingSnapshot();
  isFlushing = true;

  try {
    await fetch("/api/question-calibration", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      keepalive: true,
      body: JSON.stringify({
        action: "realtime",
        ...snapshot,
      }),
    });
  } catch {
    // 백그라운드 보정 실패가 채점 UI에 영향을 주지 않도록 무시
  } finally {
    isFlushing = false;
    if (hasPendingItems() && debounceTimer === null) {
      debounceTimer = setTimeout(() => {
        void flushCalibrationQueue(false);
      }, CALIBRATION_DEBOUNCE_MS);
    }
  }
}

function ensureLifecycleFlushHook(): void {
  if (lifecycleHookAttached || typeof window === "undefined") return;
  lifecycleHookAttached = true;

  const handleHide = () => {
    if (hasPendingItems()) {
      void flushCalibrationQueue(true);
    }
  };

  window.addEventListener("pagehide", handleHide);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") {
      handleHide();
    }
  });
}

export function triggerRealtimeQuestionCalibration(payload: RealtimeCalibrationPayload): void {
  if (typeof window === "undefined") return;
  ensureLifecycleFlushHook();

  for (const v of payload.questionIds || []) {
    const s = String(v ?? "").trim();
    if (s) pendingBucket.questionIds.add(s);
  }
  for (const v of payload.tqIds || []) {
    const s = String(v ?? "").trim();
    if (s) pendingBucket.tqIds.add(s);
  }
  for (const v of payload.assignmentIds || []) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) pendingBucket.assignmentIds.add(n);
  }
  for (const v of payload.examIds || []) {
    const s = String(v ?? "").trim();
    if (s) pendingBucket.examIds.add(s);
  }
  for (const v of payload.homeworkIds || []) {
    const n = Number(v);
    if (Number.isFinite(n) && n > 0) pendingBucket.homeworkIds.add(n);
  }
  for (const v of payload.studentIds || []) {
    const s = String(v ?? "").trim();
    if (s) pendingBucket.studentIds.add(s);
  }

  if (!hasPendingItems()) return;

  if (debounceTimer !== null) {
    clearTimeout(debounceTimer);
  }
  debounceTimer = setTimeout(() => {
    void flushCalibrationQueue(false);
  }, CALIBRATION_DEBOUNCE_MS);
}
