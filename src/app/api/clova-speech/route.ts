// src/app/api/clova-speech/route.ts
import { NextRequest, NextResponse } from "next/server";
import {
  ASYNC_ARTIFACTS_BUCKET,
  authenticateStaffRequest,
  getAsyncQueueSupabaseAdmin,
} from "@/lib/asyncJobQueueServer";
import {
  isClovaUnsupportedFormatError,
  transcribeWithOpenAiWhisperFallback,
} from "@/lib/whisperFallbackServer";

export const runtime = "nodejs";
export const maxDuration = 300;

const ALLOWED_AUDIO_BUCKETS = new Set([
  "meeting_audio_temp",
  ASYNC_ARTIFACTS_BUCKET,
]);

interface ClovaSpeakerInfo {
  name?: string;
}

interface ClovaSegmentRaw {
  speaker?: ClovaSpeakerInfo;
  text?: string;
  start?: number;
  end?: number;
}

function isHqClovaRequest(req: NextRequest, formScope: string): boolean {
  if (formScope.toLowerCase() === "hq") return true;
  if (req.nextUrl.searchParams.get("scope")?.toLowerCase() === "hq") {
    return true;
  }
  const host = (
    req.headers.get("x-forwarded-host") ||
    req.headers.get("host") ||
    ""
  )
    .toLowerCase()
    .split(":")[0]
    .trim();
  if (host === "hq.logicaclass.com" || host.startsWith("hq.")) {
    return true;
  }
  const referer = req.headers.get("referer") || "";
  if (referer.includes("/hq/") || referer.endsWith("/hq")) {
    return true;
  }
  return false;
}

function resolveUploadFileName(rawName?: string | null, mime?: string | null): string {
  const cleaned = String(rawName || "").trim();
  if (/\.(webm|m4a|mp4|mp3|wav|ogg|aac|flac|3gp|3gpp|amr|mov)$/i.test(cleaned)) {
    return cleaned;
  }
  const m = String(mime || "").toLowerCase();
  if (m.includes("wav")) return "meeting_record.wav";
  if (m.includes("mp4") || m.includes("m4a") || m.includes("aac")) {
    return "meeting_record.m4a";
  }
  if (m.includes("ogg")) return "meeting_record.ogg";
  if (m.includes("mpeg") || m.includes("mp3")) return "meeting_record.mp3";
  if (m.includes("flac")) return "meeting_record.flac";
  return "meeting_record.webm";
}

