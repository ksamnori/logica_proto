// src/lib/asyncJobClient.ts
// 브라우저에서 비동기 작업 큐(/api/async-jobs/[jobId]) 폴링 및 회의 음성 녹음·전사 파이프라인을 처리하는 공용 클라이언트 헬퍼
import { createClient, type SupabaseClient } from "@supabase/supabase-js";

const FALLBACK_SUPABASE_URL =
  process.env.NEXT_PUBLIC_SUPABASE_URL ||
  "https://kfwlmbwornivkrvoeqdh.supabase.co";
const FALLBACK_SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Imtmd2xtYndvcm5pdmtydm9lcWRoIiwicm9sZSI6ImFub24iLCJpYXQiOjE3Nzk3NDUzNzQsImV4cCI6MjA5NTMyMTM3NH0.Kh9MPHzUxf9xLRYTH_UqoIhxOm4lybA_OL8Z60H9vqo";

let statelessStorageClientSingleton: SupabaseClient | null = null;
function getStatelessStorageClient(): SupabaseClient {
  if (!statelessStorageClientSingleton) {
    statelessStorageClientSingleton = createClient(
      FALLBACK_SUPABASE_URL,
      FALLBACK_SUPABASE_ANON_KEY,
      {
        auth: {
          persistSession: false,
          autoRefreshToken: false,
          detectSessionInUrl: false,
        },
      }
    );
  }
  return statelessStorageClientSingleton;
}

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

export interface SpeechMicOptions {
  deviceId?: string;
}

export interface MixedMeetingAudioSession {
  /** MediaRecorder에 전달할 최종 오디오 스트림 */
  stream: MediaStream;
  /** 실시간 입력 볼륨 파형 측정용 AnalyserNode (사용 가능 시) */
  analyser: AnalyserNode | null;
  /** 시스템/스피커 오디오가 함께 믹싱되었는지 여부 */
  hasSystemAudio: boolean;
  /** 화면 공유 중단 등으로 스트림이 종료될 때 호출할 이벤트 등록용 원본 트랙들 */
  rawStreams: MediaStream[];
  /** 녹음 종료 시 모든 트랙 및 AudioContext 해제 */
  cleanup: () => void;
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

function getBrowserAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof window === "undefined") return undefined;
  return (
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext })
      .webkitAudioContext
  );
}

/**
 * 모바일(iOS Safari / Android Chrome / 삼성 인터넷 / 하이브리드 웹뷰) 및 데스크톱에서
 * 음성 인식(16kHz 모노)에 최적화된 마이크(또는 외장 스피커폰) 스트림을 안전하게 획득합니다.
 */
