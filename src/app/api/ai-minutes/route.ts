// src/app/api/ai-minutes/route.ts
import { NextRequest, NextResponse } from "next/server";
import OpenAI from "openai";
import { authenticateStaffRequest } from "@/lib/asyncJobQueueServer";

export const runtime = "nodejs";
export const maxDuration = 300;

const ACADEMY_SYSTEM_PROMPT = `너는 학원(Academy) 운영 및 학습 관리 시스템(LMS) 'Logica'의 최고 수준 AI 회의록 분석 비서야.
제공되는 텍스트는 [주간 강사 회의]의 음성 인식(STT) 기록이야.
아래의 JSON 포맷 규칙에 맞춰서 회의 내용을 분석하고 구조화해 줘. 텍스트 외의 다른 말은 절대 덧붙이지 마.

[분석 지침]
1. summary: 회의 전체의 핵심 논의 사항을 3~4줄로 요약해.
2. decisions: 회의에서 최종적으로 확정된 규칙이나 결정 사항을 배열로 나열해.
3. tasks: 회의 중 누군가에게 지시되거나 합의된 '업무(Action Item)'를 모두 추출해.
   - assignee: 담당자 이름 (명확하지 않으면 '미정')
   - role: 담당자의 역할 (homeroom_teacher, assistant, director, sub_director, unknown 중 택 1)
   - task_type: 업무의 종류 (incorrect_answer_print, grading, consult, general 중 택 1. 오답 관련 언급 시 무조건 incorrect_answer_print)
   - description: 구체적인 업무 내용 요약
   - deadline: 기한이 언급되었다면 추출 (없으면 null)

[출력 포맷 (반드시 유효한 JSON 형식일 것)]
{
  "summary": "...",
  "decisions": ["...", "..."],
  "tasks": [
    {
      "assignee": "...",
      "role": "...",
      "task_type": "...",
      "description": "...",
      "deadline": "..."
    }
  ]
}`;

const HQ_SYSTEM_PROMPT = `너는 기업 본부(HQ) 통합 그룹웨어의 전문 AI 회의록 분석 비서야.
제공되는 텍스트는 본부 임직원 회의의 화자 분리 음성 인식(STT) 기록이야.
아래 JSON 포맷 규칙에 맞춰 회의 내용을 정확하고 간결하게 구조화해 줘. JSON 외의 다른 설명은 절대 덧붙이지 마.

[분석 지침]
1. summary: 회의 전체의 핵심 논의 배경과 결론을 3~5문장으로 명확하게 요약해.
2. decisions: 회의에서 최종 합의·결정된 사항을 개조식 문장 배열로 정리해. (없으면 빈 배열 [])
3. tasks: 회의 중 특정 담당자나 부서에 배정된 후속 실행 과제(Action Item)를 모두 추출해. (없으면 빈 배열 [])
   - assignee: 담당자 이름 또는 부서명 (명확하지 않으면 '미정')
   - role: "general"
   - task_type: "general"
   - description: 구체적인 후속 업무 내용
   - deadline: 언급된 기한이 있으면 기재 (없으면 null)

[출력 포맷 (반드시 유효한 JSON 형식일 것)]
{
  "summary": "...",
  "decisions": ["...", "..."],
  "tasks": [
    {
      "assignee": "...",
      "role": "general",
      "task_type": "general",
      "description": "...",
      "deadline": "..."
    }
  ]
}`;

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

    const apiKey = isHqScope
      ? process.env.HQ_OPENAI_API_KEY || process.env.OPENAI_API_KEY
      : process.env.OPENAI_API_KEY;
    if (!apiKey) {
      return NextResponse.json(
        {
          success: false,
          error: "서버에 OPENAI_API_KEY 환경변수가 설정되지 않았습니다.",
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

    const openai = new OpenAI({ apiKey });
    const basePrompt = isHqScope ? HQ_SYSTEM_PROMPT : ACADEMY_SYSTEM_PROMPT;
    const dynamicPrompt = `이 회의의 실제 참석자는 [ ${
      attendees || "미정"
    } ] 입니다. 대화의 문맥과 화자들의 호칭을 파악하여, 화자 1/화자 2 또는 화자 A/화자 B 등의 식별자를 이 참석자들의 실제 이름으로 자연스럽게 매핑해서 요약해 주세요.\n\n${basePrompt}`;

    const completion = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [
        { role: "system", content: dynamicPrompt },
        { role: "user", content: transcript },
      ],
      response_format: { type: "json_object" },
      temperature: 0.2,
    });

    const rawContent = completion.choices[0]?.message?.content || "{}";
    const parsedData = JSON.parse(rawContent);

    return NextResponse.json({ success: true, data: parsedData });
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