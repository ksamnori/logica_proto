// src/lib/clovaSpeechServer.ts
// Naver Clova Speech API 자격증명 정제, 도메인 쌍(Invoke URL ↔ Secret Key) 원자적 매칭,
// 교차 도메인 폴백 및 Gemini/OpenAI 보조 전사(Fallback) 통합 서버 헬퍼

import { readDotEnvFallbackValue } from "./supabaseEnvSanitizer";
import {
  isClovaUnsupportedFormatError,
  type NormalizedSttSegment,
  transcribeWithOpenAiWhisperFallback,
} from "./whisperFallbackServer";

interface ClovaSpeakerInfo {
  name?: string;
}

interface ClovaSegmentRaw {
  speaker?: ClovaSpeakerInfo;
  text?: string;
  start?: number;
  end?: number;
}

export interface ClovaCredentialPair {
  scope: "hq" | "default";
  envLabel: string;
  domainId: string | null;
  invokeUrl: string;
  secretKey: string;
}

export interface ClovaCredentialCollection {
  pairs: ClovaCredentialPair[];
  partialWarnings: string[];
}

export interface ClovaTranscribeResult {
  segments: NormalizedSttSegment[];
  keyScope: "hq" | "default" | "whisper-fallback";
}

function stripOuterQuotes(input: string): string {
  let s = input.trim();
  while (
    s.length >= 2 &&
    ((s.startsWith('"') && s.endsWith('"')) ||
      (s.startsWith("'") && s.endsWith("'")) ||
      (s.startsWith("`") && s.endsWith("`")))
  ) {
    s = s.slice(1, -1).trim();
  }
  return s;
}

export function sanitizeClovaInvokeUrl(raw?: string | null): string {
  if (!raw) return "";
  let s = String(raw)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/^(?:HQ_)?CLOVA_SPEECH_INVOKE_URL\s*=\s*/i, "")
    .trim();

  s = stripOuterQuotes(s)
    .replace(/\s+/g, "")
    .replace(/\/+$/, "")
    .replace(/\/recognizer\/(?:upload|url|object-storage)\/?$/i, "")
    .replace(/\/+$/, "");

  if (!/^https?:\/\/[\x21-\x7E]+$/i.test(s)) {
    return "";
  }
  return s;
}

export function sanitizeClovaSecretKey(raw?: string | null): string {
  if (!raw) return "";
  let s = String(raw)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/^(?:HQ_)?CLOVA_SPEECH_SECRET(?:_KEY)?\s*=\s*/i, "")
    .trim();

  s = stripOuterQuotes(s).replace(/\s+/g, "");

  // 비-ASCII 자리표시자(예: 한글 안내문)는 유효하지 않은 값으로 처리하여 .env.local 폴백 유도
  if (!/^[\x21-\x7E]{8,}$/.test(s)) {
    return "";
  }
  return s;
}

