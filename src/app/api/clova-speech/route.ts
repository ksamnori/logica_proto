// src/app/api/clova-speech/route.ts
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";

export const runtime = "nodejs";
export const maxDuration = 300;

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

export async function POST(req: NextRequest) {
  try {
    // 보안 검증: Supabase 세션 토큰 확인
    let token = req.headers.get("authorization")?.replace("Bearer ", "");
    if (!token) token = req.cookies.get("sb-access-token")?.value;
    if (!token) {
      const allCookies = req.cookies.getAll();
      const authCookie = allCookies.find(
        (c) => c.name.startsWith("sb-") && c.name.endsWith("-auth-token")
      );
      if (authCookie) {
        try {
          token = JSON.parse(authCookie.value)[0];
        } catch {
          // ignore cookie parse error
        }
      }
    }

    if (!token) {
      return NextResponse.json(
        { success: false, error: "Unauthorized: 접근 권한이 없습니다." },
        { status: 401 }
      );
    }

    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!
    );
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser(token);

    if (authError || !user) {
      return NextResponse.json(
        { success: false, error: "Unauthorized: 유효하지 않은 세션입니다." },
        { status: 401 }
      );
    }

    const formData = await req.formData();
    const file = formData.get("media") as Blob | null;
    const formScope = String(formData.get("scope") || "").trim();

    if (!file) {
      return NextResponse.json(
        { success: false, error: "음성 파일이 없습니다." },
        { status: 400 }
      );
    }

    // 본부(HQ) 요청이면 HQ_CLOVA_SPEECH_* 전용 키를 최우선 사용 (미설정 시에만 기존 키 폴백)
    // 학원(Academy) 요청이면 기존 CLOVA_SPEECH_* 키를 그대로 사용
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

    const params = JSON.stringify({
      language: "ko-KR",
      completion: "sync",
      diarization: {
        enable: true,
      },
    });

    const clovaFormData = new FormData();
    clovaFormData.append("media", file);
    clovaFormData.append("params", params);

    const invokeUrl = `${rawInvokeUrl}/recognizer/upload`;

    const response = await fetch(invokeUrl, {
      method: "POST",
      headers: {
        "X-CLOVASPEECH-API-KEY": secretKey,
      },
      body: clovaFormData,
    });

    const data = await response.json();

    if (data.result !== "COMPLETED") {
      console.error(`[Clova Speech Error (${useHqKey ? "HQ" : "ACADEMY"})]:`, data);
      return NextResponse.json(
        {
          success: false,
          error: data.message || "음성 인식 중 오류가 발생했습니다.",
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
      keyScope: useHqKey && Boolean(process.env.HQ_CLOVA_SPEECH_SECRET_KEY) ? "hq" : "default",
      segments,
    });
  } catch (error: unknown) {
    console.error("Clova API Request failed:", error);
    const message =
      error instanceof Error ? error.message : "음성 인식 요청에 실패했습니다.";
    return NextResponse.json({ success: false, error: message }, { status: 500 });
  }
}
