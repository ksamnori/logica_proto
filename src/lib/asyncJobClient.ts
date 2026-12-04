// src/lib/asyncJobClient.ts
// 브라우저에서 비동기 작업 큐(/api/async-jobs/[jobId]) 폴링 및 회의 음성 녹음·전사 파이프라인을 처리하는 공용 클라이언트 헬퍼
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

export interface SpeechRecorderConfig {
  recorder: MediaRecorder;
  mimeType: string;
  fileExt: string;
}

/**
 * 비-JSON 게이트웨이 에러(HTTP 413 Request Entity Too Large, 502/504 타임아웃 등)를
 * JSON 파싱 크래시("Unexpected token 'R'...") 없이 안전하게 판독합니다.
 */
async function readJsonResponseSafely<T = any>(
  res: Response,
  contextLabel: string
): Promise<{ parsed: T | null; rawText: string }> {
  const rawText = await res.text().catch(() => "");
  if (!rawText) {
    return { parsed: null, rawText: "" };
  }
  try {
    return { parsed: JSON.parse(rawText) as T, rawText };
  } catch {
    if (res.status === 413 || /Request Entity Too Large/i.test(rawText)) {
      throw new Error(
        `${contextLabel}: 녹음 파일 용량이 직접 전송 한도를 초과했습니다. 잠시 후 다시 시도해 주세요.`
      );
    }
    if (res.status === 504 || res.status === 502) {
      throw new Error(
        `${contextLabel}: 음성 분석 서버 응답 시간이 초과되었습니다 (HTTP ${res.status}).`
      );
    }
    if (res.status === 401 || res.status === 403) {
      throw new Error(
        `${contextLabel}: 인증 세션이 만료되었습니다. 다시 로그인해 주세요.`
      );
    }
    throw new Error(
      `${contextLabel} 서버 응답 오류 (HTTP ${res.status}): ${rawText
        .replace(/<[^>]*>/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 120)}`
    );
  }
}

/**
 * 모바일(iOS Safari / Android Chrome / 삼성 인터넷 / 하이브리드 웹뷰) 및 데스크톱에서
 * 음성 인식(16kHz 모노)에 최적화된 마이크 스트림을 안전하게 획득합니다.
 */
export async function acquireSpeechMicStream(
  timeoutMs = 10_000
): Promise<MediaStream> {
  if (
    typeof navigator === "undefined" ||
    !navigator.mediaDevices ||
    typeof navigator.mediaDevices.getUserMedia !== "function"
  ) {
    throw new Error(
      "이 브라우저 환경에서는 마이크 녹음을 지원하지 않습니다. HTTPS 보안 연결 및 앱 마이크 권한을 확인해 주세요."
    );
  }

  const requestMic = async (): Promise<MediaStream> => {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: { ideal: 1 },
          sampleRate: { ideal: 16000 },
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
    } catch (firstErr: any) {
      const errName = String(firstErr?.name || "");
      if (
        errName === "NotAllowedError" ||
        errName === "PermissionDeniedError"
      ) {
        throw firstErr;
      }
      // 일부 모바일 기기에서 세부 오디오 제약조건을 거부할 경우 기본 오디오로 재시도
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    }
  };

  return await Promise.race([
    requestMic(),
    new Promise<MediaStream>((_, reject) =>
      setTimeout(() => reject(new Error("MIC_TIMEOUT")), timeoutMs)
    ),
  ]);
}

/**
 * 기기별 지원 코덱(Opus WebM / AAC MP4 / OGG)을 자동 감지하고
 * 음성 전용 32kbps 비트레이트(~240KB/분, 15분 회의 약 3.5MB)로 MediaRecorder를 생성합니다.
 */
