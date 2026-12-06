// src/app/api/ai-minutes/route.ts
import { NextRequest, NextResponse } from "next/server";
import { authenticateStaffRequest } from "@/lib/asyncJobQueueServer";
import {
  hasAnyMinutesAiKey,
  summarizeMeetingTranscriptServer,
} from "@/lib/meetingMinutesAiServer";

export const runtime = "nodejs";
export const maxDuration = 300;

export async function POST(request: NextRequest) {
  try {
    const caller = await authenticateStaffRequest(request);
    if (!caller) {
      return NextResponse.json(
        {
          success: false,
          error: "인증 세션이 만료되었습니다. 다시 로그인해 주세요.",
        },
        { status: 401 }
      );
    }

    const { transcript, attendees, scope } = await request.json();
    const host = (
      request.headers.get("x-forwarded-host") ||
      request.headers.get("host") ||
      ""
    )
      .toLowerCase()
      .trim();
    const isHqScope =
      String(scope || "").toLowerCase() === "hq" || host.startsWith("hq.");

    if (!hasAnyMinutesAiKey(isHqScope)) {
      return NextResponse.json(
        {
          success: false,
          error:
            "서버에 유효한 AI 요약 환경변수(OPENAI_API_KEY 또는 GEMINI_API_KEY)가 설정되지 않았습니다.",
        },
        { status: 500 }
      );
    }

    if (!transcript) {
      return NextResponse.json(
        {
          success: false,
          error: "녹음 텍스트(transcript)가 제공되지 않았습니다.",
        },
        { status: 400 }
      );
    }

    const { data, provider } = await summarizeMeetingTranscriptServer({
      transcript: String(transcript),
      attendees: attendees ? String(attendees) : "",
      isHqScope,
    });

    return NextResponse.json({ success: true, provider, data });
  } catch (error: any) {
    console.error("AI Minutes API Error:", error);
    return NextResponse.json(
      {
        success: false,
        error: error?.message || "AI 분석 중 오류가 발생했습니다.",
      },
      { status: 500 }
    );
  }
}