export async function POST(req: NextRequest) {
  let cleanupBucket: string | null = null;
  let cleanupPath: string | null = null;

  try {
    const caller = await authenticateStaffRequest(req);
    if (!caller) {
      return NextResponse.json(
        {
          success: false,
          error: "인증 세션이 만료되었습니다. 다시 로그인해 주세요.",
        },
        { status: 401 }
      );
    }

    const contentTypeHeader = (req.headers.get("content-type") || "").toLowerCase();

    let fileBlob: Blob | null = null;
    let fileName = "meeting_record.webm";
    let formScope = "";

    // 모드 1: Supabase Storage에 직행 업로드된 대용량 음성 경로(JSON)를 받아 서버에서 직접 다운로드
    // -> Vercel 4.5MB 요청 본문 한도("Request Entity Too Large") 완전 해소
    if (contentTypeHeader.includes("application/json")) {
      const jsonBody = await req.json().catch(() => ({}));
      const storagePath = String(jsonBody?.storagePath || "").trim();
      const rawBucket = String(jsonBody?.bucket || "meeting_audio_temp").trim();
      formScope = String(jsonBody?.scope || "").trim();

      if (!ALLOWED_AUDIO_BUCKETS.has(rawBucket)) {
        return NextResponse.json(
          { success: false, error: "허용되지 않은 스토리지 버킷입니다." },
          { status: 400 }
        );
      }

      const expectedPrefix = `async_jobs/temp_stt_audio/${caller.userId}_`;
      if (!storagePath.startsWith(expectedPrefix) || storagePath.includes("..")) {
        return NextResponse.json(
          { success: false, error: "유효하지 않은 음성 파일 경로입니다." },
          { status: 403 }
        );
      }

      cleanupBucket = rawBucket;
      cleanupPath = storagePath;

      const supabaseAdmin = getAsyncQueueSupabaseAdmin();
      let { data: downloaded, error: dlErr } = await supabaseAdmin.storage
        .from(rawBucket)
        .download(storagePath);

      if (dlErr || !downloaded) {
        await new Promise((r) => setTimeout(r, 650));
        const retryDl = await supabaseAdmin.storage
          .from(rawBucket)
          .download(storagePath);
        downloaded = retryDl.data;
        dlErr = retryDl.error;
      }

      if (dlErr || !downloaded) {
        cleanupBucket = null;
        cleanupPath = null;
        return NextResponse.json(
          {
            success: false,
            storageDownloadFailed: true,
            error: `업로드된 녹음 파일을 불러오지 못했습니다: ${dlErr?.message || "파일 없음"}`,
          },
          { status: 404 }
        );
      }

      fileBlob = downloaded;
      fileName = resolveUploadFileName(
        jsonBody?.fileName || storagePath.split("/").pop(),
        downloaded.type
      );
    } else {
      // 모드 2: 단문/분할 녹음용 multipart/form-data 직접 수신
      const formData = await req.formData();
      const rawMedia = formData.get("media");
      formScope = String(formData.get("scope") || "").trim();

      if (rawMedia instanceof Blob) {
        fileBlob = rawMedia;
        const rawFileName =
          typeof (rawMedia as File).name === "string"
            ? (rawMedia as File).name
            : "";
        fileName = resolveUploadFileName(rawFileName, rawMedia.type);
      }
    }

    if (!fileBlob || fileBlob.size === 0) {
      return NextResponse.json(
        { success: false, error: "음성 파일이 비어 있거나 전달되지 않았습니다." },
        { status: 400 }
      );
    }

    const useHqKey = isHqClovaRequest(req, formScope);
    const rawInvokeUrl = (
      useHqKey
        ? process.env.HQ_CLOVA_SPEECH_INVOKE_URL ||
          process.env.CLOVA_SPEECH_INVOKE_URL ||
          ""
        : process.env.CLOVA_SPEECH_INVOKE_URL || ""
    )
      .trim()
      .replace(/\/+$/, "");

    const secretKey = (
      useHqKey
        ? process.env.HQ_CLOVA_SPEECH_SECRET_KEY ||
          process.env.CLOVA_SPEECH_SECRET_KEY ||
          ""
        : process.env.CLOVA_SPEECH_SECRET_KEY || ""
    ).trim();

    if (!rawInvokeUrl || !secretKey) {
      const missingEnvHint = useHqKey
        ? "HQ_CLOVA_SPEECH_INVOKE_URL / HQ_CLOVA_SPEECH_SECRET_KEY"
        : "CLOVA_SPEECH_INVOKE_URL / CLOVA_SPEECH_SECRET_KEY";
      return NextResponse.json(
        {
          success: false,
          error: `클로바 스피치 API 환경변수(${missingEnvHint})가 설정되지 않았습니다.`,
        },
        { status: 500 }
      );
    }

    const openAiFallbackKey = (
      useHqKey
        ? process.env.HQ_OPENAI_API_KEY || process.env.OPENAI_API_KEY || ""
        : process.env.OPENAI_API_KEY || ""
    ).trim();

    // .webm 파일이 변환 없이 직접 도달한 경우 클로바 미지원 포맷이므로 즉시 Whisper 폴백 시도
    if (/\.webm$/i.test(fileName) && openAiFallbackKey) {
      const whisperSegs = await transcribeWithOpenAiWhisperFallback({
        audioBlob: fileBlob,
        fileName,
        openAiKey: openAiFallbackKey,
      });
      return NextResponse.json({
        success: true,
        keyScope: "whisper-fallback",
        segments: whisperSegs,
      });
    }

    const params = JSON.stringify({
      language: "ko-KR",
      completion: "sync",
      diarization: {
        enable: true,
      },
    });

    const clovaFormData = new FormData();
    clovaFormData.append("media", fileBlob, fileName);
    clovaFormData.append("params", params);

    const invokeUrl = `${rawInvokeUrl}/recognizer/upload`;

    const response = await fetch(invokeUrl, {
      method: "POST",
      headers: {
        "X-CLOVASPEECH-API-KEY": secretKey,
      },
      body: clovaFormData,
    });

    const rawText = await response.text();
    let data: any = null;
    try {
      data = JSON.parse(rawText);
    } catch {
      console.error(
        `[Clova Speech Non-JSON Response (${response.status})]:`,
        rawText.slice(0, 300)
      );
      return NextResponse.json(
        {
          success: false,
          error: `클로바 음성 인식 서버 응답 오류 (HTTP ${response.status})`,
        },
        { status: 502 }
      );
    }

    if (data?.result !== "COMPLETED") {
      const clovaErrMsg = data?.message || "음성 인식 중 오류가 발생했습니다.";
      console.error(
        `[Clova Speech Error (${useHqKey ? "HQ" : "ACADEMY"})]:`,
        data
      );
      if (isClovaUnsupportedFormatError(clovaErrMsg) && openAiFallbackKey) {
        try {
          const whisperSegs = await transcribeWithOpenAiWhisperFallback({
            audioBlob: fileBlob,
            fileName,
            openAiKey: openAiFallbackKey,
          });
          return NextResponse.json({
            success: true,
            keyScope: "whisper-fallback",
            segments: whisperSegs,
          });
        } catch (fallbackErr) {
          console.error("[Clova -> Whisper Fallback Error]:", fallbackErr);
        }
      }
      return NextResponse.json(
        {
          success: false,
          error: clovaErrMsg,
        },
        { status: 500 }
      );
    }

    const rawSegments: ClovaSegmentRaw[] = Array.isArray(data.segments)
      ? data.segments
      : [];
    const segments = rawSegments.map((seg: ClovaSegmentRaw) => ({
      speaker: seg.speaker?.name || "화자",
      text: seg.text || "",
      start: seg.start ?? 0,
      end: seg.end ?? 0,
    }));

    return NextResponse.json({
      success: true,
      keyScope:
        useHqKey && Boolean(process.env.HQ_CLOVA_SPEECH_SECRET_KEY)
          ? "hq"
          : "default",
      segments,
    });
  } catch (error: unknown) {
    console.error("Clova API Request failed:", error);
    const message =
      error instanceof Error ? error.message : "음성 인식 요청에 실패했습니다.";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  } finally {
    if (cleanupBucket && cleanupPath) {
      const supabaseAdmin = getAsyncQueueSupabaseAdmin();
      await supabaseAdmin.storage
        .from(cleanupBucket)
        .remove([cleanupPath])
        .catch(() => {});
    }
  }
}
