// src/lib/meetingMinutesAiServer.ts
// 회의록 AI 요약 서버 공통 엔진 (Gemini 기본 엔진):
// OpenAI를 사용하지 않는 운영 환경에 맞춰 GEMINI_API_KEY(gemini-3.5-flash-lite / gemini-3.8-flash)를
// 최우선 기본 요약 엔진으로 직접 호출합니다.

import OpenAI from "openai";

export interface MeetingSummaryJson {
  summary: string;
  decisions: string[];
  tasks: Array<{
    assignee: string;
    role: string;
    task_type: string;
    description: string;
    deadline: string | null;
  }>;
}

const GEMINI_API_BASE = "https://generativelanguage.googleapis.com/v1beta";

export const ACADEMY_MINUTES_SYSTEM_PROMPT = `너는 학원(Academy) 운영 및 학습 관리 시스템(LMS) 'Logica'의 최고 수준 AI 회의록 분석 비서야.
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

export const HQ_MINUTES_SYSTEM_PROMPT = `너는 기업 본부(HQ) 통합 그룹웨어의 전문 AI 회의록 분석 비서야.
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

const MINUTES_RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    summary: { type: "STRING" },
    decisions: {
      type: "ARRAY",
      items: { type: "STRING" },
    },
    tasks: {
      type: "ARRAY",
      items: {
        type: "OBJECT",
        properties: {
          assignee: { type: "STRING" },
          role: { type: "STRING" },
          task_type: { type: "STRING" },
          description: { type: "STRING" },
          deadline: { type: "STRING", nullable: true },
        },
        required: ["assignee", "role", "task_type", "description"],
      },
    },
  },
  required: ["summary", "decisions", "tasks"],
};

export function sanitizeGeminiKey(raw?: string | null): string {
  if (!raw) return "";
  return String(raw)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/^(?:HQ_)?GEMINI_API_KEY\s*=\s*/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, "");
}

export function sanitizeOpenAiKey(raw?: string | null): string {
  if (!raw) return "";
  const cleaned = String(raw)
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .trim()
    .replace(/^(?:HQ_)?OPENAI_API_KEY\s*=\s*/i, "")
    .replace(/^Bearer\s+/i, "")
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\s+/g, "");

  if (!/^sk-[A-Za-z0-9_-]{16,}$/.test(cleaned)) {
    return "";
  }
  return cleaned;
}

export function collectGeminiKeyCandidates(
  isHqScope: boolean
): Array<{ envName: string; key: string }> {
  const ordered: Array<[string, string | undefined]> = isHqScope
    ? [
        ["HQ_GEMINI_API_KEY", process.env.HQ_GEMINI_API_KEY],
        ["GEMINI_API_KEY", process.env.GEMINI_API_KEY],
      ]
    : [
        ["GEMINI_API_KEY", process.env.GEMINI_API_KEY],
        ["HQ_GEMINI_API_KEY", process.env.HQ_GEMINI_API_KEY],
      ];

  const seen = new Set<string>();
  const out: Array<{ envName: string; key: string }> = [];
  for (const [envName, val] of ordered) {
    const clean = sanitizeGeminiKey(val);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push({ envName, key: clean });
    }
  }
  return out;
}

export function collectOpenAiKeyCandidates(
  isHqScope: boolean
): Array<{ envName: string; key: string }> {
  const ordered: Array<[string, string | undefined]> = isHqScope
    ? [
        ["HQ_OPENAI_API_KEY", process.env.HQ_OPENAI_API_KEY],
        ["OPENAI_API_KEY", process.env.OPENAI_API_KEY],
      ]
    : [
        ["OPENAI_API_KEY", process.env.OPENAI_API_KEY],
        ["HQ_OPENAI_API_KEY", process.env.HQ_OPENAI_API_KEY],
      ];

  const seen = new Set<string>();
  const out: Array<{ envName: string; key: string }> = [];
  for (const [envName, val] of ordered) {
    const clean = sanitizeOpenAiKey(val);
    if (clean && !seen.has(clean)) {
      seen.add(clean);
      out.push({ envName, key: clean });
    }
  }
  return out;
}

export function hasAnyMinutesAiKey(isHqScope: boolean): boolean {
  return (
    collectGeminiKeyCandidates(isHqScope).length > 0 ||
    collectOpenAiKeyCandidates(isHqScope).length > 0
  );
}

