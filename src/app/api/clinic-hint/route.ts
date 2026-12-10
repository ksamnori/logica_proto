import { NextRequest, NextResponse } from 'next/server';
import {
  checkDistributedRateLimit,
  getClientIpFromRequest,
  verifyClinicApiCaller,
} from '@/lib/clinicApiGuard';
import {
  getClinicReaderClient,
  getClinicServiceClient,
  resolveTrustedStudentId,
} from '@/lib/clinicServerClients';
import { inferTargetGradeCode } from '@/lib/questionV2Utils';

const MAX_QUESTION_TEXT_LEN = 8_000;
const STAGE_KEYS = ['hint_1_nudge', 'hint_2_strategy', 'hint_3_scaffold'] as const;

function normalizeAnswerKey(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\$\\\s]/g, '')
    .replace(/^\+|^0+(?=[0-9])/, '')
    .toLowerCase();
}

function clampStage(raw: unknown): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1;
  return Math.min(3, Math.max(1, Math.round(n)));
}

/**
 * 문항의 해설·3단계 발문을 신뢰할 수 있는지 판정합니다.
 * AI 정답이 공식 정답과 달랐는데(MISMATCH) 해설을 공식 정답 기준으로 다시 만들지 않았다면,
 * 기존 해설·발문은 틀린 답을 향해 유도할 수 있으므로 사용하지 않습니다.
 */
