import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import {
  checkDistributedRateLimit,
  getClientIpFromRequest,
  verifyClinicApiCaller,
} from '@/lib/clinicApiGuard';
import { inferTargetGradeCode } from '@/lib/questionV2Utils';

const MAX_QUESTION_TEXT_LEN = 8_000;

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

function normalizeAnswerKey(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\$\\\s]/g, '')
    .replace(/^\+|^0+(?=[0-9])/, '')
    .toLowerCase();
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
      const retryAfter = Math.max(
        actorLimit.retryAfterSec,
        ipLimit.retryAfterSec
      );
      return NextResponse.json(
        { hint: null, error: '요청이 너무 많습니다.' },
        { status: 429, headers: { 'Retry-After': String(retryAfter) } }
      );
    }

    const supabaseAdmin = getSupabaseServerClient();
    let resolvedQid = questionId ? String(questionId).trim() : '';

    // tqId만 넘어온 경우 question_id 역추적
    if (!resolvedQid && tqId && supabaseAdmin && !Number.isNaN(Number(tqId))) {
      try {
        const { data: tqRow } = await supabaseAdmin
          .from('textbook_question')
          .select('question_id')
          .eq('tq_id', Number(tqId))
          .maybeSingle();
        if (tqRow?.question_id) resolvedQid = String(tqRow.question_id).trim();
      } catch {}
    }

    // V2 컨텍스트 수집 (문항 풀이법 RAG + 시각 도형 설명 + 학년 가드레일 + 온톨로지 + 플레이북 + 오답 메모리)
    let qRow: any = null;
    let guardrail: any = null;
    let playbook: any = null;
    let prereqTitles: string[] = [];
    let matchedMisconception: any = null;
    let recentMistakeLog: any = null;
    let studentTheta: number | null = null;

    if (supabaseAdmin && resolvedQid) {
      try {
        const { data: qData } = await supabaseAdmin
          .from('question_db')
          .select(
            'question_id, question, answer, step_1_concept, step_2_approach, step_3_process, taxonomy_id, taxonomy_name, thk_taxonomy_id, thk_taxonomy_name, book_name, target_grade_code, visual_desc, tutor_hints'
          )
          .eq('question_id', resolvedQid)
          .maybeSingle();
        if (qData) {
          qRow = qData;
        } else {
          // V2 마이그레이션 전 컬럼 폴백 조회
          const { data: qLegacy } = await supabaseAdmin
            .from('question_db')
            .select(
              'question_id, question, answer, step_1_concept, step_2_approach, step_3_process, taxonomy_id, taxonomy_name, thk_taxonomy_id, thk_taxonomy_name, book_name'
            )
            .eq('question_id', resolvedQid)
            .maybeSingle();
          qRow = qLegacy;
        }
      } catch {}

      const cleanSid = studentId ? String(studentId).trim() : '';

      await Promise.all([
        // 1) 학년 가드레일 조회 (1. rule)
        (async () => {
          const gradeCode = inferTargetGradeCode(
            qRow?.target_grade_code,
            qRow?.taxonomy_id,
            qRow?.book_name
          );
          if (!gradeCode) return;
          const { data } = await supabaseAdmin
            .from('grade_guardrail_policy')
            .select('display_name, allowed_tools, forbidden_concepts, tone_guideline, max_sentence_count')
            .eq('grade_code', gradeCode)
            .maybeSingle();
          if (data) guardrail = data;
        })().catch(() => {}),

        // 2) 유형별 플레이북 & 선수 개념 온톨로지 조회 (ontology + playbook)
        (async () => {
          const candidateNodes = [qRow?.thk_taxonomy_id, qRow?.taxonomy_id]
            .map((x) => String(x || '').trim())
            .filter(Boolean);
          if (candidateNodes.length === 0) return;

          const { data: pbRows } = await supabaseAdmin
            .from('tutor_playbook')
            .select('playbook_id, node_id, core_metaphor, step_prompts, must_not_do, common_pitfall_guide, total_trials')
            .in('node_id', candidateNodes)
            .eq('is_active', true)
            .order('version_no', { ascending: false })
            .limit(1);
          if (pbRows && pbRows[0]) playbook = pbRows[0];

          const { data: edges } = await supabaseAdmin
            .from('math_ontology_edge')
            .select('from_node_id')
            .in('to_node_id', candidateNodes)
            .eq('relation_type', 'PREREQUISITE')
            .limit(3);
          const fromIds = (edges || []).map((e: any) => e.from_node_id).filter(Boolean);
          if (fromIds.length > 0) {
            const { data: nodes } = await supabaseAdmin
              .from('math_ontology_node')
              .select('title')
              .in('node_id', fromIds);
            prereqTitles = (nodes || []).map((n: any) => String(n.title || '')).filter(Boolean);
          }
        })().catch(() => {}),

        // 3) 학생 실력 지수(theta) + 방금 틀린 손글씨 로그 & 대표 오답 패턴 매칭 (memory & personalization)
        (async () => {
          if (cleanSid) {
            const { data: stat } = await supabaseAdmin
              .from('student_ability_stat')
              .select('theta_logit')
              .eq('student_id', cleanSid)
              .maybeSingle();
            if (stat && typeof stat.theta_logit === 'number') {
              studentTheta = stat.theta_logit;
            }

            const { data: mLogs } = await supabaseAdmin
              .from('student_mistake_log')
              .select('mistake_id, recognized_answer, recognized_work_steps, error_category, matched_pattern_id')
              .eq('student_id', cleanSid)
              .eq('question_id', resolvedQid)
              .order('created_at', { ascending: false })
              .limit(1);
            if (mLogs && mLogs[0]) recentMistakeLog = mLogs[0];
          }

          const effectiveWrongAns = normalizeAnswerKey(
            lastWrongAnswer || recentMistakeLog?.recognized_answer || ''
          );
          if (effectiveWrongAns) {
            const { data: patterns } = await supabaseAdmin
              .from('question_misconception_pattern')
              .select('pattern_id, canonical_wrong_answer, wrong_process_signature, custom_nudge_hint')
              .eq('question_id', resolvedQid);
            matchedMisconception = (patterns || []).find(
              (p: any) => normalizeAnswerKey(p.canonical_wrong_answer) === effectiveWrongAns
            );
          }
        })().catch(() => {}),
      ]);

      // 플레이북 시행 횟수(total_trials) 및 오답 로그에 사용된 플레이북 ID 비차단 기록
      if (playbook?.playbook_id) {
        void supabaseAdmin
          .from('tutor_playbook')
          .update({ total_trials: (Number(playbook.total_trials) || 0) + 1 })
          .eq('playbook_id', playbook.playbook_id)
          .then(() => {});
        if (recentMistakeLog?.mistake_id) {
          void supabaseAdmin
            .from('student_mistake_log')
            .update({
              playbook_id_used: playbook.playbook_id,
              hint_stage_shown: Math.max(1, Number(hintStage) || 1),
            })
            .eq('mistake_id', recentMistakeLog.mistake_id)
            .then(() => {});
        }
      }
    }

    const cleanQuestion = String(questionText || qRow?.question || '')
      .replace(/<[^>]+>/g, '')
      .trim()
      .slice(0, MAX_QUESTION_TEXT_LEN);
    if (!cleanQuestion) {
      return NextResponse.json({ hint: null }, { status: 400 });
    }

    // ⚡ [고속 0토큰 경로] 학생의 오답이 검증된 대표 오답 패턴 사전에 정확히 일치하고 사전 발문이 준비된 경우
    //    추가 V2 발문(hint_1_nudge)과 결합해 할루시네이션 0%, API 비용 0원으로 즉시 응답 가능
    const tutorHintsObj =
      qRow?.tutor_hints && typeof qRow.tutor_hints === 'object' ? qRow.tutor_hints : null;

    if (matchedMisconception?.custom_nudge_hint && !process.env.GEMINI_API_KEY) {
      return NextResponse.json({
        hint: String(matchedMisconception.custom_nudge_hint).trim(),
        source: 'misconception_pattern',
      });
    }

    const apiKey = process.env.GEMINI_API_KEY;
    const model = process.env.GEMINI_MODEL || 'gemini-3.8-flash';

    if (!apiKey) {
      const fallbackDbHint =
        matchedMisconception?.custom_nudge_hint ||
        tutorHintsObj?.hint_1_nudge ||
        tutorHintsObj?.hint_2_strategy ||
        null;
      return NextResponse.json({ hint: fallbackDbHint });
    }

    // 🌟 로지카 V2 컨텍스트 조립 (RAG 풀이법 + 시각 설명 + 학년 가드레일 + 플레이북 + 학생 오답 메모리)
    const contextBlocks: string[] = [`[문제 발문]\n${cleanQuestion}`];

    if (qRow?.visual_desc) {
      contextBlocks.push(`[그림/도형 상세 구조]\n${String(qRow.visual_desc).slice(0, 1800)}`);
    }

    if (qRow?.step_1_concept || qRow?.step_2_approach || tutorHintsObj) {
      const refLines: string[] = [];
      if (qRow?.step_1_concept) refLines.push(`- 핵심 개념: ${qRow.step_1_concept}`);
      if (qRow?.step_2_approach) refLines.push(`- 공식 접근 전략: ${qRow.step_2_approach}`);
      if (tutorHintsObj?.hint_1_nudge) refLines.push(`- 1단계 기준 발문: ${tutorHintsObj.hint_1_nudge}`);
      if (tutorHintsObj?.hint_2_strategy) refLines.push(`- 2단계 전략 발문: ${tutorHintsObj.hint_2_strategy}`);
      if (qRow?.answer) refLines.push(`- 실제 정답(절대 학생에게 노출 금지!): ${qRow.answer}`);
      contextBlocks.push(`[출판사 공식 풀이 기준 (내부 참고 전용)]\n${refLines.join('\n')}`);
    }

    if (guardrail) {
      contextBlocks.push(
        `[학년 눈높이 가드레일 (${guardrail.display_name}) - 필수 준수!]\n` +
          `- 허용 풀이 도구: ${(guardrail.allowed_tools || []).join(', ')}\n` +
          `- 절대 사용 금지 선행 개념: ${(guardrail.forbidden_concepts || []).join(', ')}\n` +
          `- 말투/분량 지침: ${guardrail.tone_guideline} (최대 ${guardrail.max_sentence_count || 3}문장 이내)`
      );
    }

    if (playbook) {
      const pbLines: string[] = [];
      if (playbook.core_metaphor) pbLines.push(`- 핵심 비유/시각화: ${playbook.core_metaphor}`);
      if (Array.isArray(playbook.must_not_do) && playbook.must_not_do.length > 0) {
        pbLines.push(`- 유형 특화 금지사항: ${playbook.must_not_do.join(', ')}`);
      }
      if (playbook.common_pitfall_guide) {
        pbLines.push(`- 흔한 함정 코칭: ${playbook.common_pitfall_guide}`);
      }
      contextBlocks.push(`[로지카 유형별 티칭 플레이북]\n${pbLines.join('\n')}`);
    }

    const wrongAnsText = String(lastWrongAnswer || recentMistakeLog?.recognized_answer || '').trim();
    if (wrongAnsText || studentTheta !== null || prereqTitles.length > 0) {
      const memLines: string[] = [];
      if (studentTheta !== null) {
        const levelDesc =
          studentTheta < -0.4
            ? '기초 개념부터 차근차근 확인이 필요한 학생'
            : studentTheta > 0.5
              ? '실력이 우수하여 핵심 단서만 짚어주면 스스로 추론 가능한 학생'
              : '표준 수준 학생';
        memLines.push(`- 학생 현재 성취 특성: ${levelDesc}`);
      }
      if (wrongAnsText && !wrongAnsText.startsWith('data:image')) {
        memLines.push(`- 학생이 방금 제출해 틀린 오답: "${wrongAnsText.slice(0, 120)}"`);
      }
      if (recentMistakeLog?.recognized_work_steps) {
        memLines.push(`- 학생의 손글씨 중간 식: "${recentMistakeLog.recognized_work_steps}"`);
      }
      if (matchedMisconception) {
        memLines.push(`- 진단된 오답 원인: ${matchedMisconception.wrong_process_signature || ''}`);
        memLines.push(`- 권장 교정 발문: ${matchedMisconception.custom_nudge_hint}`);
      }
      if (prereqTitles.length > 0) {
        memLines.push(`- 연관 선수 디딤돌 개념: ${prereqTitles.join(', ')}`);
      }
      if (memLines.length > 0) {
        contextBlocks.push(`[학생 개인화 풀이 맥락]\n${memLines.join('\n')}`);
      }
    }

    const maxSentences = guardrail?.max_sentence_count || 3;
    const prompt = `당신은 로지카 수학 전문 튜터 선생님입니다. 아래 문항 기준과 학년 가드레일, 플레이북을 엄격히 지켜 학생이 스스로 정답을 깨우치도록 힌트를 주세요.

${contextBlocks.join('\n\n')}

[최종 출력 규칙]
1. 정답 숫자나 최종 식의 계산 결과를 절대 직접 말하지 마세요.
2. [학년 눈높이 가드레일]의 '절대 사용 금지 선행 개념'은 단 한 단어도 쓰지 마세요.
3. 학생이 방금 틀린 오답 정보가 있다면, 무엇을 잘했고 어디서 실수했는지 다정하게 짚어준 뒤 질문형 발문으로 마무리하세요.
4. 수식은 달러($) LaTeX 형식을 사용하고, 전체 길이는 ${maxSentences}문장 이내로 짧고 명확하게 작성하세요. ("AI"나 "인공지능"이라는 표현은 절대 쓰지 마세요.)`;

    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0.35 },
        }),
      }
    );

    if (!res.ok) throw new Error('API 오류');

    const data = await res.json();
    const text = (data.candidates?.[0]?.content?.parts?.[0]?.text || '').trim();

    return NextResponse.json({
      hint: text || matchedMisconception?.custom_nudge_hint || tutorHintsObj?.hint_1_nudge || null,
      playbookId: playbook?.playbook_id || null,
    });
  } catch {
    return NextResponse.json({ hint: null });
  }
}

