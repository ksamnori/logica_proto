import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { phoneVariants } from '@/lib/normalize';
import {
  checkDistributedRateLimit,
  getClientIpFromRequest,
  isDuplicateBurst,
} from '@/lib/clinicApiGuard';

const supabaseAdmin = createClient(
  process.env.NEXT_PUBLIC_SUPABASE_URL!,
  process.env.SUPABASE_SERVICE_ROLE_KEY!
);

function timingSafeMatch(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export async function GET(request: NextRequest) {
  try {
    const { searchParams } = request.nextUrl;

    // 🔒 1. 선택적 웹훅 시크릿 검증 (LGUPLUS_WEBHOOK_SECRET 환경변수 설정 시 강제, 미설정 시 기존 CTI URL 무중단 호환)
    const configuredSecret = (process.env.LGUPLUS_WEBHOOK_SECRET || '').trim();
    if (configuredSecret) {
      const incomingSecret = (
        request.headers.get('x-webhook-secret') ||
        searchParams.get('secret') ||
        searchParams.get('key') ||
        ''
      ).trim();
      if (!incomingSecret || !timingSafeMatch(incomingSecret, configuredSecret)) {
        return NextResponse.json({ error: 'Unauthorized webhook' }, { status: 401 });
      }
    }

    // 🛡️ 2. IP 기반 분산 호출 빈도 제한 (분당 60회)
    const ip = getClientIpFromRequest(request);
    const rate = await checkDistributedRateLimit(`lguplus-ip:${ip}`, 60, 60_000);
    if (!rate.allowed) {
      return NextResponse.json(
        { error: 'Too many requests' },
        { status: 429, headers: { 'Retry-After': String(rate.retryAfterSec) } }
      );
    }

    // LG U+ 통신사에서 보내주는 파라미터 추출
    const sender = searchParams.get('sender');     // 발신자 정보
    const receiver = searchParams.get('receiver'); // 수신자 070번호
    const kind = searchParams.get('kind');         // 1: 전화, 2: SMS

    // 전화 수신(kind=1)이 아닌 SMS 수신(kind=2) 이벤트면 무시
    if (kind !== '1') {
      return NextResponse.json({ message: 'Ignored non-call event' }, { status: 200 });
    }

    if (!sender) {
      return NextResponse.json({ error: 'No sender provided' }, { status: 400 });
    }

    // 🛡️ 3. 전화번호 숫자 정규화 및 길이 검증 (비정상 문자열·인젝션·과대 입력 원천 차단)
    const callerNumber = sender.replace(/[^0-9]/g, '');
    const receiverNumber = receiver ? receiver.replace(/[^0-9]/g, '') : null;

    if (callerNumber.length < 7 || callerNumber.length > 15) {
      return NextResponse.json({ error: 'Invalid sender phone format' }, { status: 400 });
    }
    if (receiverNumber !== null && receiverNumber.length > 20) {
      return NextResponse.json({ error: 'Invalid receiver phone format' }, { status: 400 });
    }

    // 🛡️ 4. 3초 이내 동일 발신·수신 번호 중복 유입 시 DB/Realtime 도배 방지
    if (isDuplicateBurst(`cti:${callerNumber}:${receiverNumber || ''}`, 3_000)) {
      return NextResponse.json({ success: true, message: 'Duplicate call suppressed' }, { status: 200 });
    }

    // 5. parent 테이블에서 번호로 학부모 검색
    const { data: parentData } = await supabaseAdmin
      .from('parent')
      .select('parent_id, name')
      .in('phone', phoneVariants(callerNumber))
      .limit(1)
      .maybeSingle();

    // 6. call_log 테이블에 기록 Insert (Realtime 팝업 트리거)
    const { error: insertError } = await supabaseAdmin
      .from('call_log')
      .insert({
        caller_number: callerNumber,
        receiver_number: receiverNumber,
        parent_id: parentData ? parentData.parent_id : null,
      });

    if (insertError) throw insertError;

    // LG U+ 서버에 정상 처리되었음을 알림
    return NextResponse.json({ success: true, message: 'Call logged' }, { status: 200 });

  } catch (error) {
    console.error('LGU+ Webhook Error:', error);
    return NextResponse.json({ error: 'Internal Server Error' }, { status: 500 });
  }
}