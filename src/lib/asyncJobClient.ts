// src/lib/asyncJobClient.ts
// 브라우저에서 비동기 작업 큐(/api/async-jobs/[jobId]) 상태를 폴링하는 공용 클라이언트 헬퍼
import type { SupabaseClient } from "@supabase/supabase-js";

export type AsyncJobStatus = "QUEUED" | "PROCESSING" | "SUCCEEDED" | "FAILED";

export interface AsyncJobSnapshot<T = any> {
  jobId: string;
  jobType: string;
  status: AsyncJobStatus;
  progress: number;
  stageLabel: string;
  resultData: T | null;
  downloadUrl: string | null;
  artifactFilename: string | null;
  errorMessage: string | null;
}

export interface PollAsyncJobOptions {
  jobId: string;
  accessToken?: string | null;
  pollIntervalMs?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (snapshot: AsyncJobSnapshot) => void;
}

export async function pollAsyncJobUntilDone<T = any>(
  options: PollAsyncJobOptions
): Promise<AsyncJobSnapshot<T>> {
  const {
    jobId,
    accessToken,
    pollIntervalMs = 1200,
    timeoutMs = 240_000,
    signal,
    onProgress,
  } = options;

  const deadline = Date.now() + timeoutMs;
  let consecutiveTransientErrors = 0;

  while (Date.now() < deadline) {
    if (signal?.aborted) {
      const abortErr = new Error("작업 대기가 취소되었습니다.");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    try {
      const res = await fetch(`/api/async-jobs/${encodeURIComponent(jobId)}`, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
        headers: accessToken
          ? { Authorization: `Bearer ${accessToken}` }
          : undefined,
        ...(signal ? { signal } : {}),
      });

      const body = await res.json().catch(() => null);
      if (!res.ok || !body?.success || !body?.job) {
        if (res.status >= 500 && consecutiveTransientErrors < 4) {
          consecutiveTransientErrors += 1;
          await new Promise((r) => setTimeout(r, pollIntervalMs * 1.5));
          continue;
        }
        throw new Error(
          body?.error || `비동기 작업 조회 실패 (HTTP ${res.status})`
        );
      }

      consecutiveTransientErrors = 0;
      const snap = body.job as AsyncJobSnapshot<T>;
      onProgress?.(snap);

      if (snap.status === "SUCCEEDED") {
        return snap;
      }
      if (snap.status === "FAILED") {
        throw new Error(
          snap.errorMessage || "백그라운드 작업 처리 중 오류가 발생했습니다."
        );
      }
    } catch (err: any) {
      if (err?.name === "AbortError") throw err;
      // 일시적 네트워크 끊김(모바일 화면 전환 등)은 최대 4회까지 복구 허용
      if (
        err instanceof TypeError &&
        consecutiveTransientErrors < 4
      ) {
        consecutiveTransientErrors += 1;
        await new Promise((r) => setTimeout(r, pollIntervalMs * 1.5));
        continue;
      }
      throw err;
    }

    await new Promise((r) => setTimeout(r, pollIntervalMs));
  }

  throw new Error(
    `백그라운드 작업 대기 시간(${Math.round(timeoutMs / 1000)}초)을 초과했습니다.`
  );
}

export interface MeetingAudioPipelineResult<TSeg = any, TAi = any> {
  emptyAudio: boolean;
  segments: TSeg[];
  aiResult: TAi | null;
}

/**
 * 장시간 회의 음성을 Supabase Storage(Signed Upload URL)로 직행 업로드한 뒤
 * 백그라운드 워커([Clova 화자분리 STT -> OpenAI 회의록 요약])로 비동기 실행합니다.
 * - 4.5MB 서버리스 요청 본문 한도와 60초 HTTP 타임아웃을 동시에 해소하며,
 * - 비동기 큐 미설치 환경에서는 자동으로 기존 동기식(/api/clova-speech -> /api/ai-minutes)으로 폴백합니다.
 */
