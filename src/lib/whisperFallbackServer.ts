// src/lib/whisperFallbackServer.ts
// 클로바 스피치가 특정 컨테이너/코덱(.webm, 일부 모바일 조각 MP4 등)을
// "지원하지 않은 파일 포멧입니다."로 거부할 때 GEMINI_API_KEY 멀티모달 오디오 인식을 최우선으로 실행하는 서버 헬퍼

import OpenAI, { toFile } from "openai";
import {
  collectGeminiKeyCandidates,
  collectOpenAiKeyCandidates,
  sanitizeOpenAiKey,
} from "./meetingMinutesAiServer";

export interface NormalizedSttSegment {
  speaker: string;
  text: string;
  start: number;
  end: number;
}

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

function resolveAudioMimeForGemini(fileName: string, rawMime?: string): string {
  const m = String(rawMime || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (m.startsWith("audio/")) return m;
  if (/\.wav$/i.test(fileName)) return "audio/wav";
  if (/\.mp3$/i.test(fileName)) return "audio/mp3";
  if (/\.(m4a|mp4|aac)$/i.test(fileName)) return "audio/mp4";
  if (/\.ogg$/i.test(fileName)) return "audio/ogg";
  if (/\.flac$/i.test(fileName)) return "audio/flac";
  return "audio/webm";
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
  openAiKey?: string | null;
  isHqScope?: boolean;
}): Promise<NormalizedSttSegment[]> {
  const { audioBlob, fileName, openAiKey, isHqScope = true } = params;

  if (audioBlob.size > 24.5 * 1024 * 1024) {
    throw new Error(
      "녹음 파일 용량이 보조 음성 인식 단일 한도(25MB)를 초과했습니다. 표준 WAV/M4A 형식으로 다시 시도해 주세요."
    );
  }

  const buffer = Buffer.from(await audioBlob.arrayBuffer());
  let lastErrMsg = "";

  // 1순위 (기본): GEMINI_API_KEY 멀티모달 오디오 전사 (x-goog-api-key REST 직접 호출)
  const geminiKeys = collectGeminiKeyCandidates(isHqScope);
  if (geminiKeys.length > 0 && buffer.byteLength <= 19 * 1024 * 1024) {
    const mimeType = resolveAudioMimeForGemini(fileName, audioBlob.type);
    const base64Audio = buffer.toString("base64");
    const models = [
      process.env.GEMINI_MODEL,
      "gemini-3.5-flash-lite",
      "gemini-3.8-flash",
      "gemini-2.5-flash",
    ]
      .filter((m): m is string => Boolean(m && m.trim()))
      .map((m) => m.replace(/^models\//, "").trim());

    for (const gCand of geminiKeys) {
      for (const mName of Array.from(new Set(models))) {
        try {
          const res = await fetch(
            `${GEMINI_API_BASE}/models/${mName}:generateContent`,
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "x-goog-api-key": gCand.key,
              },
              body: JSON.stringify({
                contents: [
                  {
                    role: "user",
                    parts: [
                      {
                        inline_data: {
                          mime_type: mimeType,
                          data: base64Audio,
                        },
                      },
                      {
                        text: '첨부된 한국어 회의 음성을 화자별로 구분하여 정확히 받아쓰기해 줘. 출력은 반드시 {"segments":[{"speaker":"화자 1","text":"발화 내용"}]} 형식의 JSON만 반환해.',
                      },
                    ],
                  },
                ],
                generationConfig: {
                  responseMimeType: "application/json",
                  temperature: 0.1,
                  maxOutputTokens: 8192,
                },
              }),
            }
          );

          const rawJson: any = await res.json().catch(() => ({}));
          if (!res.ok) {
            throw new Error(rawJson?.error?.message || `HTTP ${res.status}`);
          }

          const rawText =
            rawJson?.candidates?.[0]?.content?.parts
              ?.map((p: any) => String(p?.text || ""))
              .join("") || "";
          const cleaned = rawText
            .replace(/```json/gi, "")
            .replace(/```/g, "")
            .trim();
          const parsed = JSON.parse(cleaned);
          if (Array.isArray(parsed?.segments)) {
            return parsed.segments
              .map((s: any) => ({
                speaker: String(s?.speaker || "참석자").trim(),
                text: String(s?.text || "").trim(),
                start: 0,
                end: 0,
              }))
              .filter((s: NormalizedSttSegment) => s.text.length > 0);
          }
        } catch (gErr: any) {
          lastErrMsg = String(gErr?.message || gErr || "Gemini 오디오 전사 실패");
        }
      }
    }
  }

  // 2순위 (GEMINI_API_KEY가 없는 환경에서만 예비 시도): OpenAI Whisper
  if (geminiKeys.length === 0) {
    const keyPool: string[] = [];
    const explicit = sanitizeOpenAiKey(openAiKey);
    if (explicit) keyPool.push(explicit);
    for (const cand of collectOpenAiKeyCandidates(isHqScope)) {
      if (!keyPool.includes(cand.key)) keyPool.push(cand.key);
    }

    for (const key of keyPool) {
      try {
        const uploadable = await toFile(buffer, "meeting_fallback.webm");
        const openai = new OpenAI({ apiKey: key });
        const verbose = await openai.audio.transcriptions.create({
          file: uploadable,
          model: "whisper-1",
          language: "ko",
          response_format: "verbose_json",
        });

        const fullText = String(verbose.text || "").trim();
        if (!fullText) return [];
        return [{ speaker: "참석자", text: fullText, start: 0, end: 0 }];
      } catch (err: any) {
        lastErrMsg = String(err?.message || err || "Whisper 호출 실패");
      }
    }
  }

  throw new Error(
    lastErrMsg ||
      "보조 음성 인식을 위한 GEMINI_API_KEY가 설정되지 않았습니다."
  );
}