export async function acquireSpeechMicStream(
  timeoutMs = 10_000,
  options?: SpeechMicOptions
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

  const preferredDeviceId =
    options?.deviceId && options.deviceId !== "default"
      ? options.deviceId.trim()
      : "";

  const requestMic = async (): Promise<MediaStream> => {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: {
          ...(preferredDeviceId
            ? { deviceId: { exact: preferredDeviceId } }
            : {}),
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
      // 지정 장치가 분리되었거나 세부 오디오 제약조건을 거부한 경우 완화된 조건으로 재시도
      if (preferredDeviceId) {
        try {
          return await navigator.mediaDevices.getUserMedia({
            audio: { deviceId: { ideal: preferredDeviceId } },
          });
        } catch {
          // fallback to default audio below
        }
      }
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
 * PC 회의용: 선택한 마이크(스피커폰) 입력과 선택적 PC 스피커 출력음(화상회의 상대방 음성)을
 * Web Audio API로 실시간 믹싱하고 실시간 볼륨 파형 측정용 AnalyserNode를 함께 반환합니다.
 */
export async function acquireMixedMeetingAudioSession(params: {
  micDeviceId?: string;
  includeSystemAudio?: boolean;
  timeoutMs?: number;
}): Promise<MixedMeetingAudioSession> {
  const { micDeviceId, includeSystemAudio = false, timeoutMs = 12_000 } = params;
  const rawStreams: MediaStream[] = [];
  let audioCtx: AudioContext | null = null;

  const stopAll = () => {
    for (const s of rawStreams) {
      s.getTracks().forEach((t) => {
        try {
          t.stop();
        } catch {
          // ignore
        }
      });
    }
    if (audioCtx) {
      const ctxToClose = audioCtx;
      audioCtx = null;
      void ctxToClose.close().catch(() => {});
    }
  };

  try {
    const micStream = await acquireSpeechMicStream(timeoutMs, {
      deviceId: micDeviceId,
    });
    rawStreams.push(micStream);

    let displayStream: MediaStream | null = null;
    if (includeSystemAudio) {
      if (
        typeof navigator === "undefined" ||
        !navigator.mediaDevices ||
        typeof navigator.mediaDevices.getDisplayMedia !== "function"
      ) {
        throw new Error(
          "현재 브라우저에서는 PC 스피커(시스템 오디오) 캡처를 지원하지 않습니다. Chrome 또는 Edge 브라우저를 이용해 주세요."
        );
      }

      try {
        displayStream = await navigator.mediaDevices.getDisplayMedia({
          video: true,
          audio: {
            echoCancellation: false,
            noiseSuppression: false,
            autoGainControl: false,
          } as MediaTrackConstraints,
        });
      } catch (dispErr: any) {
        const name = String(dispErr?.name || "");
        if (name === "NotAllowedError" || name === "AbortError") {
          throw new Error("SYSTEM_AUDIO_CANCELLED");
        }
        throw new Error(
          "PC 스피커 오디오 공유를 시작하지 못했습니다. 공유 창에서 오디오 공유 옵션을 확인해 주세요."
        );
      }

      rawStreams.push(displayStream);
      if (displayStream.getAudioTracks().length === 0) {
        throw new Error(
          "공유 팝업 하단의 [시스템 오디오 공유] 또는 [탭 오디오 공유] 스위치를 켜주셔야 PC 스피커 소리가 함께 녹음됩니다."
        );
      }
    }

    const AudioCtx = getBrowserAudioContextConstructor();
    if (!AudioCtx) {
      return {
        stream: micStream,
        analyser: null,
        hasSystemAudio: false,
        rawStreams,
        cleanup: stopAll,
      };
    }

    audioCtx = new AudioCtx();
    if (audioCtx.state === "suspended") {
      await audioCtx.resume().catch(() => {});
    }

    const analyser = audioCtx.createAnalyser();
    analyser.fftSize = 64;
    analyser.smoothingTimeConstant = 0.75;

    if (displayStream && displayStream.getAudioTracks().length > 0) {
      const dest = audioCtx.createMediaStreamDestination();
      const micSource = audioCtx.createMediaStreamSource(micStream);
      const sysSource = audioCtx.createMediaStreamSource(
        new MediaStream(displayStream.getAudioTracks())
      );

      const micGain = audioCtx.createGain();
      micGain.gain.value = 1.0;
      const sysGain = audioCtx.createGain();
      sysGain.gain.value = 1.0;

      micSource.connect(micGain);
      sysSource.connect(sysGain);

      micGain.connect(dest);
      sysGain.connect(dest);

      micGain.connect(analyser);
      sysGain.connect(analyser);

      return {
        stream: dest.stream,
        analyser,
        hasSystemAudio: true,
        rawStreams,
        cleanup: stopAll,
      };
    }

    const micSource = audioCtx.createMediaStreamSource(micStream);
    micSource.connect(analyser);

    return {
      stream: micStream,
      analyser,
      hasSystemAudio: false,
      rawStreams,
      cleanup: stopAll,
    };
  } catch (err) {
    stopAll();
    throw err;
  }
}

/**
 * 단일 스트림에서 실시간 음량 막대(waveData) 배열을 추출하는 헬퍼
 */
export function sampleAnalyserWaveBars(
  analyser: AnalyserNode | null,
  barCount: number
): number[] {
  if (!analyser) {
    return Array<number>(barCount).fill(10);
  }
  const bins = new Uint8Array(analyser.frequencyBinCount);
  analyser.getByteFrequencyData(bins);
  const bars: number[] = [];
  const usableBins = Math.max(1, Math.min(bins.length, 24));
  for (let i = 0; i < barCount; i += 1) {
    const idx = Math.min(
      usableBins - 1,
      Math.floor((i / barCount) * usableBins)
    );
    const val = bins[idx] || 0; // 0..255
    bars.push(Math.round(8 + (val / 255) * 40));
  }
  return bars;
}

/**
 * 기기별 지원 코덱(AAC MP4 / OGG / Opus WebM)을 자동 감지하고
 * 음성 전용 32kbps 비트레이트(~240KB/분, 15분 회의 약 3.5MB)로 MediaRecorder를 생성합니다.
 * AAC MP4/M4A 및 OGG를 우선 선택하여 원본 다운로드 호환성까지 높입니다.
 */
export function createOptimalSpeechRecorder(
  stream: MediaStream
): SpeechRecorderConfig {
  const candidates: Array<{ mime: string; cleanMime: string; ext: string }> = [
    { mime: "audio/mp4;codecs=mp4a.40.2", cleanMime: "audio/mp4", ext: "m4a" },
    { mime: "audio/ogg;codecs=opus", cleanMime: "audio/ogg", ext: "ogg" },
    { mime: "audio/webm;codecs=opus", cleanMime: "audio/webm", ext: "webm" },
    { mime: "audio/mp4", cleanMime: "audio/mp4", ext: "m4a" },
    { mime: "audio/webm", cleanMime: "audio/webm", ext: "webm" },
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

  const actualMime = String(
    recorder.mimeType || chosenMime || cleanMime
  ).toLowerCase();
  if (
    actualMime.includes("mp4") ||
    actualMime.includes("aac") ||
    actualMime.includes("m4a")
  ) {
    cleanMime = "audio/mp4";
    fileExt = "m4a";
  } else if (actualMime.includes("ogg")) {
    cleanMime = "audio/ogg";
    fileExt = "ogg";
  } else if (actualMime.includes("wav")) {
    cleanMime = "audio/wav";
    fileExt = "wav";
  } else if (actualMime.includes("mpeg") || actualMime.includes("mp3")) {
    cleanMime = "audio/mpeg";
    fileExt = "mp3";
  } else {
    cleanMime = "audio/webm";
    fileExt = "webm";
  }

  return { recorder, mimeType: cleanMime, fileExt };
}

export function inferAudioExtFromBlob(
  blob: Blob,
  fileNameHint?: string | null
): {
  ext: string;
  contentType: string;
} {
  const rawType = String(blob.type || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  const nameExtMatch = String(fileNameHint || (blob as File)?.name || "")
    .trim()
    .match(/\.([a-z0-9]{2,6})$/i);
  const nameExt = nameExtMatch ? nameExtMatch[1].toLowerCase() : "";

  if (rawType.includes("wav") || nameExt === "wav") {
    return { ext: "wav", contentType: "audio/wav" };
  }
  if (rawType.includes("mpeg") || rawType.includes("mp3") || nameExt === "mp3") {
    return { ext: "mp3", contentType: "audio/mpeg" };
  }
  if (rawType.includes("flac") || nameExt === "flac") {
    return { ext: "flac", contentType: "audio/flac" };
  }
  if (rawType.includes("ogg") || nameExt === "ogg") {
    return { ext: "ogg", contentType: "audio/ogg" };
  }
  if (
    rawType.includes("mp4") ||
    rawType.includes("m4a") ||
    rawType.includes("aac") ||
    nameExt === "m4a" ||
    nameExt === "mp4" ||
    nameExt === "aac"
  ) {
    return { ext: "m4a", contentType: "audio/mp4" };
  }
  if (
    rawType.includes("3gp") ||
    nameExt === "3gp" ||
    nameExt === "3gpp"
  ) {
    return { ext: "3gp", contentType: "audio/3gpp" };
  }
  if (rawType.includes("amr") || nameExt === "amr") {
    return { ext: "amr", contentType: "audio/amr" };
  }
  if (rawType.includes("quicktime") || nameExt === "mov") {
    return { ext: "mov", contentType: "video/quicktime" };
  }
  return { ext: "webm", contentType: "audio/webm" };
}

/**
 * 녹음 중 모바일/PC 화면 자동 꺼짐으로 인한 마이크 중단을 방지하기 위한 Wake Lock 헬퍼
 */
export async function requestRecordingWakeLock(): Promise<(() => void) | null> {
  try {
    const nav = navigator as Navigator & {
      wakeLock?: {
        request: (
          type: "screen"
        ) => Promise<{ release: () => Promise<void> }>;
      };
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

function mixdownAndResampleAudioBuffer(
  decoded: AudioBuffer,
  targetRate: number
): Float32Array {
  const numChannels = Math.max(1, decoded.numberOfChannels);
  const srcLength = decoded.length;
  const totalFrames = Math.max(1, Math.ceil(decoded.duration * targetRate));
  const ratio = decoded.sampleRate / targetRate;

  const channels: Float32Array[] = [];
  for (let c = 0; c < numChannels; c += 1) {
    channels.push(decoded.getChannelData(c));
  }

  const out = new Float32Array(totalFrames);
  const invChannels = 1 / numChannels;

  for (let i = 0; i < totalFrames; i += 1) {
    const srcIdx = Math.min(srcLength - 1, Math.floor(i * ratio));
    let sum = 0;
    for (let c = 0; c < numChannels; c += 1) {
      sum += channels[c][srcIdx] || 0;
    }
    out[i] = sum * invChannels;
  }
  return out;
}

interface PreparedAudioPart {
  blob: Blob;
  ext: string;
  contentType: string;
  offsetMs: number;
}

/**
 * 네이버 클로바 스피치(/recognizer/upload)는 .webm 컨테이너 및 일부 모바일 조각난(fragmented) MP4/3GP/AMR을
 * "지원하지 않은 파일 포멧입니다." 오류로 거부합니다.
 * 따라서 브라우저에서 녹음/선택된 오디오를 모든 STT 엔진이 100% 수용하는 표준 RIFF 16-bit PCM Mono WAV로
 * 자동 정규화하며, 장시간 회의(>28분)는 스토리지 용량 한도(50MB) 이내의 15분 단위 WAV로 안전 분할합니다.
 */
async function prepareClovaCompatibleAudioParts(
  audioBlob: Blob,
  fileNameHint?: string | null,
  onStage?: (stageLabel: string, progress: number) => void
): Promise<PreparedAudioPart[]> {
  const inferred = inferAudioExtFromBlob(audioBlob, fileNameHint);

  // 이미 순수 표준 WAV / MP3 / FLAC 파일이고 단일 업로드 한도(38MB) 이내면 즉시 그대로 사용
  if (
    (inferred.ext === "wav" ||
      inferred.ext === "mp3" ||
      inferred.ext === "flac") &&
    audioBlob.size <= 38 * 1024 * 1024
  ) {
    return [
      {
        blob: audioBlob,
        ext: inferred.ext,
        contentType: inferred.contentType,
        offsetMs: 0,
      },
    ];
  }

  // 압축 원본이 35MB를 초과하는 초대용량 외부 영상/음성 파일은 브라우저 RAM 보호를 위해 원본 전송 (서버 폴백 활용)
  const AudioCtx = getBrowserAudioContextConstructor();
  if (!AudioCtx || audioBlob.size > 35 * 1024 * 1024) {
    return [
      {
        blob: audioBlob,
        ext: inferred.ext,
        contentType: inferred.contentType,
        offsetMs: 0,
      },
    ];
  }

  onStage?.("녹음 음성을 표준 호환 포맷(WAV)으로 최적화 중...", 6);
  const ctx = new AudioCtx();
  try {
    const arrBuf = await audioBlob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrBuf.slice(0));
    if (!decoded || decoded.duration <= 0.05) {
      return [
        {
          blob: audioBlob,
          ext: inferred.ext,
          contentType: inferred.contentType,
          offsetMs: 0,
        },
      ];
    }

    // 클로바 권장 샘플링 레이트(16kHz) 고정 적용:
    // - 22분(1320초) 이하: 16kHz 단일 WAV (최대 ~42.2MB < 50MB 버킷 한도)
    // - 22분 초과 장시간 회의: 16kHz 15분(900초, ~28.8MB) 단위로 안전 분할
    const targetRate = 16000;
    const isMultiPart = decoded.duration > 1320;
    const totalFrames = Math.max(1, Math.ceil(decoded.duration * targetRate));

    let monoSamples: Float32Array;
    if (
      typeof OfflineAudioContext !== "undefined" &&
      decoded.duration <= 1800
    ) {
      try {
        const offline = new OfflineAudioContext(1, totalFrames, targetRate);
        const src = offline.createBufferSource();
        src.buffer = decoded;
        src.connect(offline.destination);
        src.start(0);
        const rendered = await offline.startRendering();
        monoSamples = rendered.getChannelData(0);
      } catch {
        monoSamples = mixdownAndResampleAudioBuffer(decoded, targetRate);
      }
    } else {
      monoSamples = mixdownAndResampleAudioBuffer(decoded, targetRate);
    }

    if (!isMultiPart) {
      return [
        {
          blob: encodeMono16BitWav(monoSamples, targetRate),
          ext: "wav",
          contentType: "audio/wav",
          offsetMs: 0,
        },
      ];
    }

    const partSec = 900; // 15분 단위 (~28.8MB/파트)
    const samplesPerPart = targetRate * partSec;
    const parts: PreparedAudioPart[] = [];
    for (let start = 0; start < monoSamples.length; start += samplesPerPart) {
      const slice = monoSamples.subarray(
        start,
        Math.min(monoSamples.length, start + samplesPerPart)
      );
      if (slice.length === 0) continue;
      parts.push({
        blob: encodeMono16BitWav(slice, targetRate),
        ext: "wav",
        contentType: "audio/wav",
        offsetMs: Math.round((start / targetRate) * 1000),
      });
    }
    return parts;
  } catch (decodeErr) {
    console.warn(
      "[AudioPipeline] Browser WAV transcode skipped, falling back to raw blob:",
      decodeErr
    );
    return [
      {
        blob: audioBlob,
        ext: inferred.ext,
        contentType: inferred.contentType,
        offsetMs: 0,
      },
    ];
  } finally {
    await ctx.close().catch(() => {});
  }
}

/**
 * 스토리지 업로드/다운로드가 불가능한 환경에서도 장시간 녹음(>3.5MB)을
 * 서버리스 본문 제한(4.5MB) 미만의 16kHz 모노 WAV 조각(~85초/조각, 약 2.72MB)으로 안전 분할합니다.
 */
async function splitLargeAudioToSafeWavChunks(
  audioBlob: Blob
): Promise<Array<{ blob: Blob; offsetMs: number }>> {
  // 이미 당사 44바이트 표준 RIFF 16-bit Mono PCM WAV인 경우 재디코딩 없이 즉시 바이트 슬라이싱
  if (audioBlob.type === "audio/wav" && audioBlob.size > 44) {
    try {
      const headerBuf = await audioBlob.slice(0, 44).arrayBuffer();
      const hv = new DataView(headerBuf);
      const isRiffWave =
        hv.getUint32(0, false) === 0x52494646 && // "RIFF"
        hv.getUint32(8, false) === 0x57415645 && // "WAVE"
        hv.getUint16(20, true) === 1 && // PCM
        hv.getUint16(22, true) === 1 && // Mono
        hv.getUint16(34, true) === 16 && // 16-bit
        hv.getUint32(36, false) === 0x64617461; // "data"

      if (isRiffWave) {
        const sampleRate = hv.getUint32(24, true) || 16000;
        const bytesPerSec = sampleRate * 2;
        const chunkSec = Math.max(30, Math.floor((2.72 * 1024 * 1024) / bytesPerSec));
        const bytesPerChunk = chunkSec * bytesPerSec; // 항상 짝수(2-byte 정렬)
        const pcmTotalBytes = audioBlob.size - 44;
        const fastChunks: Array<{ blob: Blob; offsetMs: number }> = [];

        for (let byteOffset = 0; byteOffset < pcmTotalBytes; byteOffset += bytesPerChunk) {
          const endByte = Math.min(pcmTotalBytes, byteOffset + bytesPerChunk);
          const dataLen = endByte - byteOffset;
          if (dataLen <= 0) continue;

          const chunkHeader = new ArrayBuffer(44);
          new Uint8Array(chunkHeader).set(new Uint8Array(headerBuf));
          const chv = new DataView(chunkHeader);
          chv.setUint32(4, 36 + dataLen, true);
          chv.setUint32(40, dataLen, true);

          const pcmSlice = audioBlob.slice(44 + byteOffset, 44 + endByte);
          fastChunks.push({
            blob: new Blob([chunkHeader, pcmSlice], { type: "audio/wav" }),
            offsetMs: Math.round((byteOffset / bytesPerSec) * 1000),
          });
        }

        if (fastChunks.length > 0) {
          return fastChunks;
        }
      }
    } catch {
      // 아래 표준 오디오 디코딩 경로로 폴백
    }
  }

  const AudioCtx = getBrowserAudioContextConstructor();
  if (!AudioCtx) {
    throw new Error(
      "대용량 오디오 분할을 위한 브라우저 오디오 엔진을 사용할 수 없습니다."
    );
  }

  const ctx = new AudioCtx();
  try {
    const arrBuf = await audioBlob.arrayBuffer();
    const decoded = await ctx.decodeAudioData(arrBuf.slice(0));
    const targetRate = 16000;
    const monoSamples = mixdownAndResampleAudioBuffer(decoded, targetRate);

    const chunkSec = 85; // 16kHz * 2bytes * 85초 ≈ 2.72MB (< 4.5MB 안전 통과)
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

function isStorageReadMissError(msg?: string | null): boolean {
  const s = String(msg || "");
  return /STORAGE_READ_FAILED|불러오지 못했습니다|읽을 수 없습니다|Object not found|not found/i.test(
    s
  );
}

async function transcribeBlobViaDirectFormData<TSeg = any>(params: {
  blob: Blob;
  ext: string;
  scope: "hq" | "academy";
  sttEndpoint: string;
  authHeaders: Record<string, string>;
  baseOffsetMs?: number;
  onStage?: (stageLabel: string, progress: number) => void;
}): Promise<TSeg[]> {
  const {
    blob,
    ext,
    scope,
    sttEndpoint,
    authHeaders,
    baseOffsetMs = 0,
    onStage,
  } = params;

  if (blob.size <= 3.5 * 1024 * 1024) {
    onStage?.("음성 인식(화자 분리 STT) 변환 중...", 32);
    const formData = new FormData();
    formData.append(
      "media",
      blob,
      scope === "hq"
        ? `hq_meeting_record.${ext}`
        : `meeting_record.${ext}`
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
      throw new Error(
        sttData?.error || "음성 인식(STT) 변환에 실패했습니다."
      );
    }
    const rawSegs: any[] = Array.isArray(sttData.segments)
      ? sttData.segments
      : [];
    return (baseOffsetMs > 0
      ? rawSegs.map((seg) => ({
          ...seg,
          start: Number(seg.start || 0) + baseOffsetMs,
          end: Number(seg.end || 0) + baseOffsetMs,
        }))
      : rawSegs) as TSeg[];
  }

  onStage?.("장시간 녹음 파일 구간 분할 변환 준비 중...", 22);
  const wavChunks = await splitLargeAudioToSafeWavChunks(blob);
  const combined: any[] = [];

  for (let idx = 0; idx < wavChunks.length; idx += 1) {
    const item = wavChunks[idx];
    const pct = Math.min(
      68,
      25 + Math.round(((idx + 1) / wavChunks.length) * 42)
    );
    onStage?.(
      `음성 인식(STT) 구간 변환 중 (${idx + 1}/${wavChunks.length})...`,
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
        start: Number(seg.start || 0) + baseOffsetMs + item.offsetMs,
        end: Number(seg.end || 0) + baseOffsetMs + item.offsetMs,
      });
    }
  }
  return combined as TSeg[];
}

async function uploadBlobToMeetingTempStorage(params: {
  supabaseClient: SupabaseClient;
  blob: Blob;
  ext: string;
  contentType: string;
  authHeaders: Record<string, string>;
}): Promise<{ bucket: string; storagePath: string } | null> {
  const { supabaseClient, blob, ext, contentType, authHeaders } = params;
  const cleanStorageClient = getStatelessStorageClient();

  try {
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
      !urlRes.ok ||
      !urlJson?.success ||
      urlJson?.fallbackSync ||
      !urlJson.storagePath ||
      !urlJson.uploadToken
    ) {
      return null;
    }

    const targetBucket = String(urlJson.bucket || "meeting_audio_temp");

    // 1차: 만료된 사용자 JWT 간섭이 없는 무상태(stateless) 스토리지 클라이언트로 서명 업로드
    let { error: upErr } = await cleanStorageClient.storage
      .from(targetBucket)
      .uploadToSignedUrl(urlJson.storagePath, urlJson.uploadToken, blob, {
        contentType,
      });

    // 2차: 기존 세션 스토리지 클라이언트로 재시도
    if (upErr) {
      const secondTry = await supabaseClient.storage
        .from(targetBucket)
        .uploadToSignedUrl(urlJson.storagePath, urlJson.uploadToken, blob, {
          contentType,
        });
      upErr = secondTry.error;
    }

    if (!upErr) {
      return {
        bucket: targetBucket,
        storagePath: String(urlJson.storagePath),
      };
    }

    // 3차: 버킷 MIME 제한 대비 octet-stream 서명 업로드 재시도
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
      const retryUp = await cleanStorageClient.storage
        .from(retryBucket)
        .uploadToSignedUrl(
          retryJson.storagePath,
          retryJson.uploadToken,
          new Blob([blob], { type: "application/octet-stream" }),
          { contentType: "application/octet-stream" }
        );
      if (!retryUp.error) {
        return {
          bucket: retryBucket,
          storagePath: String(retryJson.storagePath),
        };
      }
    }
  } catch {
    // ignore and let caller fallback to direct FormData
  }
  return null;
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
 * 회의 음성을 표준 호환 WAV로 자동 변환한 뒤 Supabase Storage(전용 임시 버킷 Signed Upload URL)로 직행 업로드하여
 * 1) 비동기 큐 사용 가능 시 -> 백그라운드 워커([Clova 화자분리 STT -> OpenAI 요약]) 실행
 * 2) 비동기 큐 미설치/장시간 다중 파트 환경 -> 업로드된 Storage 경로만 JSON(150B)으로 /api/clova-speech 에 전달하여
 *    4.5MB 서버리스 요청 본문 한도 없이 장시간 녹음을 전사
 * 3) 스토리지 직행 업로드마저 실패할 경우 -> 3.6MB 이하는 직접 전송, 초과분은 12kHz WAV 분할 전송으로 폴백
 */
export async function runMeetingAudioPipelineClient<TSeg = any, TAi = any>(params: {
  supabaseClient: SupabaseClient;
  audioBlob: Blob;
  fileNameHint?: string | null;
  attendees: string;
  scope: "hq" | "academy";
  accessToken?: string | null;
  onSegmentsReady?: (segments: TSeg[]) => void;
  onStage?: (stageLabel: string, progress: number) => void;
}): Promise<MeetingAudioPipelineResult<TSeg, TAi>> {
  const {
    supabaseClient,
    audioBlob,
    fileNameHint,
    attendees,
    scope,
    accessToken,
    onSegmentsReady,
    onStage,
  } = params;

  if (!audioBlob || audioBlob.size < 256) {
    return { emptyAudio: true, segments: [], aiResult: null };
  }

  const authHeaders: Record<string, string> = accessToken
    ? { Authorization: `Bearer ${accessToken}` }
    : {};

  // 모든 녹음 포맷(webm/m4a/mp4/3gp/ogg 등)을 클로바 100% 호환 표준 WAV 파트로 사전 변환
  const preparedParts = await prepareClovaCompatibleAudioParts(
    audioBlob,
    fileNameHint,
    onStage
  );

  const sttEndpoint =
    scope === "hq" ? "/api/clova-speech?scope=hq" : "/api/clova-speech";

  // 단일 파트(22분 이하 일반 회의)
  if (preparedParts.length === 1) {
    const single = preparedParts[0];

    // 3.5MB 이하(~110초 이하 WAV 또는 단문 MP3)는 스토리지 경유 없이 FormData로 즉시 직행 전송 (스토리지 오류 원천 차단)
    if (single.blob.size <= 3.5 * 1024 * 1024) {
      const directSegments = await transcribeBlobViaDirectFormData<TSeg>({
        blob: single.blob,
        ext: single.ext,
        scope,
        sttEndpoint,
        authHeaders,
        onStage,
      });
      onSegmentsReady?.(directSegments);
      return await summarizeTranscriptSegments<TSeg, TAi>({
        segments: directSegments,
        attendees,
        scope,
        authHeaders,
        onStage,
      });
    }

    let uploadedStorageRef: { bucket: string; storagePath: string } | null = null;
    let backgroundJobAccepted = false;

    try {
      onStage?.("녹음 음성 파일 업로드 중...", 12);
      uploadedStorageRef = await uploadBlobToMeetingTempStorage({
        supabaseClient,
        blob: single.blob,
        ext: single.ext,
        contentType: single.contentType,
        authHeaders,
      });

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
            ext: single.ext,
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
          // START_JOB 백그라운드 워커가 finally에서 스토리지 파일을 삭제하므로 재참조를 즉시 해제!
          backgroundJobAccepted = true;
          uploadedStorageRef = null;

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

        if (!startRes.ok && startJson?.error) {
          uploadedStorageRef = null;
          throw new Error(String(startJson.error));
        }
        if (startJson?.fallbackSync && !startJson?.keepStorageObject) {
          uploadedStorageRef = null;
        }
      }
    } catch (asyncErr: any) {
      const errMsg = String(asyncErr?.message || "");
      if (asyncErr?.name === "AbortError") {
        throw asyncErr;
      }
      // 백그라운드 잡이 수락된 뒤 스토리지 읽기 실패나 큐 폴링 누락이 아닌 실제 API 에러는 그대로 노출
      if (
        backgroundJobAccepted &&
        !isStorageReadMissError(errMsg) &&
        !/작업을 찾을 수 없거나|비동기 작업 조회 실패/.test(errMsg)
      ) {
        throw asyncErr;
      }
      if (/환경변수|인증 세션/.test(errMsg)) {
        throw asyncErr;
      }
      // 그 외 스토리지 읽기/폴링 실패 시에는 아래 무스토리지 직접 분할 전송으로 자동 복구
      uploadedStorageRef = null;
    }

    let segments: TSeg[] | null = null;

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
            scope === "hq"
              ? `hq_meeting_record.${single.ext}`
              : `meeting_record.${single.ext}`,
          scope,
        }),
      });
      const { parsed: sttData } = await readJsonResponseSafely<any>(
        sttRes,
        "음성 인식(STT)"
      );
      if (sttRes.ok && sttData?.success) {
        segments = sttData.segments || [];
      } else if (
        sttData?.storageDownloadFailed ||
        isStorageReadMissError(sttData?.error)
      ) {
        // 스토리지에서 파일을 불러오지 못한 경우 에러로 중단하지 않고 즉시 직접 분할 FormData로 자동 폴백!
        console.warn(
          "[AudioPipeline] Storage download miss -> falling back to direct chunk FormData"
        );
        uploadedStorageRef = null;
      } else {
        throw new Error(
          sttData?.error || "음성 인식(STT) 변환에 실패했습니다."
        );
      }
    }

    if (segments === null) {
      segments = await transcribeBlobViaDirectFormData<TSeg>({
        blob: single.blob,
        ext: single.ext,
        scope,
        sttEndpoint,
        authHeaders,
        onStage,
      });
    }

    onSegmentsReady?.(segments);
    return await summarizeTranscriptSegments<TSeg, TAi>({
      segments,
      attendees,
      scope,
      authHeaders,
      onStage,
    });
  }

  // 장시간 다중 파트(>22분 회의): 파트별 Storage 직행 업로드 -> 실패 시 즉시 직접 WAV 분할 폴백
  const combinedSegments: any[] = [];
  for (let pIdx = 0; pIdx < preparedParts.length; pIdx += 1) {
    const part = preparedParts[pIdx];
    const basePct = Math.min(
      68,
      12 + Math.round(((pIdx + 1) / preparedParts.length) * 56)
    );
    onStage?.(
      `장시간 회의 구간별 음성 인식 중 (${pIdx + 1}/${preparedParts.length})...`,
      basePct
    );

    let partDone = false;
    const ref = await uploadBlobToMeetingTempStorage({
      supabaseClient,
      blob: part.blob,
      ext: part.ext,
      contentType: part.contentType,
      authHeaders,
    });

    if (ref) {
      const sttRes = await fetch(sttEndpoint, {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          ...authHeaders,
        },
        body: JSON.stringify({
          bucket: ref.bucket,
          storagePath: ref.storagePath,
          fileName:
            scope === "hq"
              ? `hq_meeting_part_${pIdx + 1}.${part.ext}`
              : `meeting_part_${pIdx + 1}.${part.ext}`,
          scope,
        }),
      });
      const { parsed: sttData } = await readJsonResponseSafely<any>(
        sttRes,
        `구간 음성 인식(${pIdx + 1}/${preparedParts.length})`
      );
      if (sttRes.ok && sttData?.success) {
        const partSegs: any[] = Array.isArray(sttData.segments)
          ? sttData.segments
          : [];
        for (const seg of partSegs) {
          combinedSegments.push({
            ...seg,
            start: Number(seg.start || 0) + part.offsetMs,
            end: Number(seg.end || 0) + part.offsetMs,
          });
        }
        partDone = true;
      } else if (
        !sttData?.storageDownloadFailed &&
        !isStorageReadMissError(sttData?.error)
      ) {
        throw new Error(
          sttData?.error || "장시간 음성 인식 변환 중 오류가 발생했습니다."
        );
      }
    }

    if (!partDone) {
      const fallbackSegs = await transcribeBlobViaDirectFormData<any>({
        blob: part.blob,
        ext: part.ext,
        scope,
        sttEndpoint,
        authHeaders,
        baseOffsetMs: part.offsetMs,
        onStage,
      });
      for (const seg of fallbackSegs) {
        combinedSegments.push(seg);
      }
    }
  }

  const typedSegments = combinedSegments as TSeg[];
  onSegmentsReady?.(typedSegments);
  return await summarizeTranscriptSegments<TSeg, TAi>({
    segments: typedSegments,
    attendees,
    scope,
    authHeaders,
    onStage,
  });
}

async function summarizeTranscriptSegments<TSeg = any, TAi = any>(params: {
  segments: TSeg[];
  attendees: string;
  scope: "hq" | "academy";
  authHeaders: Record<string, string>;
  onStage?: (stageLabel: string, progress: number) => void;
}): Promise<MeetingAudioPipelineResult<TSeg, TAi>> {
  const { segments, attendees, scope, authHeaders, onStage } = params;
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