export function createOptimalSpeechRecorder(
  stream: MediaStream
): SpeechRecorderConfig {
  const candidates: Array<{ mime: string; cleanMime: string; ext: string }> = [
    { mime: "audio/webm;codecs=opus", cleanMime: "audio/webm", ext: "webm" },
    { mime: "audio/webm", cleanMime: "audio/webm", ext: "webm" },
    { mime: "audio/mp4;codecs=mp4a.40.2", cleanMime: "audio/mp4", ext: "m4a" },
    { mime: "audio/mp4", cleanMime: "audio/mp4", ext: "m4a" },
    { mime: "audio/ogg;codecs=opus", cleanMime: "audio/ogg", ext: "ogg" },
  ];

  let chosenMime = "";
  let cleanMime = "audio/webm";
  let fileExt = "webm";

  if (
    typeof MediaRecorder !== "undefined" &&
    typeof MediaRecorder.isTypeSupported === "function"
  ) {
    for (const c of candidates) {
      try {
        if (MediaRecorder.isTypeSupported(c.mime)) {
          chosenMime = c.mime;
          cleanMime = c.cleanMime;
          fileExt = c.ext;
          break;
        }
      } catch {
        // ignore
      }
    }
  }

  let recorder: MediaRecorder;
  try {
    recorder = chosenMime
      ? new MediaRecorder(stream, {
          mimeType: chosenMime,
          audioBitsPerSecond: 32_000,
        })
      : new MediaRecorder(stream, { audioBitsPerSecond: 32_000 });
  } catch {
    recorder = chosenMime
      ? new MediaRecorder(stream, { mimeType: chosenMime })
      : new MediaRecorder(stream);
  }

  const actualMime = String(recorder.mimeType || chosenMime || cleanMime).toLowerCase();
  if (actualMime.includes("mp4") || actualMime.includes("aac") || actualMime.includes("m4a")) {
    cleanMime = "audio/mp4";
    fileExt = "m4a";
  } else if (actualMime.includes("ogg")) {
    cleanMime = "audio/ogg";
    fileExt = "ogg";
  } else if (actualMime.includes("wav")) {
    cleanMime = "audio/wav";
    fileExt = "wav";
  } else {
    cleanMime = "audio/webm";
    fileExt = "webm";
  }

  return { recorder, mimeType: cleanMime, fileExt };
}

export function inferAudioExtFromBlob(blob: Blob): {
  ext: string;
  contentType: string;
} {
  const t = String(blob.type || "").toLowerCase();
  if (t.includes("mp4") || t.includes("m4a") || t.includes("aac")) {
    return { ext: "m4a", contentType: "audio/mp4" };
  }
  if (t.includes("ogg")) {
    return { ext: "ogg", contentType: "audio/ogg" };
  }
  if (t.includes("wav")) {
    return { ext: "wav", contentType: "audio/wav" };
  }
  if (t.includes("mpeg") || t.includes("mp3")) {
    return { ext: "mp3", contentType: "audio/mpeg" };
  }
  return { ext: "webm", contentType: "audio/webm" };
}

/**
 * 녹음 중 모바일 화면 자동 꺼짐으로 인한 마이크 중단을 방지하기 위한 Wake Lock 헬퍼
 */
export async function requestRecordingWakeLock(): Promise<(() => void) | null> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: { request: (type: "screen") => Promise<{ release: () => Promise<void> }> };
    };
    if (!nav.wakeLock?.request) return null;
    const sentinel = await nav.wakeLock.request("screen");
    return () => {
      void sentinel.release().catch(() => {});
    };
  } catch {
    return null;
  }
}

function encodeMono16BitWav(samples: Float32Array, sampleRate: number): Blob {
  const numSamples = samples.length;
  const byteLength = 44 + numSamples * 2;
  const buffer = new ArrayBuffer(byteLength);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i += 1) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, numSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i += 1) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  return new Blob([buffer], { type: "audio/wav" });
}

/**
 * 스토리지 업로드까지 불가능한 예외 상황에서 대용량 녹음(>3.5MB)을
 * 서버리스 본문 제한(4.5MB) 미만의 12kHz 모노 WAV 조각(~120초/조각, 약 2.88MB)으로 안전 분할합니다.
 */
