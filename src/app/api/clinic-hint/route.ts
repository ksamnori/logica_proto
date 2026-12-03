import { NextRequest, NextResponse } from 'next/server';
import {
  checkDistributedRateLimit,
  getClientIpFromRequest,
  verifyClinicApiCaller,
} from '@/lib/clinicApiGuard';

const MAX_QUESTION_TEXT_LEN = 8_000;

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const { questionText, studentId } = body || {};

    // 🔒 학생 세션 쿠키 / 강사 세션 / 재원생 패드 다중 검증
    const caller = await verifyClinicApiCaller(req, studentId);
    if (!caller.authorized) {
      return NextResponse.json(
        { hint: null, error: '인증되지 않은 클리닉 요청입니다.' },
        { status: 401 }
      );
    }

    // 🛡️ 분산 호출 빈도 제한 (학생별 분당 30회 / 공유 공인IP 고려 IP당 분당 200회)
    const ip = getClientIpFromRequest(req);
    const [actorLimit, ipLimit] = await Promise.all([
      checkDistributedRateLimit(`hint:${caller.actorKey}`, 30, 60_000),
      checkDistributedRateLimit(`hint-ip:${ip}`, 200, 60_000),
    ]);
    if (!actorLimit.allowed || !ipLimit.allowed) {
      const retryAfter = Math.max(
        actorLimit.retryAfterSec,
        ipLimit.retryAfterSec
      );
      return NextResponse.json(
        { hint: null, error: '요청이 너무 많습니다.' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const cleanQuestion = String(questionText || '')
      .replace(/<[^>]+>/g, '')
      .trim()
      .slice(0, MAX_QUESTION_TEXT_LEN);
    if (!cleanQuestion) {
      return NextResponse.json({ hint: null }, { status: 400 });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';

    if (!apiKey) {
      return NextResponse.json({ hint: null });
    }

    const prompt = `당신은 초중고 수학 과외 선생님입니다. 문제: ${cleanQuestion}\n\n학생이 문제를 풀 수 있도록 핵심 개념과 접근 방향에 대한 힌트를 2~3문장으로 주세요. 정답은 절대 말하지 마세요. ("AI"나 "인공지능"이라는 표현은 사용하지 마세요.)`;

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST', 
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({ 
        contents: [{ role: 'user', parts: [{ text: prompt }] }], 
        generationConfig: { temperature: 0.4 } 
      })
    });

    if (!res.ok) throw new Error('API 오류');
    
    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();
    
    return NextResponse.json({ hint: text });
  } catch (error: any) {
    return NextResponse.json({ hint: null });
  }
}