function isSolutionTrustworthy(qRow: any): boolean {
  if (!qRow) return false;
  const status = String(qRow.answer_verification_status || 'UNVERIFIED');
  if (status === 'MISMATCH' && qRow.solution_grounded !== true) return false;
  return true;
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const {
      questionText,
      studentId,
      questionId,
      tqId,
      hintStage = 1,
      lastWrongAnswer,
    } = body || {};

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
      const retryAfter = Math.max(actorLimit.retryAfterSec, ipLimit.retryAfterSec);
      return NextResponse.json(
        { hint: null, error: '요청이 너무 많습니다.' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const stage = clampStage(hintStage);
    const reader = getClinicReaderClient();
    const service = getClinicServiceClient();
    const trustedStudentId = resolveTrustedStudentId(caller.actorKey, studentId);
    let resolvedQid = questionId ? String(questionId).trim() : '';

    // tqId만 넘어온 경우 question_id 역추적
    if (!resolvedQid && tqId && reader && !Number.isNaN(Number(tqId))) {
      try {
        const { data: tqRow } = await reader
          .from('textbook_question')
          .select('question_id')
          .eq('tq_id', Number(tqId))
          .maybeSingle();
        if (tqRow?.question_id) resolvedQid = String(tqRow.question_id).trim();
      } catch {}
    }

    let qRow: any = null;
    let guardrail: any = null;
    let playbook: any = null;
    let prereqTitles: string[] = [];
    let matchedMisconception: any = null;
    let recentMistakeLog: any = null;
    let studentTheta: number | null = null;

    if (reader && resolvedQid) {
      // 1) 문항 본체 (V2.1 → V2 → 기존 컬럼 순으로 안전 폴백)
      const selectCandidates = [
        'question_id, question, answer, official_answer, answer_verification_status, solution_grounded, step_1_concept, step_2_approach, taxonomy_id, thk_taxonomy_id, book_name, target_grade_code, visual_desc, tutor_hints',
        'question_id, question, answer, step_1_concept, step_2_approach, taxonomy_id, thk_taxonomy_id, book_name, target_grade_code, visual_desc, tutor_hints',
        'question_id, question, answer, step_1_concept, step_2_approach, taxonomy_id, thk_taxonomy_id, book_name',
      ];
      for (const cols of selectCandidates) {
        try {
          const { data, error } = await reader
            .from('question_db')
            .select(cols)
            .eq('question_id', resolvedQid)
            .maybeSingle();
          if (!error) {
            qRow = data;
            break;
          }
        } catch {}
      }

      await Promise.all([
        // 2) 학년 가드레일 (공개 정책 테이블)
        (async () => {
          const gradeCode = inferTargetGradeCode(qRow?.target_grade_code, qRow?.taxonomy_id, qRow?.book_name);
          if (!gradeCode) return;
          const { data } = await reader
            .from('grade_guardrail_policy')
            .select('display_name, allowed_tools, forbidden_concepts, tone_guideline, max_sentence_count')
            .eq('grade_code', gradeCode)
            .maybeSingle();
          if (data) guardrail = data;
        })().catch(() => {}),

        // 3) 유형별 플레이북 & 선수 개념 (공개 테이블)
        (async () => {
          const nodes = [qRow?.thk_taxonomy_id, qRow?.taxonomy_id]
            .map((x) => String(x || '').trim())
            .filter(Boolean);
          if (nodes.length === 0) return;
          const { data: pbRows } = await reader
            .from('tutor_playbook')
            .select('playbook_id, core_metaphor, must_not_do, common_pitfall_guide')
            .in('node_id', nodes)
            .eq('is_active', true)
            .order('version_no', { ascending: false })
            .limit(1);
          if (pbRows && pbRows[0]) playbook = pbRows[0];

          const { data: edges } = await reader
            .from('math_ontology_edge')
            .select('from_node_id')
            .in('to_node_id', nodes)
            .eq('relation_type', 'PREREQUISITE')
            .limit(3);
          const fromIds = (edges || []).map((e: any) => e.from_node_id).filter(Boolean);
          if (fromIds.length > 0) {
            const { data: nodeRows } = await reader
              .from('math_ontology_node')
              .select('title')
              .in('node_id', fromIds);
            prereqTitles = (nodeRows || []).map((n: any) => String(n.title || '')).filter(Boolean);
          }
        })().catch(() => {}),

        // 4) 학생 개인 데이터 (service_role 전용: 실력 지수, 최근 손글씨 오답, 오답 패턴 사전)
        (async () => {
          if (!service) return;
          if (trustedStudentId) {
            const { data: stat } = await service
              .from('student_ability_stat')
              .select('theta_logit')
              .eq('student_id', trustedStudentId)
              .maybeSingle();
            if (stat && typeof stat.theta_logit === 'number') studentTheta = stat.theta_logit;

            const { data: mLogs } = await service
              .from('student_mistake_log')
              .select('mistake_id, recognized_answer, recognized_work_steps, error_category')
              .eq('student_id', trustedStudentId)
              .eq('question_id', resolvedQid)
              .order('created_at', { ascending: false })
              .limit(1);
            if (mLogs && mLogs[0]) recentMistakeLog = mLogs[0];
          }

          const wrongKey = normalizeAnswerKey(lastWrongAnswer || recentMistakeLog?.recognized_answer || '');
          if (wrongKey) {
            const { data: patterns } = await service
              .from('question_misconception_pattern')
              .select('pattern_id, canonical_wrong_answer, wrong_process_signature, custom_nudge_hint')
              .eq('question_id', resolvedQid);
            matchedMisconception = (patterns || []).find(
              (p: any) => normalizeAnswerKey(p.canonical_wrong_answer) === wrongKey
            );
          }
        })().catch(() => {}),
      ]);

      // 5) 힌트 제공 기록 (실제 학생 세션일 때만 플레이북 시행 +1 및 최근 오답 로그 연결) — 원자적 RPC, 비차단
      if (service && trustedStudentId) {
        void service
          .rpc('attach_hint_to_latest_mistake', {
            p_student_id: trustedStudentId,
            p_question_id: resolvedQid,
            p_playbook_id: playbook?.playbook_id || null,
            p_hint_stage: stage,
          })
          .then(() => {}, () => {});
      }
    }

    const trustworthy = isSolutionTrustworthy(qRow);
    const tutorHints =
      trustworthy && qRow?.tutor_hints && typeof qRow.tutor_hints === 'object' ? qRow.tutor_hints : null;
    const stagedHints: string[] = tutorHints
      ? STAGE_KEYS.map((k) => String(tutorHints[k] || '').trim()).filter(Boolean)
      : [];
    const maxStage = stagedHints.length;

    const rawWrong = String(lastWrongAnswer || recentMistakeLog?.recognized_answer || '').trim();
    const wrongAnsText = rawWrong.startsWith('data:image') ? '' : rawWrong;

    // ⚡ 경로 A (API 호출 0회): 검증된 3단계 발문이 있고, 처리하지 못한 오답 맥락이 없을 때
    //    - 대표 오답 패턴과 일치하면: 맞춤 교정 발문 + 해당 단계 발문
    //    - 오답 맥락이 없으면: 요청 단계 발문 그대로
    if (maxStage > 0 && (!wrongAnsText || matchedMisconception)) {
      const stageText = stagedHints[Math.min(stage, maxStage) - 1];
      const hint = matchedMisconception?.custom_nudge_hint
        ? `${String(matchedMisconception.custom_nudge_hint).trim()}<br/><br/>${stageText}`
        : stageText;
      return NextResponse.json({
        hint,
        stage: Math.min(stage, maxStage),
        maxStage,
        source: matchedMisconception ? 'misconception+staged' : 'staged',
        playbookId: playbook?.playbook_id || null,
      });
    }

    const cleanQuestion = String(questionText || qRow?.question || '')
      .replace(/<[^>]+>/g, '')
      .trim()
      .slice(0, MAX_QUESTION_TEXT_LEN);
    if (!cleanQuestion) {
      return NextResponse.json({ hint: null }, { status: 400 });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';
    if (!apiKey) {
      return NextResponse.json({
        hint: matchedMisconception?.custom_nudge_hint || stagedHints[0] || null,
        stage: 1,
        maxStage,
      });
    }

    // 경로 B: 처음 보는 오답이거나 발문이 없는 문항 → 컨텍스트를 조립해 생성
    const referenceAnswer = String(qRow?.official_answer || qRow?.answer || '').trim();
    const blocks: string[] = [`[문제 발문]\n${cleanQuestion}`];

    if (qRow?.visual_desc) {
      blocks.push(`[그림/도형 상세 구조]\n${String(qRow.visual_desc).slice(0, 1800)}`);
    }

    const refLines: string[] = [];
    if (trustworthy && qRow?.step_1_concept) refLines.push(`- 핵심 개념: ${qRow.step_1_concept}`);
    if (trustworthy && qRow?.step_2_approach) refLines.push(`- 접근 전략: ${qRow.step_2_approach}`);
    stagedHints.forEach((h, i) => refLines.push(`- ${i + 1}단계 기준 발문: ${h}`));
    if (referenceAnswer) refLines.push(`- 정답(절대 학생에게 노출 금지): ${referenceAnswer}`);
    if (refLines.length > 0) {
      blocks.push(`[출판사 풀이 기준 (내부 참고 전용)]\n${refLines.join('\n')}`);
    }

    if (guardrail) {
      blocks.push(
        `[학년 눈높이 가드레일 (${guardrail.display_name}) - 필수 준수]\n` +
          `- 허용 풀이 도구: ${(guardrail.allowed_tools || []).join(', ')}\n` +
          `- 절대 사용 금지 선행 개념: ${(guardrail.forbidden_concepts || []).join(', ')}\n` +
          `- 말투/분량: ${guardrail.tone_guideline}`
      );
    }

    if (playbook) {
      const pb: string[] = [];
      if (playbook.core_metaphor) pb.push(`- 핵심 비유: ${playbook.core_metaphor}`);
      if (Array.isArray(playbook.must_not_do) && playbook.must_not_do.length > 0) {
        pb.push(`- 금지사항: ${playbook.must_not_do.join(', ')}`);
      }
      if (playbook.common_pitfall_guide) pb.push(`- 흔한 함정: ${playbook.common_pitfall_guide}`);
      blocks.push(`[유형별 티칭 플레이북]\n${pb.join('\n')}`);
    }

    const mem: string[] = [];
    if (studentTheta !== null) {
      mem.push(
        `- 학생 특성: ${
          studentTheta < -0.4
            ? '기초부터 차근차근 확인이 필요한 학생'
            : studentTheta > 0.5
              ? '핵심 단서만 주면 스스로 추론하는 학생'
              : '표준 수준 학생'
        }`
      );
    }
    if (wrongAnsText) mem.push(`- 학생이 방금 낸 오답: "${wrongAnsText.slice(0, 120)}"`);
    if (recentMistakeLog?.recognized_work_steps) {
      mem.push(`- 학생의 손글씨 중간 식: "${String(recentMistakeLog.recognized_work_steps).slice(0, 300)}"`);
    }
    if (prereqTitles.length > 0) mem.push(`- 연관 선수 개념: ${prereqTitles.join(', ')}`);
    if (mem.length > 0) blocks.push(`[학생 맥락]\n${mem.join('\n')}`);

    const stageGuide =
      stage === 1
        ? '1단계(관찰): 문제나 그림에서 가장 먼저 봐야 할 단서만 짚어 주세요.'
        : stage === 2
          ? '2단계(전략): 어떤 방법이나 식으로 접근할지 떠올리게 해 주세요.'
          : '3단계(징검다리): 정답 직전까지 구체적으로 안내하되 최종 값은 비워 두세요.';
    const maxSentences = guardrail?.max_sentence_count || 3;

    const prompt = `당신은 로지카 수학 튜터 선생님입니다. 아래 기준을 지켜 학생이 스스로 정답에 이르도록 힌트를 주세요.

${blocks.join('\n\n')}

[출력 규칙]
1. 이번 힌트 단계: ${stageGuide}
2. 정답 숫자나 최종 계산 결과를 절대 말하지 마세요.
3. 학년 가드레일의 '절대 사용 금지 선행 개념'은 쓰지 마세요.
4. 학생 오답이 있다면, 잘한 점과 실수한 지점을 다정하게 짚은 뒤 질문으로 마무리하세요.
5. 수식은 $ LaTeX, ${maxSentences}문장 이내. "AI", "인공지능"이라는 표현은 쓰지 마세요.`;

    const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: { temperature: 0.35 },
      }),
    });
    if (!res.ok) throw new Error('API 오류');

    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();

    return NextResponse.json({
      hint: text || matchedMisconception?.custom_nudge_hint || stagedHints[0] || null,
      stage,
      maxStage: Math.max(maxStage, 3),
      source: 'generated',
      playbookId: playbook?.playbook_id || null,
    });
  } catch {
    return NextResponse.json({ hint: null });
  }
}

/**
 * 문항을 RO/TO/TX/TC로 마무리했을 때 플레이북·오답 패턴 사전에 결과를 환류합니다.
 * 학생 세션이면 요청 본문의 studentId 대신 세션의 학생 ID만 사용합니다.
 */
export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json();
    const { studentId, questionId, resolutionCode } = body || {};
    if (!questionId || !resolutionCode) {
      return NextResponse.json({ updated: false }, { status: 400 });
    }

    const caller = await verifyClinicApiCaller(req, studentId);
    if (!caller.authorized) {
      return NextResponse.json({ updated: false }, { status: 401 });
    }

    const trustedStudentId = resolveTrustedStudentId(caller.actorKey, studentId);
    const service = getClinicServiceClient();
    if (!service || !trustedStudentId) {
      return NextResponse.json({ updated: false });
    }

    const { data, error } = await service.rpc('record_tutor_outcome', {
      p_student_id: trustedStudentId,
      p_question_id: String(questionId).trim(),
      p_resolution_code: String(resolutionCode).trim().toUpperCase(),
    });
    if (error) return NextResponse.json({ updated: false });
    return NextResponse.json(data || { updated: true });
  } catch {
    return NextResponse.json({ updated: false });
  }
}