/**
 * 학생이 문항을 TO(힌트 후 정답) / TX(힌트 후 오답) / TC(선생님과 고침)로 마무리했을 때
 * 플레이북(tutor_playbook)과 오답 패턴 사전(question_misconception_pattern)에 승패 보상을 환류합니다.
 */
export async function PATCH(req: NextRequest) {
  try {
    const body = await req.json();
    const { studentId, questionId, resolutionCode } = body || {};
    if (!studentId || !questionId || !resolutionCode) {
      return NextResponse.json({ updated: false }, { status: 400 });
    }

    const caller = await verifyClinicApiCaller(req, studentId);
    if (!caller.authorized) {
      return NextResponse.json({ updated: false }, { status: 401 });
    }

    const supabaseAdmin = getSupabaseServerClient();
    if (!supabaseAdmin) {
      return NextResponse.json({ updated: false });
    }

    const { data, error } = await supabaseAdmin.rpc('record_tutor_outcome', {
      p_student_id: String(studentId).trim(),
      p_question_id: String(questionId).trim(),
      p_resolution_code: String(resolutionCode).trim().toUpperCase(),
    });

    if (error) {
      return NextResponse.json({ updated: false });
    }
    return NextResponse.json(data || { updated: true });
  } catch {
    return NextResponse.json({ updated: false });
  }
}
