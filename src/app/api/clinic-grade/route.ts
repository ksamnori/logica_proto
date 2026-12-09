import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import {
  checkDistributedRateLimit,
  getClientIpFromRequest,
  verifyClinicApiCaller,
} from '@/lib/clinicApiGuard';

const MAX_IMAGE_DATA_URL_LEN = 8_000_000; // ~6MB base64 상한
const MAX_QUESTION_TEXT_LEN = 8_000;
const MAX_CORRECT_TEXT_LEN = 1_000;

function getSupabaseServerClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL || '';
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    '';
  if (!url || !key) return null;
  return createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      imageDataUrl,
      correct,
      questionText,
      studentId,
      questionId,
      tqId,
    } = body || {};

    // 🔒 학생 세션 쿠키 / 강사 세션 / 재원생 패드 다중 검증
    const caller = await verifyClinicApiCaller(req, studentId);
    if (!caller.authorized) {
      return NextResponse.json(
        { error: '인증되지 않은 클리닉 요청입니다. 다시 로그인해주세요.' },
        { status: 401 }
      );
    }

    // 🛡️ 분산 호출 빈도 제한 (학생별 분당 80회 / 학원 공유 공인IP 고려 IP당 분당 400회)
    const ip = getClientIpFromRequest(req);
    const [actorLimit, ipLimit] = await Promise.all([
      checkDistributedRateLimit(`grade:${caller.actorKey}`, 80, 60_000),
      checkDistributedRateLimit(`grade-ip:${ip}`, 400, 60_000),
    ]);
    if (!actorLimit.allowed || !ipLimit.allowed) {
      const retryAfter = Math.max(
        actorLimit.retryAfterSec,
        ipLimit.retryAfterSec
      );
      return NextResponse.json(
        { error: '요청이 너무 많습니다. 잠시 후 다시 시도해주세요.' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    if (
      typeof imageDataUrl !== 'string' ||
      imageDataUrl.length === 0 ||
      imageDataUrl.length > MAX_IMAGE_DATA_URL_LEN
    ) {
      return NextResponse.json(
        { error: '유효하지 않거나 허용 용량을 초과한 답안 이미지입니다.' },
        { status: 400 }
      );
    }

    const apiKey = process.env.GEMINI_API_KEY;
    const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';

    if (!apiKey) {
      console.error('[clinic-grade] GEMINI_API_KEY is not configured');
      return NextResponse.json({ error: '채점 서버 설정이 준비되지 않았습니다. 선생님께 문의해주세요.' }, { status: 500 });
    }

    const mimeMatch = imageDataUrl.match(/^data:(image\/[a-zA-Z0-9+.-]+);base64,/);
    const mimeType = mimeMatch ? mimeMatch[1] : 'image/png';
    const base64 = imageDataUrl.split(',')[1] || '';
    if (!base64) {
      return NextResponse.json(
        { error: '답안 이미지 데이터가 비어 있습니다.' },
        { status: 400 }
      );
    }

    const safeQuestionText = String(questionText || '')
      .replace(/<[^>]+>/g, '')
      .slice(0, MAX_QUESTION_TEXT_LEN);
    const safeCorrect = String(correct ?? '').slice(0, MAX_CORRECT_TEXT_LEN);

    const supabaseAdmin = getSupabaseServerClient();
    let visualContextLine = '';
    const cleanQuestionId = questionId ? String(questionId).trim() : '';

    if (supabaseAdmin && cleanQuestionId) {
      try {
        const { data: qMeta } = await supabaseAdmin
          .from('question_db')
          .select('visual_desc')
          .eq('question_id', cleanQuestionId)
          .maybeSingle();
        if (qMeta?.visual_desc) {
          visualContextLine = `\n그림/도형 상세 구조: ${String(qMeta.visual_desc).slice(0, 1500)}`;
        }
      } catch {
        // V2 마이그레이션 전에도 채점 무중단 동작
      }
    }

    const prompt = `당신은 수학 채점자입니다. 첨부된 이미지 속 학생의 손글씨 답안을 채점하세요.

문제 지문: ${safeQuestionText}${visualContextLine}
정답(원문): "${safeCorrect}"

지침:
- 첨부된 이미지에는 배경의 인쇄된 문제(수식, 세로셈, 빈칸 네모 □, 도형, 표 등)와 그 위에 학생이 펜으로 직접 작성한 손글씨 답안이 함께 합성되어 있습니다.
- 인쇄된 문제나 빈칸(□) 위에 학생이 손으로 써넣은 숫자·기호·수식을 문제의 맥락(각 빈칸의 위치 및 순서)에 맞춰 정확히 읽으세요.
- 학생이 여백에 풀이 과정(세로셈, 중간 식 등)을 함께 적었다면 그 핵심 식을 recognized_work_steps에 짧게 요약하고, 최종 답만 적었다면 빈 문자열("")로 두세요.
- 빈칸(□)이 여러 개인 문제라면 학생이 각 빈칸에 적어 넣은 값들을 모두 확인하여 정답("${safeCorrect}")과 일치하는지 판단하세요.
- 학생이 답을 지우거나 위에 덧쓴 경우, 최종적으로 남긴 답을 기준으로 판단하세요.
- 표기 형식이 정답과 다르더라도 수학적으로 동일하면 정답으로 처리하세요 (예: "4"와 "4.0", "1/2"와 "0.5", "-3"과 "－3", 여러 빈칸의 값을 순서대로 모두 맞힌 경우 등).
- 오답일 경우(is_correct=false), 학생의 손글씨 식과 답을 보고 오류 원인을 error_category에 분류하세요:
  * CONCEPT_DEFICIT: 개념이나 공식 자체를 잘못 적용함
  * VISUAL_MISREAD: 도형·좌표·눈금·표의 수치를 잘못 읽음
  * CALCULATION_SLIP: 식·접근은 맞았으나 단순 사칙연산·부호·받아올림 실수
  * CONDITION_MISSED: 단위 환산, "모두 구하시오", 나머지 조건 등을 놓침
  * NONE: 정답인 경우
- 글씨가 불명확해서 여러 숫자/기호로 읽힐 수 있으면, 가장 가능성 높은 해석을 recognized_text에 적고 confidence를 낮게 주세요.
- explanation에는 "AI"나 "인공지능" 같은 표현을 사용하지 마세요.
- 반드시 아래 JSON 스키마의 필드명을 정확히 그대로 사용해 응답하세요.`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 25000);
    let res: Response;
    try {
      res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: 'POST', 
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        signal: controller.signal,
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }, { inline_data: { mime_type: mimeType, data: base64 } }] }],
          generationConfig: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: 'OBJECT',
              properties: {
                recognized_text: { type: 'STRING' },
                recognized_work_steps: { type: 'STRING' },
                error_category: {
                  type: 'STRING',
                  enum: ['NONE', 'CONCEPT_DEFICIT', 'VISUAL_MISREAD', 'CALCULATION_SLIP', 'CONDITION_MISSED'],
                },
                is_correct: { type: 'BOOLEAN' },
                confidence: { type: 'NUMBER' },
                explanation: { type: 'STRING' }
              },
              required: [
                'recognized_text',
                'recognized_work_steps',
                'error_category',
                'is_correct',
                'confidence',
                'explanation',
              ]
            },
            temperature: 0
          }
        })
      });
    } catch (fetchErr: unknown) {
      if (fetchErr instanceof Error && fetchErr.name === 'AbortError') {
        return NextResponse.json({ error: '답안 채점 확인 시간이 초과되었습니다. 잠시 후 다시 제출해주세요.' }, { status: 504 });
      }
      throw fetchErr;
    } finally {
      clearTimeout(timeoutId);
    }

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.error('[clinic-grade] Gemini API error:', res.status, errText.slice(0, 300));
      return NextResponse.json({ error: `채점 서버 응답이 지연되고 있습니다. 잠시 후 다시 시도해주세요. (${res.status})` }, { status: 502 });
    }
    
    const data = await res.json();
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text || '';
    if (!text) {
      return NextResponse.json({ error: '답안을 정확히 인식하지 못했습니다. 글씨를 또렷하게 적은 뒤 다시 제출해주세요.' }, { status: 502 });
    }

    const parsed = JSON.parse(text.replace(/```json|```/g, '').trim());

    // 오답인 경우 2계층 오답 원장(student_mistake_log & question_misconception_pattern 카운트)에 비차단 기록
    let matchedNudge: string | null = null;
    if (
      parsed &&
      parsed.is_correct === false &&
      supabaseAdmin &&
      studentId &&
      cleanQuestionId &&
      String(parsed.recognized_text || '').trim() !== ''
    ) {
      try {
        const numericTqId =
          tqId !== undefined && tqId !== null && !Number.isNaN(Number(tqId))
            ? Number(tqId)
            : null;
        const { data: logResult } = await supabaseAdmin.rpc(
          'log_student_mistake_and_match_pattern',
          {
            p_student_id: String(studentId).trim(),
            p_question_id: cleanQuestionId,
            p_recognized_answer: String(parsed.recognized_text || '').trim(),
            p_recognized_work_steps: String(parsed.recognized_work_steps || '').trim() || null,
            p_error_category:
              parsed.error_category && parsed.error_category !== 'NONE'
                ? parsed.error_category
                : 'OTHER',
            p_input_mode: 'HANDWRITING',
            p_tq_id: numericTqId,
            p_canvas_image_path: null,
          }
        );
        if (logResult && typeof logResult === 'object' && (logResult as any).custom_nudge_hint) {
          matchedNudge = String((logResult as any).custom_nudge_hint);
        }
      } catch {
        // V2 SQL 미적용 시에도 채점 응답은 100% 정상 반환
      }
    }

    return NextResponse.json({
      ...parsed,
      matched_nudge: matchedNudge,
    });
  } catch (error: any) {
    console.error('[clinic-grade] Unexpected error:', error);
    return NextResponse.json({ error: '답안 채점 확인 중 일시적인 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' }, { status: 500 });
  }
}
