import { NextRequest, NextResponse } from 'next/server';
import {
  checkDistributedRateLimit,
  getClientIpFromRequest,
  verifyClinicApiCaller,
} from '@/lib/clinicApiGuard';

const MAX_IMAGE_DATA_URL_LEN = 8_000_000; // ~6MB base64 상한
const MAX_QUESTION_TEXT_LEN = 8_000;
const MAX_CORRECT_TEXT_LEN = 1_000;

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { imageDataUrl, correct, questionText, studentId } = body || {};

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

    const prompt = `당신은 수학 채점자입니다. 첨부된 이미지 속 학생의 손글씨 답안을 채점하세요.

문제 지문: ${safeQuestionText}
정답(원문): "${safeCorrect}"

지침:
- 첨부된 이미지에는 배경의 인쇄된 문제(수식, 세로셈, 빈칸 네모 □, 도형, 표 등)와 그 위에 학생이 펜으로 직접 작성한 손글씨 답안이 함께 합성되어 있습니다.
- 인쇄된 문제나 빈칸(□) 위에 학생이 손으로 써넣은 숫자·기호·수식을 문제의 맥락(각 빈칸의 위치 및 순서)에 맞춰 정확히 읽으세요.
- 빈칸(□)이 여러 개인 문제라면 학생이 각 빈칸에 적어 넣은 값들을 모두 확인하여 정답("${safeCorrect}")과 일치하는지 판단하세요.
- 학생이 답을 지우거나 위에 덧쓴 경우, 최종적으로 남긴 답을 기준으로 판단하세요.
- 표기 형식이 정답과 다르더라도 수학적으로 동일하면 정답으로 처리하세요 (예: "4"와 "4.0", "1/2"와 "0.5", "-3"과 "－3", 여러 빈칸의 값을 순서대로 모두 맞힌 경우 등).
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
                is_correct: { type: 'BOOLEAN' },
                confidence: { type: 'NUMBER' },
                explanation: { type: 'STRING' }
              },
              required: ['recognized_text', 'is_correct', 'confidence', 'explanation']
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
    
    return NextResponse.json(JSON.parse(text.replace(/```json|```/g, '').trim()));
  } catch (error: any) {
    console.error('[clinic-grade] Unexpected error:', error);
    return NextResponse.json({ error: '답안 채점 확인 중 일시적인 오류가 발생했습니다. 잠시 후 다시 시도해주세요.' }, { status: 500 });
  }
}