function extractJsonObject(rawText: string): MeetingSummaryJson {
  const cleaned = String(rawText || "")
    .replace(/```json/gi, "")
    .replace(/```/g, "")
    .trim();

  let parsed: any = null;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    const firstBrace = cleaned.indexOf("{");
    const lastBrace = cleaned.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      parsed = JSON.parse(cleaned.slice(firstBrace, lastBrace + 1));
    } else {
      throw new Error("AI 요약 응답 JSON 파싱 실패");
    }
  }

  return {
    summary: String(parsed?.summary || "").trim(),
    decisions: Array.isArray(parsed?.decisions)
      ? parsed.decisions.map((d: any) => String(d || "").trim()).filter(Boolean)
      : [],
    tasks: Array.isArray(parsed?.tasks)
      ? parsed.tasks
          .map((t: any) => ({
            assignee: String(t?.assignee || "미정").trim(),
            role: String(t?.role || "general").trim(),
            task_type: String(t?.task_type || "general").trim(),
            description: String(t?.description || "").trim(),
            deadline: t?.deadline ? String(t.deadline).trim() : null,
          }))
          .filter((t: any) => t.description.length > 0)
      : [],
  };
}

export async function summarizeMeetingTranscriptServer(params: {
  transcript: string;
  attendees?: string | null;
  isHqScope: boolean;
}): Promise<{ data: MeetingSummaryJson; provider: string }> {
  const { transcript, attendees, isHqScope } = params;
  const basePrompt = isHqScope
    ? HQ_MINUTES_SYSTEM_PROMPT
    : ACADEMY_MINUTES_SYSTEM_PROMPT;
  const dynamicPrompt = `이 회의의 실제 참석자는 [ ${
    attendees?.trim() || "미정"
  } ] 입니다. 대화의 문맥과 화자들의 호칭을 파악하여, 화자 1/화자 2 또는 화자 A/화자 B 등의 식별자를 참석자들의 실제 이름으로 자연스럽게 매핑해서 요약해 주세요.\n\n${basePrompt}`;

  const errors: string[] = [];

  // 1순위 (기본): GEMINI_API_KEY 직접 REST 호출 (x-goog-api-key 헤더 방식 — 전사 공통 규격)
  const geminiCandidates = collectGeminiKeyCandidates(isHqScope);
  const geminiModels = Array.from(
    new Set(
      [
        process.env.GEMINI_MODEL,
        "gemini-3.5-flash-lite",
        "gemini-3.8-flash",
        "gemini-2.5-flash",
      ]
        .filter((m): m is string => Boolean(m && m.trim()))
        .map((m) => m.replace(/^models\//, "").trim())
    )
  );

  for (const gCand of geminiCandidates) {
    for (const modelName of geminiModels) {
      try {
        const res = await fetch(
          `${GEMINI_API_BASE}/models/${modelName}:generateContent`,
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": gCand.key,
            },
            body: JSON.stringify({
              systemInstruction: {
                parts: [{ text: dynamicPrompt }],
              },
              contents: [
                {
                  role: "user",
                  parts: [{ text: transcript }],
                },
              ],
              generationConfig: {
                responseMimeType: "application/json",
                responseSchema: MINUTES_RESPONSE_SCHEMA,
                temperature: 0.2,
                maxOutputTokens: 4096,
              },
            }),
          }
        );

        const rawJson: any = await res.json().catch(() => ({}));
        if (!res.ok) {
          const apiMsg =
            rawJson?.error?.message || `HTTP ${res.status}`;
          throw new Error(apiMsg);
        }

        const text =
          rawJson?.candidates?.[0]?.content?.parts
            ?.map((p: any) => String(p?.text || ""))
            .join("") || "";
        if (!text) {
          throw new Error("Gemini 응답 본문이 비어 있습니다.");
        }

        const parsed = extractJsonObject(text);
        if (parsed.summary) {
          return {
            data: parsed,
            provider: `gemini:${gCand.envName}:${modelName}`,
          };
        }
      } catch (gErr: any) {
        const gMsg = String(gErr?.message || gErr || "Gemini 호출 오류");
        console.warn(
          `[MeetingMinutesAI] ${gCand.envName} (${modelName}) failed:`,
          gMsg
        );
        errors.push(`Gemini(${modelName}): ${gMsg}`);
      }
    }
  }

  // 2순위 (GEMINI_API_KEY 미설정 환경 전용 예비): OpenAI
  if (geminiCandidates.length === 0) {
    const openAiCandidates = collectOpenAiKeyCandidates(isHqScope);
    for (const cand of openAiCandidates) {
      try {
        const openai = new OpenAI({ apiKey: cand.key });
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
        const parsed = extractJsonObject(rawContent);
        if (parsed.summary) {
          return { data: parsed, provider: `openai:${cand.envName}` };
        }
      } catch (err: any) {
        errors.push(`OpenAI: ${String(err?.message || err)}`);
      }
    }
  }

  if (errors.length === 0) {
    throw new Error(
      "서버에 GEMINI_API_KEY 환경변수가 설정되지 않았습니다."
    );
  }

  throw new Error(`AI 회의록 요약 호출 실패 (${errors[0]})`);
}