export async function runMeetingAudioPipelineClient<TSeg = any, TAi = any>(params: {
  supabaseClient: SupabaseClient;
  audioBlob: Blob;
  attendees: string;
  scope: "hq" | "academy";
  accessToken?: string | null;
  onSegmentsReady?: (segments: TSeg[]) => void;
  onStage?: (stageLabel: string, progress: number) => void;
}): Promise<MeetingAudioPipelineResult<TSeg, TAi>> {
  const {
    supabaseClient,
    audioBlob,
    attendees,
    scope,
    accessToken,
    onSegmentsReady,
    onStage,
  } = params;

  const authHeaders: Record<string, string> = accessToken
    ? { Authorization: `Bearer ${accessToken}` }
    : {};

  try {
    onStage?.("녹음 음성 파일 업로드 준비 중...", 5);
    const urlRes = await fetch("/api/async-jobs/meeting-audio", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({
        action: "CREATE_UPLOAD_URL",
        ext: "webm",
      }),
    });

    const urlJson = await urlRes.json().catch(() => null);
    if (
      urlRes.ok &&
      urlJson?.success &&
      !urlJson?.fallbackSync &&
      urlJson.storagePath &&
      urlJson.uploadToken
    ) {
      onStage?.("녹음 음성 파일 업로드 중...", 12);
      const { error: upErr } = await supabaseClient.storage
        .from("system_images")
        .uploadToSignedUrl(
          urlJson.storagePath,
          urlJson.uploadToken,
          audioBlob,
          { contentType: audioBlob.type || "audio/webm" }
        );

      if (!upErr) {
        const startRes = await fetch("/api/async-jobs/meeting-audio", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            ...authHeaders,
          },
          body: JSON.stringify({
            action: "START_JOB",
            storagePath: urlJson.storagePath,
            attendees,
            scope,
          }),
        });

        const startJson = await startRes.json().catch(() => null);
        if (
          startRes.ok &&
          startJson?.success &&
          !startJson?.fallbackSync &&
          startJson.jobId
        ) {
          let emittedSegments = false;
          const doneSnap = await pollAsyncJobUntilDone<
            MeetingAudioPipelineResult<TSeg, TAi>
          >({
            jobId: startJson.jobId,
            accessToken,
            pollIntervalMs: 1400,
            timeoutMs: 280_000,
            onProgress: (snap) => {
              onStage?.(snap.stageLabel, snap.progress);
              const partialSegs = snap.resultData?.segments;
              if (
                !emittedSegments &&
                Array.isArray(partialSegs) &&
                partialSegs.length > 0
              ) {
                emittedSegments = true;
                onSegmentsReady?.(partialSegs);
              }
            },
          });

          const out = doneSnap.resultData;
          if (!out || out.emptyAudio) {
            return { emptyAudio: true, segments: [], aiResult: null };
          }
          if (!emittedSegments && Array.isArray(out.segments)) {
            onSegmentsReady?.(out.segments);
          }
          return {
            emptyAudio: false,
            segments: out.segments || [],
            aiResult: out.aiResult ?? null,
          };
        }
      }
    }
  } catch (asyncErr: any) {
    // 비동기 파이프라인 단계 중 명시적 비즈니스 에러(음성 인식 실패 등)는 그대로 전달하되,
    // 초기 연결 실패 시 아래 동기식 폴백 허용
    if (
      asyncErr instanceof Error &&
      /클로바|OPENAI|환경변수|음성 인식|회의록|시간.*초과/.test(asyncErr.message)
    ) {
      throw asyncErr;
    }
  }

  // 폴백: 기존 동기식 /api/clova-speech -> /api/ai-minutes 호출
  onStage?.("음성 인식(STT) 변환 중...", 30);
  const formData = new FormData();
  formData.append(
    "media",
    audioBlob,
    scope === "hq" ? "hq_meeting_record.webm" : "meeting_record.webm"
  );
  if (scope === "hq") {
    formData.append("scope", "hq");
  }

  const sttEndpoint =
    scope === "hq" ? "/api/clova-speech?scope=hq" : "/api/clova-speech";
  const sttRes = await fetch(sttEndpoint, {
    method: "POST",
    headers: authHeaders,
    body: formData,
  });
  const sttData = await sttRes.json();
  if (!sttData?.success) {
    throw new Error(sttData?.error || "음성 인식(STT) 변환 실패");
  }

  const segments: TSeg[] = sttData.segments || [];
  onSegmentsReady?.(segments);

  const textForAi = segments
    .map((t: any) => `${t.speaker}: ${t.text}`)
    .join("\n")
    .trim();

  if (!textForAi) {
    return { emptyAudio: true, segments: [], aiResult: null };
  }

  onStage?.("AI 회의록 요약 분석 중...", 75);
  const aiRes = await fetch("/api/ai-minutes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...authHeaders,
    },
    body: JSON.stringify({
      transcript: textForAi,
      attendees,
      ...(scope === "hq" ? { scope: "hq" } : {}),
    }),
  });
  const aiData = await aiRes.json();
  if (!aiData?.success) {
    throw new Error(aiData?.error || "AI 요약 분석 실패");
  }

  return {
    emptyAudio: false,
    segments,
    aiResult: (aiData.data ?? null) as TAi | null,
  };
}
