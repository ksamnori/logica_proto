// src/lib/whisperFallbackServer.ts
// 클로바 스피치가 특정 컨테이너/코덱(.webm, 일부 모바일 조각 MP4 등)을
// "지원하지 않은 파일 포멧입니다."로 거부할 때 OpenAI Whisper(whisper-1)로 자동 폴백하는 서버 헬퍼

import OpenAI, { toFile } from "openai";

export interface NormalizedSttSegment {
  speaker: string;
  text: string;
  start: number;
  end: number;
}

const WHISPER_SUPPORTED_EXTS = new Set([
  "flac",
  "m4a",
  "mp3",
  "mp4",
  "mpeg",
  "mpga",
  "oga",
  "ogg",
  "wav",
  "webm",
]);

function normalizeWhisperFileName(rawName: string, mime?: string): string {
  const extMatch = String(rawName || "")
    .trim()
    .match(/\.([a-z0-9]{2,6})$/i);
  let ext = extMatch ? extMatch[1].toLowerCase() : "";
  if (ext === "aac") ext = "m4a";
  if (!WHISPER_SUPPORTED_EXTS.has(ext)) {
    const m = String(mime || "").toLowerCase();
    if (m.includes("wav")) ext = "wav";
    else if (m.includes("mp3") || m.includes("mpeg")) ext = "mp3";
    else if (m.includes("mp4") || m.includes("m4a") || m.includes("aac"))
      ext = "m4a";
    else if (m.includes("ogg")) ext = "ogg";
    else if (m.includes("flac")) ext = "flac";
    else ext = "webm";
  }
  return `meeting_fallback.${ext}`;
}

export function isClovaUnsupportedFormatError(message?: string | null): boolean {
  const msg = String(message || "");
  return /포멧|포맷|format|unsupported|codec|지원하지|읽을 수 없|invalid media/i.test(
    msg
  );
}

export async function transcribeWithOpenAiWhisperFallback(params: {
  audioBlob: Blob;
  fileName: string;
  openAiKey: string;
}): Promise<NormalizedSttSegment[]> {
  const { audioBlob, fileName, openAiKey } = params;
  if (!openAiKey) {
    throw new Error("OPENAI_API_KEY가 설정되어 있지 않아 보조 음성 인식을 실행할 수 없습니다.");
  }
  if (audioBlob.size > 24.5 * 1024 * 1024) {
    throw new Error(
      "녹음 파일 용량이 보조 음성 인식 단일 한도(25MB)를 초과했습니다. 표준 WAV/M4A 형식으로 다시 시도해 주세요."
    );
  }

  const safeName = normalizeWhisperFileName(fileName, audioBlob.type);
  const buffer = Buffer.from(await audioBlob.arrayBuffer());
  const uploadable = await toFile(buffer, safeName);

  const openai = new OpenAI({ apiKey: openAiKey });
  const verbose = await openai.audio.transcriptions.create({
    file: uploadable,
    model: "whisper-1",
    language: "ko",
    response_format: "verbose_json",
  });

  if (Array.isArray(verbose.segments) && verbose.segments.length > 0) {
    return verbose.segments
      .map((seg) => ({
        speaker: "참석자",
        text: String(seg.text || "").trim(),
        start: Math.round(Number(seg.start || 0) * 1000),
        end: Math.round(Number(seg.end || 0) * 1000),
      }))
      .filter((s) => s.text.length > 0);
  }

  const fullText = String(verbose.text || "").trim();
  if (!fullText) return [];
  return [
    {
      speaker: "참석자",
      text: fullText,
      start: 0,
      end: 0,
    },
  ];
}