function extractClovaDomainId(invokeUrl: string): string | null {
  const m = invokeUrl.match(/\/external\/v\d+\/(\d+)\//i);
  return m ? m[1] : null;
}

export function isClovaAuthError(
  message?: string | null,
  httpStatus?: number
): boolean {
  if (httpStatus === 401 || httpStatus === 403) return true;
  const msg = String(message || "");
  return /invalid\s*secret|unauthorized|forbidden|authentication|invalid\s*api\s*key|secret\s*key/i.test(
    msg
  );
}

/**
 * Invoke URL과 Secret Key를 반드시 동일한 도메인 쌍(Pair) 단위로 묶어 수집합니다.
 * - 기존처럼 URL과 Secret Key를 각각 독립 폴백(||)하면 HQ URL(도메인 A) + 기본 Secret(도메인 B)이 섞여
 *   네이버 클로바에서 무조건 "Invalid secret" 오류가 발생하는 문제를 원천 차단합니다.
 */
export function collectClovaCredentialPairs(
  isHqScope: boolean
): ClovaCredentialCollection {
  const hqUrl =
    sanitizeClovaInvokeUrl(process.env.HQ_CLOVA_SPEECH_INVOKE_URL) ||
    sanitizeClovaInvokeUrl(
      readDotEnvFallbackValue("HQ_CLOVA_SPEECH_INVOKE_URL")
    );
  const hqSecret =
    sanitizeClovaSecretKey(
      process.env.HQ_CLOVA_SPEECH_SECRET_KEY ||
        process.env.HQ_CLOVA_SPEECH_SECRET
    ) ||
    sanitizeClovaSecretKey(
      readDotEnvFallbackValue("HQ_CLOVA_SPEECH_SECRET_KEY")
    );

  const defaultUrl =
    sanitizeClovaInvokeUrl(process.env.CLOVA_SPEECH_INVOKE_URL) ||
    sanitizeClovaInvokeUrl(readDotEnvFallbackValue("CLOVA_SPEECH_INVOKE_URL"));
  const defaultSecret =
    sanitizeClovaSecretKey(
      process.env.CLOVA_SPEECH_SECRET_KEY || process.env.CLOVA_SPEECH_SECRET
    ) ||
    sanitizeClovaSecretKey(readDotEnvFallbackValue("CLOVA_SPEECH_SECRET_KEY"));

  const partialWarnings: string[] = [];
  if (hqUrl && !hqSecret) {
    partialWarnings.push(
      "HQ_CLOVA_SPEECH_INVOKE_URL은 있으나 HQ_CLOVA_SPEECH_SECRET_KEY가 누락됨"
    );
  } else if (!hqUrl && hqSecret) {
    partialWarnings.push(
      "HQ_CLOVA_SPEECH_SECRET_KEY는 있으나 HQ_CLOVA_SPEECH_INVOKE_URL이 누락됨"
    );
  }

  if (defaultUrl && !defaultSecret) {
    partialWarnings.push(
      "CLOVA_SPEECH_INVOKE_URL은 있으나 CLOVA_SPEECH_SECRET_KEY가 누락됨"
    );
  } else if (!defaultUrl && defaultSecret) {
    partialWarnings.push(
      "CLOVA_SPEECH_SECRET_KEY는 있으나 CLOVA_SPEECH_INVOKE_URL이 누락됨"
    );
  }

  const hqPair: ClovaCredentialPair | null =
    hqUrl && hqSecret
      ? {
          scope: "hq",
          envLabel: "HQ_CLOVA_SPEECH_*",
          domainId: extractClovaDomainId(hqUrl),
          invokeUrl: hqUrl,
          secretKey: hqSecret,
        }
      : null;

  const defaultPair: ClovaCredentialPair | null =
    defaultUrl && defaultSecret
      ? {
          scope: "default",
          envLabel: "CLOVA_SPEECH_*",
          domainId: extractClovaDomainId(defaultUrl),
          invokeUrl: defaultUrl,
          secretKey: defaultSecret,
        }
      : null;

  const ordered = isHqScope ? [hqPair, defaultPair] : [defaultPair, hqPair];
  const seen = new Set<string>();
  const pairs: ClovaCredentialPair[] = [];

  for (const cand of ordered) {
    if (!cand) continue;
    const dedupeKey = `${cand.invokeUrl}|${cand.secretKey}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    pairs.push(cand);
  }

  return { pairs, partialWarnings };
}

export function buildMissingClovaEnvMessage(
  isHqScope: boolean,
  partialWarnings: string[] = []
): string {
  if (partialWarnings.length > 0) {
    return `클로바 스피치 API 환경변수 쌍이 불완전합니다 (${partialWarnings.join(
      " / "
    )}). Invoke URL과 Secret Key 두 변수를 모두 등록해 주세요.`;
  }
  const missingEnvHint = isHqScope
    ? "HQ_CLOVA_SPEECH_INVOKE_URL / HQ_CLOVA_SPEECH_SECRET_KEY"
    : "CLOVA_SPEECH_INVOKE_URL / CLOVA_SPEECH_SECRET_KEY";
  return `클로바 스피치 API 환경변수(${missingEnvHint})가 설정되지 않았습니다.`;
}

export async function transcribeAudioWithClovaOrFallback(params: {
  audioBlob: Blob;
  fileName: string;
  isHqScope: boolean;
  canUseAiFallback: boolean;
}): Promise<ClovaTranscribeResult> {
  const { audioBlob, fileName, isHqScope, canUseAiFallback } = params;

  // 1) .webm 파일이 변환 없이 직접 도달한 경우 클로바 미지원 포맷이므로 즉시 보조 전사 폴백
  if (/\.webm$/i.test(fileName) && canUseAiFallback) {
    const whisperSegs = await transcribeWithOpenAiWhisperFallback({
      audioBlob,
      fileName,
      isHqScope,
    });
    return {
      keyScope: "whisper-fallback",
      segments: whisperSegs,
    };
  }

  const { pairs, partialWarnings } = collectClovaCredentialPairs(isHqScope);
  if (partialWarnings.length > 0) {
    console.warn("[Clova Speech Env Pair Warning]:", partialWarnings.join(" | "));
  }

  if (pairs.length === 0) {
    if (canUseAiFallback) {
      const whisperSegs = await transcribeWithOpenAiWhisperFallback({
        audioBlob,
        fileName,
        isHqScope,
      });
      return {
        keyScope: "whisper-fallback",
        segments: whisperSegs,
      };
    }
    throw new Error(buildMissingClovaEnvMessage(isHqScope, partialWarnings));
  }

  const clovaParamsJson = JSON.stringify({
    language: "ko-KR",
    completion: "sync",
    diarization: {
      enable: true,
    },
  });

  const authFailureDetails: string[] = [];
  let sawUnsupportedFormat = false;
  let lastClovaErrMsg = "";

  for (const pair of pairs) {
    const clovaFormData = new FormData();
    clovaFormData.append("media", audioBlob, fileName);
    clovaFormData.append("params", clovaParamsJson);

    const response = await fetch(`${pair.invokeUrl}/recognizer/upload`, {
      method: "POST",
      headers: {
        "X-CLOVASPEECH-API-KEY": pair.secretKey,
      },
      body: clovaFormData,
    });

    const rawText = await response.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      const pairTag = `${pair.envLabel}${
        pair.domainId ? `(도메인 ${pair.domainId})` : ""
      }`;
      console.error(
        `[Clova Speech Non-JSON Response (${pairTag}, HTTP ${response.status})]:`,
        rawText.slice(0, 300)
      );
      if (isClovaAuthError(rawText, response.status)) {
        authFailureDetails.push(`${pairTag}: HTTP ${response.status}`);
        continue;
      }
      lastClovaErrMsg = `클로바 음성 인식 서버 응답 오류 (HTTP ${response.status})`;
      continue;
    }

    if (data?.result === "COMPLETED") {
      const rawSegments: ClovaSegmentRaw[] = Array.isArray(data.segments)
        ? data.segments
        : [];
      const segments: NormalizedSttSegment[] = rawSegments.map(
        (seg: ClovaSegmentRaw) => ({
          speaker: seg.speaker?.name || "화자",
          text: seg.text || "",
          start: seg.start ?? 0,
          end: seg.end ?? 0,
        })
      );
      return {
        keyScope: pair.scope,
        segments,
      };
    }

    const clovaErrMsg =
      String(data?.message || "").trim() ||
      "음성 인식(STT) 처리 중 오류가 발생했습니다.";
    const pairTag = `${pair.envLabel}${
      pair.domainId ? `(도메인 ${pair.domainId})` : ""
    }`;
    console.error(`[Clova Speech Error (${pairTag})]:`, data);

    if (isClovaAuthError(clovaErrMsg, response.status)) {
      authFailureDetails.push(`${pairTag}: ${clovaErrMsg}`);
      // 다른 유효한 클로바 도메인 쌍이 남아 있으면 즉시 재시도
      continue;
    }

    if (isClovaUnsupportedFormatError(clovaErrMsg)) {
      sawUnsupportedFormat = true;
      lastClovaErrMsg = clovaErrMsg;
      break;
    }

    lastClovaErrMsg = clovaErrMsg;
    break;
  }

  // 2) 포맷 미지원 또는 클로바 시크릿 인증 오류 시 Gemini/OpenAI 보조 음성 전사로 자동 폴백하여 녹음 유실/중단 방지
  if (
    (sawUnsupportedFormat || authFailureDetails.length > 0) &&
    canUseAiFallback
  ) {
    try {
      console.warn(
        `[Clova Speech -> AI Fallback] Falling back due to ${
          sawUnsupportedFormat
            ? `unsupported format (${lastClovaErrMsg})`
            : `Clova auth error (${authFailureDetails.join(", ")})`
        }`
      );
      const whisperSegs = await transcribeWithOpenAiWhisperFallback({
        audioBlob,
        fileName,
        isHqScope,
      });
      return {
        keyScope: "whisper-fallback",
        segments: whisperSegs,
      };
    } catch (fallbackErr) {
      console.error("[Clova -> AI Fallback Error]:", fallbackErr);
    }
  }

  if (authFailureDetails.length > 0) {
    const partialNote =
      partialWarnings.length > 0 ? ` (${partialWarnings.join(" / ")})` : "";
    throw new Error(
      `클로바 스피치 Secret Key 인증 실패 [${authFailureDetails.join(
        ", "
      )}]${partialNote} — 환경변수의 INVOKE_URL과 SECRET_KEY가 같은 클로바 도메인 쌍인지, 따옴표 없이 등록되었는지 확인해 주세요.`
    );
  }

  throw new Error(
    lastClovaErrMsg || "음성 인식(STT) 처리 중 오류가 발생했습니다."
  );
}