async function splitLargeAudioToSafeWavChunks(
  audioBlob: Blob
): Promise<Array<{ blob: Blob; offsetMs: number }>> {
  const AudioCtx =
    typeof window !== "undefined"
      ? window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      : undefined;
  if (!AudioCtx) {
    throw new Error("대용량 오디오 분할을 위한 브라우저 오디오 엔진을 사용할 수 없습니다.");
  }

  const ctx = new AudioCtx();
  try {
    const arrBuf = await audioBlob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrBuf.slice(0));
    const targetRate = 12000;
    const totalFrames = Math.max(1, Math.ceil(decoded.duration * targetRate));

    let monoSamples: Float32Array;
    if (typeof OfflineAudioContext !== "undefined") {
      const offline = new OfflineAudioContext(1, totalFrames, targetRate);
      const src = offline.createBufferSource();
      src.buffer = decoded;
      src.connect(offline.destination);
      src.start(0);
      const rendered = await offline.startRendering();
      monoSamples = rendered.getChannelData(0);
    } else {
      const ch0 = decoded.getChannelData(0);
      const ratio = decoded.sampleRate / targetRate;
      monoSamples = new Float32Array(totalFrames);
      for (let i = 0; i < totalFrames; i += 1) {
        const idx = Math.min(ch0.length - 1, Math.floor(i * ratio));
        monoSamples[i] = ch0[idx];
      }
    }

    // 12kHz * 2bytes * 115초 ≈ 2.76MB (< 4.5MB Vercel 한도 여유 통과)
    const chunkSec = 115;
    const samplesPerChunk = targetRate * chunkSec;
    const chunks: Array<{ blob: Blob; offsetMs: number }> = [];

    for (let start = 0; start < monoSamples.length; start += samplesPerChunk) {
      const slice = monoSamples.subarray(
        start,
        Math.min(monoSamples.length, start + samplesPerChunk)
      );
      if (slice.length === 0) continue;
      const offsetMs = Math.round((start / targetRate) * 1000);
      chunks.push({
        blob: encodeMono16BitWav(slice, targetRate),
        offsetMs,
      });
    }
    return chunks;
  } finally {
    await ctx.close().catch(() => {});
  }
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
      if (err instanceof TypeError && consecutiveTransientErrors < 4) {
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
 * 회의 음성을 Supabase Storage(전용 임시 버킷 Signed Upload URL)로 직행 업로드한 뒤
 * 1) 비동기 큐 사용 가능 시 -> 백그라운드 워커([Clova 화자분리 STT -> OpenAI 요약]) 실행
 * 2) 비동기 큐 미설치 환경 -> 업로드된 Storage 경로만 JSON(150B)으로 /api/clova-speech 에 전달하여
 *    4.5MB 서버리스 요청 본문 한도 없이 장시간 녹음을 전사
 * 3) 스토리지 직행 업로드마저 실패할 경우 -> 3.5MB 이하는 직접 전송, 초과분은 12kHz WAV 분할 전송으로 폴백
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

  if (!audioBlob || audioBlob.size < 256) {
    return { emptyAudio: true, segments: [], aiResult: null };
  }

  const { ext, contentType } = inferAudioExtFromBlob(audioBlob);
  const authHeaders: Record<string, string> = accessToken
    ? { Authorization: `Bearer ${accessToken}` }
    : {};

  let uploadedStorageRef: { bucket: string; storagePath: string } | null = null;

  try {
    onStage?.("녹음 음성 파일 업로드 준비 중...", 5);
    const urlRes = await fetch("/api/async-jobs/meeting-audio", {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({
        action: "CREATE_UPLOAD_URL",
        ext,
        contentType,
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
      const targetBucket = String(urlJson.bucket || "meeting_audio_temp");
      onStage?.("녹음 음성 파일 업로드 중...", 12);

      let { error: upErr } = await supabaseClient.storage
        .from(targetBucket)
        .uploadToSignedUrl(urlJson.storagePath, urlJson.uploadToken, audioBlob, {
          contentType,
        });

      // 클라이언트 세션 토큰 만료 등으로 SDK 업로드가 실패한 경우 서명된 URL로 직접 PUT 재시도
      if (upErr && urlJson.signedUrl) {
        try {
          const putRes = await fetch(String(urlJson.signedUrl), {
            method: "PUT",
            headers: { "Content-Type": contentType },
            body: audioBlob,
          });
          if (putRes.ok) {
            upErr = null;
          }
        } catch {
          // fallback below
        }
      }

      // 혹시 버킷 MIME 제한이 걸려 있는 경우 octet-stream으로 1회 재시도
      if (upErr) {
        const retryUrlRes = await fetch("/api/async-jobs/meeting-audio", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            ...authHeaders,
          },
          body: JSON.stringify({
            action: "CREATE_UPLOAD_URL",
            ext,
            contentType: "application/octet-stream",
          }),
        });
        const retryJson = await retryUrlRes.json().catch(() => null);
        if (retryUrlRes.ok && retryJson?.storagePath && retryJson?.uploadToken) {
          const retryBucket = String(retryJson.bucket || targetBucket);
          const retryUp = await supabaseClient.storage
            .from(retryBucket)
            .uploadToSignedUrl(
              retryJson.storagePath,
              retryJson.uploadToken,
              new Blob([audioBlob], { type: "application/octet-stream" }),
              { contentType: "application/octet-stream" }
            );
          if (!retryUp.error) {
            upErr = null;
            uploadedStorageRef = {
              bucket: retryBucket,
              storagePath: String(retryJson.storagePath),
            };
          }
        }
      } else {
        uploadedStorageRef = {
          bucket: targetBucket,
          storagePath: String(urlJson.storagePath),
        };
      }

      if (uploadedStorageRef) {
        const startRes = await fetch("/api/async-jobs/meeting-audio", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            ...authHeaders,
          },
          body: JSON.stringify({
            action: "START_JOB",
            bucket: uploadedStorageRef.bucket,
            storagePath: uploadedStorageRef.storagePath,
            ext,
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

        // START_JOB이 명시적 에러(환경변수 누락 등)로 스토리지 파일을 이미 삭제한 경우
        if (!startRes.ok && startJson?.error) {
          uploadedStorageRef = null;
          throw new Error(String(startJson.error));
        }
        if (startJson?.fallbackSync && !startJson?.keepStorageObject) {
          uploadedStorageRef = null;
        }
      }
    }
  } catch (asyncErr: any) {
    if (
      asyncErr instanceof Error &&
      /클로바|OPENAI|환경변수|음성 인식|회의록|시간.*초과|인증 세션/.test(
        asyncErr.message
      )
    ) {
      throw asyncErr;
    }
  }

  const sttEndpoint =
    scope === "hq" ? "/api/clova-speech?scope=hq" : "/api/clova-speech";

  let segments: TSeg[] = [];

  // 경로 A: 스토리지에 이미 업로드된 경우 -> 150바이트 JSON으로 서버에서 직접 다운로드·전사 (4.5MB 본문 제한 완전 우회)
  if (uploadedStorageRef) {
    onStage?.("음성 인식(화자 분리 STT) 변환 중...", 32);
    const sttRes = await fetch(sttEndpoint, {
      method: "POST",
      credentials: "same-origin",
      headers: {
        "Content-Type": "application/json",
        ...authHeaders,
      },
      body: JSON.stringify({
        bucket: uploadedStorageRef.bucket,
        storagePath: uploadedStorageRef.storagePath,
        fileName:
          scope === "hq" ? `hq_meeting_record.${ext}` : `meeting_record.${ext}`,
        scope,
      }),
    });
    const { parsed: sttData } = await readJsonResponseSafely<any>(
      sttRes,
      "음성 인식(STT)"
    );
    if (!sttRes.ok || !sttData?.success) {
      throw new Error(sttData?.error || "음성 인식(STT) 변환에 실패했습니다.");
    }
    segments = sttData.segments || [];
  } else if (audioBlob.size <= 3.6 * 1024 * 1024) {
    // 경로 B: 3.6MB 이하 단문 녹음 -> FormData 직접 전송
    onStage?.("음성 인식(화자 분리 STT) 변환 중...", 32);
    const formData = new FormData();
    formData.append(
      "media",
      audioBlob,
      scope === "hq" ? `hq_meeting_record.${ext}` : `meeting_record.${ext}`
    );
    if (scope === "hq") {
      formData.append("scope", "hq");
    }

    const sttRes = await fetch(sttEndpoint, {
      method: "POST",
      credentials: "same-origin",
      headers: authHeaders,
      body: formData,
    });
    const { parsed: sttData } = await readJsonResponseSafely<any>(
      sttRes,
      "음성 인식(STT)"
    );
    if (!sttRes.ok || !sttData?.success) {
      throw new Error(sttData?.error || "음성 인식(STT) 변환에 실패했습니다.");
    }
    segments = sttData.segments || [];
  } else {
    // 경로 C: 스토리지 업로드 불가 + 3.6MB 초과 대용량 녹음 -> 클라이언트 12kHz WAV 자동 분할 전송
    onStage?.("장시간 녹음 파일 분할 준비 중...", 22);
    const wavChunks = await splitLargeAudioToSafeWavChunks(audioBlob);
    const combined: any[] = [];

    for (let idx = 0; idx < wavChunks.length; idx += 1) {
      const item = wavChunks[idx];
      const pct = Math.min(68, 25 + Math.round(((idx + 1) / wavChunks.length) * 42));
      onStage?.(
        `음성 인식(STT) 분할 변환 중 (${idx + 1}/${wavChunks.length})...`,
        pct
      );
      const fd = new FormData();
      fd.append(
        "media",
        item.blob,
        scope === "hq"
          ? `hq_meeting_part_${idx + 1}.wav`
          : `meeting_part_${idx + 1}.wav`
      );
      if (scope === "hq") {
        fd.append("scope", "hq");
      }
      const partRes = await fetch(sttEndpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: authHeaders,
        body: fd,
      });
      const { parsed: partData } = await readJsonResponseSafely<any>(
        partRes,
        `음성 인식(${idx + 1}/${wavChunks.length})`
      );
      if (!partRes.ok || !partData?.success) {
        throw new Error(
          partData?.error || "분할 음성 인식(STT) 변환 중 오류가 발생했습니다."
        );
      }
      const partSegs: any[] = Array.isArray(partData.segments)
        ? partData.segments
        : [];
      for (const seg of partSegs) {
        combined.push({
          ...seg,
          start: Number(seg.start || 0) + item.offsetMs,
          end: Number(seg.end || 0) + item.offsetMs,
        });
      }
    }
    segments = combined as TSeg[];
  }

  onSegmentsReady?.(segments);

  const textForAi = segments
    .map((t: any) => `${t.speaker}: ${t.text}`)
    .join("\n")
    .trim();

  if (!textForAi) {
    return { emptyAudio: true, segments: [], aiResult: null };
  }

  onStage?.("AI 회의록 핵심 요약 분석 중...", 78);
  const aiRes = await fetch("/api/ai-minutes", {
    method: "POST",
    credentials: "same-origin",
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
  const { parsed: aiData } = await readJsonResponseSafely<any>(
    aiRes,
    "AI 회의록 요약"
  );
  if (!aiRes.ok || !aiData?.success) {
    throw new Error(aiData?.error || "AI 요약 분석에 실패했습니다.");
  }

  return {
    emptyAudio: false,
    segments,
    aiResult: (aiData.data ?? null) as TAi | null,
  };
}
