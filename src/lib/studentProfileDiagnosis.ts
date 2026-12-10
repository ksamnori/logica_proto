// src/lib/studentProfileDiagnosis.ts
// 로드맵 0단계: 학생 학습 프로필 집계 · 오답 습관 · 힌트 의존도 · 선생님 진단 검증 데이터 타입 및 서버 집계 엔진
import type { SupabaseClient } from "@supabase/supabase-js";
import { normalizeMasterCategories } from "@/lib/normalize";

export type ProfileConfidence = "INSUFFICIENT" | "PROVISIONAL" | "CONFIDENT";
export type NodeDiagnosisStatus = "MASTERED" | "STABLE" | "WATCH" | "WEAK" | "HOLD_LOW_SAMPLE";
export type DiagnosisVerdict = "ACCURATE" | "PARTIAL" | "INACCURATE";
export type FeedbackScope = "OVERALL" | "NODE_MASTERY" | "ERROR_HABIT" | "HINT_ATTITUDE";
export type DisagreementReason =
  | "LOW_SAMPLE"
  | "CALCULATION_SLIP_NOT_CONCEPT"
  | "ALREADY_RESOLVED_OFFLINE"
  | "QUESTION_OR_ANSWER_ERROR"
  | "GRADING_CODE_NOISE"
  | "OTHER";

export type FieldIssueType =
  | "WRONG_ANSWER"
  | "TYPO_OR_IMAGE"
  | "WRONG_TAXONOMY"
  | "AMBIGUOUS_GRADING"
  | "OTHER";

export interface HabitTagItem {
  code: string;
  severity: "ALERT" | "WARN" | "GOOD";
  title: string;
  evidence: string;
}

export interface StudentProfileSummary {
  student_id: string;
  tenant_id: string | null;
  lookback_days: number;
  include_diagnostic: boolean;
  total_attempts: number;
  first_try_correct_count: number;
  first_try_rate: number;
  final_resolved_count: number;
  final_resolve_rate: number;
  first_wrong_count: number;
  self_fixed_ro_count: number;
  self_recovery_rate: number;
  hint_helped_to_count: number;
  hint_failed_tx_count: number;
  hint_dependency_rate: number;
  hint_effectiveness_rate: number | null;
  teacher_coached_tc_count: number;
  teacher_intervention_rate: number;
  unresolved_x_count: number;
  blank_b_count: number;
  blank_giveup_rate: number;
  avg_expected_rate: number;
  theta_logit: number;
  visual_attempt_count: number;
  visual_first_try_rate: number | null;
  non_visual_attempt_count: number;
  non_visual_first_try_rate: number | null;
  easy_attempt_count: number;
  easy_slip_count: number;
  easy_slip_rate: number | null;
  hard_attempt_count: number;
  hard_first_try_rate: number | null;
  handwriting_error_counts: Record<string, number>;
  habit_tags: HabitTagItem[];
  profile_confidence: ProfileConfidence;
  teacher_observation_tags: string[];
  teacher_observation_memo: string;
  observation_updated_by_name: string | null;
  observation_updated_at: string | null;
  computed_at: string;
}

export interface StudentNodeMasteryItem {
  student_id: string;
  node_id: string;
  domain_track: "CURRICULUM" | "THINKING";
  unit_title: string;
  node_title: string;
  attempt_count: number;
  first_try_correct_count: number;
  wrong_count: number;
  ro_count: number;
  to_count: number;
  tx_count: number;
  tc_count: number;
  x_b_count: number;
  first_try_rate: number;
  final_resolve_rate: number;
  avg_expected_rate: number;
  mastery_score: number;
  recent_30d_attempts: number;
  recent_30d_first_rate: number | null;
  trend_delta: number | null;
  diagnosis_status: NodeDiagnosisStatus;
  prerequisite_node_id: string | null;
  prerequisite_title: string | null;
  evidence_question_ids: string[];
  last_practiced_at: string | null;
  last_wrong_at: string | null;
}

export interface DiagnosisFeedbackItem {
  feedback_id: string;
  student_id: string;
  target_scope: FeedbackScope;
  target_key: string;
  target_label: string;
  verdict: DiagnosisVerdict;
  disagreement_reason: DisagreementReason | null;
  suspect_question_id: string | null;
  teacher_comment: string | null;
  instructor_id: string;
  instructor_name: string;
  updated_at: string;
}

export interface Stage0ValidationMetrics {
  total_feedback_count: number;
  validated_student_count: number;
  accurate_count: number;
  partial_count: number;
  inaccurate_count: number;
  exact_agreement_pct: number | null;
  weighted_agreement_pct: number | null;
  answer_error_feedback_count: number;
}

export interface WrongHandwritingImageItem {
  image_src: string;
  at: string | null;
}

export interface EvidenceQuestionItem {
  question_id: string;
  question: string;
  image_url: string | null;
  answer: string;
  official_answer: string | null;
  answer_verification_status: string;
  difficulty: string | null;
  solving_probability: number | null;
  book_name: string | null;
  page_number: string | number | null;
  question_number: string | number | null;
  student_input: string | null;
  is_handwriting_image: boolean;
  wrong_handwriting_images: WrongHandwritingImageItem[];
  grading_code: string | null;
  wrong_attempts: string[];
  recognized_answer: string | null;
  recognized_work_steps: string | null;
  error_category: string | null;
  graded_at: string | null;
  source_label: string;
  open_dispute_count: number;
}

export const TEACHER_OBSERVATION_TAG_PRESETS = [
  "긴 문장제 독해 회피",
  "암산 고집 · 풀이 과정 생략",
  "도형·그림 조건 누락",
  "시간 제한 시 실수 급증",
  "힌트부터 먼저 누르는 경향",
  "선수 개념 구멍 의심",
  "오답 스스로 끝까지 고치는 편",
  "칭찬·격려 시 집중도 상승",
] as const;

export const DISAGREEMENT_REASON_LABELS: Record<DisagreementReason, string> = {
  LOW_SAMPLE: "표본 부족 (우연한 오답)",
  CALCULATION_SLIP_NOT_CONCEPT: "개념 결손이 아니라 단순 연산 실수",
  ALREADY_RESOLVED_OFFLINE: "최근 수업·클리닉에서 이미 교정됨",
  QUESTION_OR_ANSWER_ERROR: "문항 정답·분류 오류 의심 (출판팀 확인)",
  GRADING_CODE_NOISE: "조교·채점 기호 입력 편차",
  OTHER: "기타 관찰 사유",
};

export const FIELD_ISSUE_TYPE_LABELS: Record<FieldIssueType, string> = {
  WRONG_ANSWER: "DB 정답 오류 의심",
  TYPO_OR_IMAGE: "문제 지문·그림 오탈자/잘림",
  WRONG_TAXONOMY: "단원·유형 분류 오류",
  AMBIGUOUS_GRADING: "서술·채점 기준 모호",
  OTHER: "기타 교안/수정 요청",
};

function round1(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round((val + Number.EPSILON) * 10) / 10;
}

function hasWrongLogJson(raw: any): boolean {
  if (!raw) return false;
  if (Array.isArray(raw)) return raw.length > 0;
  if (typeof raw === "string") {
    const t = raw.trim();
    if (!t || t === "[]" || t === "null" || t === "NULL" || t === "{}") return false;
    try {
      const parsed = JSON.parse(t);
      return Array.isArray(parsed) ? parsed.length > 0 : Boolean(parsed);
    } catch {
      return true;
    }
  }
  return false;
}

export function isHandwritingImageValue(raw: unknown): boolean {
  const s = String(raw ?? "").trim();
  if (!s || s === "미입력" || s === "null" || s === "undefined") return false;
  if (s.startsWith("data:image")) return true;
  if (/^https?:\/\/.+\.(jpeg|jpg|gif|png|svg|webp)(\?.*)?$/i.test(s)) return true;
  if (s.includes("/storage/v1/object/")) return true;
  if (/\.(jpeg|jpg|gif|png|svg|webp)$/i.test(s)) return true;
  if (/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(s)) {
    return true;
  }
  return false;
}

export function extractWrongHandwritingImages(raw: any): WrongHandwritingImageItem[] {
  if (!raw) return [];
  let arr: any[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string") {
    try {
      const p = JSON.parse(raw);
      if (Array.isArray(p)) arr = p;
    } catch {
      return [];
    }
  }
  const out: WrongHandwritingImageItem[] = [];
  arr.forEach((item) => {
    if (!item) return;
    if (typeof item === "string") {
      if (isHandwritingImageValue(item)) {
        out.push({ image_src: item.trim(), at: null });
      }
      return;
    }
    const candidate = String(item.input ?? item.answer ?? item.image ?? "").trim();
    if (isHandwritingImageValue(candidate)) {
      out.push({ image_src: candidate, at: item.at ? String(item.at) : null });
    }
  });
  return out.slice(-4);
}

export function parseWrongAttemptsList(raw: any): string[] {
  if (!raw) return [];
  let arr: any[] = [];
  if (Array.isArray(raw)) {
    arr = raw;
  } else if (typeof raw === "string") {
    try {
      const p = JSON.parse(raw);
      if (Array.isArray(p)) arr = p;
    } catch {
      return [];
    }
  }
  return arr
    .map((item) => {
      if (!item) return "";
      if (typeof item === "string") return item.startsWith("data:image") ? "[손글씨 오답]" : item;
      const ans = String(item.answer ?? item.input ?? item.recognized_text ?? "").trim();
      if (!ans) return "";
      return ans.startsWith("data:image") ? "[손글씨 오답]" : ans;
    })
    .filter(Boolean)
    .slice(-5);
}

function isExcludedExamForProfile(
  examType?: string | null,
  title?: string | null,
  admissionSessionId?: any,
  includeDiagnostic: boolean = false
): boolean {
  const ty = String(examType || "").trim();
  const ti = String(title || "").trim();
  if (!includeDiagnostic) {
    if (admissionSessionId !== null && admissionSessionId !== undefined && String(admissionSessionId).trim() !== "") {
      return true;
    }
    if (/(입학\s*테스트|진단\s*평가)/i.test(ty) || /(입학\s*테스트|진단\s*평가)/i.test(ti)) return true;
  }
  if (ty === "오답프린트" || ty === "오답") return true;
  if (/([0-9xX]+\s*주차|주차)/.test(ti) && /오답\s*(프린트)?/.test(ti)) return true;
  return false;
}

export function isMissingStage0SchemaError(err: any): boolean {
  if (!err) return false;
  const code = String(err.code || "");
  const msg = String(err.message || err.details || "");
  return (
    code === "42P01" ||
    code === "42883" ||
    code === "PGRST202" ||
    code === "PGRST204" ||
    code === "PGRST205" ||
    /(student_profile_summary|student_node_mastery|student_diagnosis_feedback|refresh_student_learning_profile|v_stage0_validation_metrics)/i.test(
      msg
    )
  );
}

function chunkArr<T>(arr: T[], size = 150): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

/**
 * 마이그레이션 #20(SQL)을 아직 실행하지 않은 환경에서도
 * 기존 답안·문항·분류 테이블만으로 100% 동일한 0단계 진단을 즉시 계산하는 폴백 엔진입니다.
 */
export async function computeStage0ProfileFallback(
  client: SupabaseClient,
  studentId: string,
  tenantId: string | null,
  lookbackDays: number = 120,
  includeDiagnostic: boolean = false
): Promise<{ summary: StudentProfileSummary; nodes: StudentNodeMasteryItem[] }> {
  const days = Math.max(14, Math.min(730, Number(lookbackDays) || 120));
  const cutoffIso = new Date(Date.now() - days * 86_400_000).toISOString();
  const recent30CutoffMs = Date.now() - 30 * 86_400_000;

  const [exRes, hwRes, abilityRes] = await Promise.all([
    client
      .from("student_answer")
      .select("answer_id, exam_assignment_id, question_id, attempt_number, grading_code, wrong_attempts_log, updated_at")
      .eq("student_id", studentId)
      .not("grading_code", "is", null)
      .gte("updated_at", cutoffIso)
      .order("answer_id", { ascending: true })
      .limit(5000),
    client
      .from("student_homework_answer")
      .select("hw_answer_id, homework_id, tq_id, question_id, grading_code, wrong_attempts_log, updated_at")
      .eq("student_id", studentId)
      .not("grading_code", "is", null)
      .gte("updated_at", cutoffIso)
      .order("hw_answer_id", { ascending: true })
      .limit(5000),
    client
      .from("student_ability_stat")
      .select("theta_logit")
      .eq("student_id", studentId)
      .maybeSingle(),
  ]);

  const exRows = exRes.data || [];
  const hwRows = hwRes.data || [];
  const thetaLogit =
    abilityRes.data && typeof abilityRes.data.theta_logit === "number"
      ? Math.round(abilityRes.data.theta_logit * 1000) / 1000
      : 0;

  // 시험 메타데이터(입학테스트/오답프린트 제외 판별)
  const asgIds = Array.from(new Set(exRows.map((r: any) => r.exam_assignment_id).filter(Boolean)));
  const asgExcluded = new Map<number, boolean>();
  for (const part of chunkArr(asgIds, 150)) {
    const { data } = await client
      .from("exam_assignment")
      .select("assignment_id, admission_session_id, exam_master(title, exam_type)")
      .in("assignment_id", part);
    (data || []).forEach((a: any) => {
      const em = Array.isArray(a.exam_master) ? a.exam_master[0] : a.exam_master;
      asgExcluded.set(
        Number(a.assignment_id),
        isExcludedExamForProfile(em?.exam_type, em?.title, a.admission_session_id, includeDiagnostic)
      );
    });
  }

  // 과제 tq_id -> question_id 보강
  const needTqIds = Array.from(
    new Set(hwRows.filter((r: any) => !r.question_id && r.tq_id).map((r: any) => Number(r.tq_id)))
  );
  const tqToQid = new Map<number, string>();
  for (const part of chunkArr(needTqIds, 150)) {
    const { data } = await client
      .from("textbook_question")
      .select("tq_id, question_id, raw_metadata")
      .in("tq_id", part);
    (data || []).forEach((t: any) => {
      const qid = String(t.question_id || t.raw_metadata?.question_id || "").trim();
      if (qid) tqToQid.set(Number(t.tq_id), qid);
    });
  }

  type RawAttempt = {
    dedupKey: string;
    rank: number;
    qid: string;
    code: string;
    firstOk: boolean;
    gradedAt: string;
  };
  const dedupMap = new Map<string, RawAttempt>();

  exRows.forEach((r: any) => {
    if (asgExcluded.get(Number(r.exam_assignment_id))) return;
    const qid = String(r.question_id || "").trim();
    const code = String(r.grading_code || "").trim();
    if (!qid || !code) return;
    const key = `e_${r.exam_assignment_id}_${qid}`;
    const rank = (Number(r.attempt_number) || 1) * 1e13 + new Date(r.updated_at || 0).getTime();
    const prev = dedupMap.get(key);
    if (!prev || rank >= prev.rank) {
      dedupMap.set(key, {
        dedupKey: key,
        rank,
        qid,
        code,
        firstOk: ["O", "a", "b", "c"].includes(code) && !hasWrongLogJson(r.wrong_attempts_log),
        gradedAt: r.updated_at || new Date().toISOString(),
      });
    }
  });

  hwRows.forEach((r: any) => {
    const qid = String(r.question_id || tqToQid.get(Number(r.tq_id)) || "").trim();
    const code = String(r.grading_code || "").trim();
    if (!qid || !code) return;
    const key = `h_${r.homework_id}_${qid}`;
    const rank = new Date(r.updated_at || 0).getTime();
    const prev = dedupMap.get(key);
    if (!prev || rank >= prev.rank) {
      dedupMap.set(key, {
        dedupKey: key,
        rank,
        qid,
        code,
        firstOk: ["O", "a", "b", "c"].includes(code) && !hasWrongLogJson(r.wrong_attempts_log),
        gradedAt: r.updated_at || new Date().toISOString(),
      });
    }
  });

  const attempts = Array.from(dedupMap.values());
  const qids = Array.from(new Set(attempts.map((a) => a.qid)));

  // 문항 메타 조회 (V2 컬럼 미적용 시 기본 컬럼 폴백)
  const qMap = new Map<string, any>();
  for (const part of chunkArr(qids, 180)) {
    let qData: any[] | null = null;
    const res1 = await client
      .from("question_db")
      .select("question_id, difficulty, solving_probability, taxonomy_id, thk_taxonomy_id, image_url, has_visual")
      .in("question_id", part);
    if (!res1.error) {
      qData = res1.data;
    } else {
      const res2 = await client
        .from("question_db")
        .select("question_id, difficulty, solving_probability, taxonomy_id, image_url")
        .in("question_id", part);
      qData = res2.data;
    }
    (qData || []).forEach((q: any) => qMap.set(String(q.question_id), q));
  }

  const validObs = attempts
    .map((a) => {
      const q = qMap.get(a.qid);
      if (!q) return null;
      const expectedP = Math.max(0.15, Math.min(0.95, (Number(q.solving_probability) || 50) / 100));
      const diffLabel = String(q.difficulty || "중").trim();
      const imgStr = String(q.image_url || "").trim();
      const isVisual = Boolean((imgStr && imgStr !== "null" && imgStr !== "[]") || q.has_visual === true);
      const finalOk = a.firstOk || ["RO", "TO", "TC", "O", "a", "b", "c"].includes(a.code);
      const credit = a.firstOk ? 1.0 : a.code === "RO" ? 0.55 : a.code === "TO" ? 0.3 : 0.0;
      const taxId = q.taxonomy_id && q.taxonomy_id !== "미분류" ? String(q.taxonomy_id).trim() : "";
      const thkId = q.thk_taxonomy_id ? String(q.thk_taxonomy_id).trim() : "";
      return { ...a, expectedP, diffLabel, isVisual, finalOk, credit, taxId, thkId };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  // 손글씨 오답 로그 (테이블 존재 시)
  const handwritingErrorCounts: Record<string, number> = {};
  try {
    const { data: mlRows, error: mlErr } = await client
      .from("student_mistake_log")
      .select("error_category")
      .eq("student_id", studentId)
      .gte("created_at", cutoffIso);
    if (!mlErr && mlRows) {
      mlRows.forEach((m: any) => {
        const k = String(m.error_category || "OTHER");
        handwritingErrorCounts[k] = (handwritingErrorCounts[k] || 0) + 1;
      });
    }
  } catch {}

  const total = validObs.length;
  const firstOkCount = validObs.filter((o) => o.firstOk).length;
  const finalOkCount = validObs.filter((o) => o.finalOk).length;
  const firstWrongCount = total - firstOkCount;
  const roCount = validObs.filter((o) => !o.firstOk && o.code === "RO").length;
  const toCount = validObs.filter((o) => !o.firstOk && o.code === "TO").length;
  const txCount = validObs.filter((o) => !o.firstOk && o.code === "TX").length;
  const tcCount = validObs.filter((o) => !o.firstOk && o.code === "TC").length;
  const xCount = validObs.filter((o) => !o.firstOk && ["X", "☆", "q"].includes(o.code)).length;
  const bCount = validObs.filter((o) => !o.firstOk && o.code === "B").length;

  const avgExpectedRate =
    total > 0 ? round1((validObs.reduce((s, o) => s + o.expectedP, 0) / total) * 100) : 50;
  const visObs = validObs.filter((o) => o.isVisual);
  const nonVisObs = validObs.filter((o) => !o.isVisual);
  const visRate = visObs.length > 0 ? round1((visObs.filter((o) => o.firstOk).length * 100) / visObs.length) : null;
  const nonVisRate =
    nonVisObs.length > 0 ? round1((nonVisObs.filter((o) => o.firstOk).length * 100) / nonVisObs.length) : null;

  const easyObs = validObs.filter((o) => ["최하", "하"].includes(o.diffLabel) || o.expectedP >= 0.65);
  const easySlipCount = easyObs.filter((o) => !o.firstOk).length;
  const easySlipRate = easyObs.length > 0 ? round1((easySlipCount * 100) / easyObs.length) : null;

  const hardObs = validObs.filter((o) => ["상", "최상"].includes(o.diffLabel) || o.expectedP < 0.45);
  const hardRate =
    hardObs.length > 0 ? round1((hardObs.filter((o) => o.firstOk).length * 100) / hardObs.length) : null;

  const firstTryRate = total > 0 ? round1((firstOkCount * 100) / total) : 0;
  const finalResolveRate = total > 0 ? round1((finalOkCount * 100) / total) : 0;
  const selfRecoveryRate = firstWrongCount > 0 ? round1((roCount * 100) / firstWrongCount) : 0;
  const hintDependencyRate = firstWrongCount > 0 ? round1(((toCount + txCount) * 100) / firstWrongCount) : 0;
  const hintEffectivenessRate = toCount + txCount > 0 ? round1((toCount * 100) / (toCount + txCount)) : null;
  const teacherInterventionRate = firstWrongCount > 0 ? round1((tcCount * 100) / firstWrongCount) : 0;
  const blankGiveupRate = total > 0 ? round1((bCount * 100) / total) : 0;

  const habitTags: HabitTagItem[] = [];
  if (easyObs.length >= 8 && easySlipCount >= 3 && (easySlipRate ?? 0) >= 25 && selfRecoveryRate >= 45) {
    habitTags.push({
      code: "CAREFUL_SLIP",
      severity: "WARN",
      title: "쉬운 문항 덜컥 실수형 (자력 교정 가능)",
      evidence: `하·최하 난이도 ${easyObs.length}문항 중 ${easySlipCount}회(${easySlipRate}%) 초시 오답 후 스스로 고침(RO ${selfRecoveryRate}%)`,
    });
  }
  if (firstWrongCount >= 5 && toCount + txCount >= 3 && hintDependencyRate >= 45) {
    habitTags.push({
      code: "HINT_DEPENDENT",
      severity: "WARN",
      title: "자력 재시도 전 힌트 의존 경향",
      evidence: `초시 오답 ${firstWrongCount}문항 중 ${toCount + txCount}문항(${hintDependencyRate}%)에서 힌트 사용 (소화 성공률 ${hintEffectivenessRate ?? "-"}%)`,
    });
  }
  if (
    visObs.length >= 5 &&
    nonVisObs.length >= 5 &&
    visRate !== null &&
    nonVisRate !== null &&
    visObs.filter((o) => !o.firstOk).length >= 3 &&
    nonVisRate - visRate >= 15
  ) {
    habitTags.push({
      code: "VISUAL_WEAK",
      severity: "WARN",
      title: "도형·시각 자료 해석 취약",
      evidence: `그림·도형 문항 정답률 ${visRate}% (${visObs.length}문항) vs 텍스트 문항 ${nonVisRate}% (${nonVisObs.length}문항)`,
    });
  }
  if (tcCount + txCount >= 3 && firstWrongCount >= 5 && round1(((tcCount + txCount) * 100) / firstWrongCount) >= 40) {
    habitTags.push({
      code: "CONCEPT_COACH_NEEDED",
      severity: "ALERT",
      title: "힌트만으로 돌파 어려운 개념 결손 (선생님 지도 집중)",
      evidence: `초시 오답 ${firstWrongCount}문항 중 선생님 직접 지도(TC ${tcCount}건)·힌트 실패(TX ${txCount}건) 비중이 높음`,
    });
  }
  if (bCount >= 3 && blankGiveupRate >= 12) {
    habitTags.push({
      code: "BLANK_GIVEUP",
      severity: "ALERT",
      title: "미입력·백지 포기 반복",
      evidence: `전체 ${total}문항 중 백지(B) ${bCount}건(${blankGiveupRate}%) 발생`,
    });
  }
  if (firstWrongCount >= 5 && roCount >= 4 && selfRecoveryRate >= 60 && hintDependencyRate < 25) {
    habitTags.push({
      code: "SELF_RECOVERY_STRONG",
      severity: "GOOD",
      title: "오답 자력 교정력 우수",
      evidence: `틀린 ${firstWrongCount}문항 중 ${roCount}문항(${selfRecoveryRate}%)을 힌트 없이 스스로 다시 풀어 해결`,
    });
  }
  if ((handwritingErrorCounts.CALCULATION_SLIP || 0) >= 3) {
    habitTags.push({
      code: "HW_CALCULATION_SLIP",
      severity: "WARN",
      title: "손글씨 풀이 중간 연산 실수 반복",
      evidence: `최근 손글씨 오답 판독에서 연산·부호 실수 ${handwritingErrorCounts.CALCULATION_SLIP}회 누적`,
    });
  }
  if ((handwritingErrorCounts.CONDITION_MISSED || 0) >= 3) {
    habitTags.push({
      code: "HW_CONDITION_MISSED",
      severity: "WARN",
      title: "문제 조건·단위 누락 반복",
      evidence: `최근 손글씨 오답 판독에서 마지막 질문 조건·단위 누락 ${handwritingErrorCounts.CONDITION_MISSED}회 누적`,
    });
  }

  const profileConfidence: ProfileConfidence =
    total >= 40 ? "CONFIDENT" : total >= 15 ? "PROVISIONAL" : "INSUFFICIENT";

  const summary: StudentProfileSummary = {
    student_id: studentId,
    tenant_id: tenantId,
    lookback_days: days,
    include_diagnostic: includeDiagnostic,
    total_attempts: total,
    first_try_correct_count: firstOkCount,
    first_try_rate: firstTryRate,
    final_resolved_count: finalOkCount,
    final_resolve_rate: finalResolveRate,
    first_wrong_count: firstWrongCount,
    self_fixed_ro_count: roCount,
    self_recovery_rate: selfRecoveryRate,
    hint_helped_to_count: toCount,
    hint_failed_tx_count: txCount,
    hint_dependency_rate: hintDependencyRate,
    hint_effectiveness_rate: hintEffectivenessRate,
    teacher_coached_tc_count: tcCount,
    teacher_intervention_rate: teacherInterventionRate,
    unresolved_x_count: xCount,
    blank_b_count: bCount,
    blank_giveup_rate: blankGiveupRate,
    avg_expected_rate: avgExpectedRate,
    theta_logit: thetaLogit,
    visual_attempt_count: visObs.length,
    visual_first_try_rate: visRate,
    non_visual_attempt_count: nonVisObs.length,
    non_visual_first_try_rate: nonVisRate,
    easy_attempt_count: easyObs.length,
    easy_slip_count: easySlipCount,
    easy_slip_rate: easySlipRate,
    hard_attempt_count: hardObs.length,
    hard_first_try_rate: hardRate,
    handwriting_error_counts: handwritingErrorCounts,
    habit_tags: habitTags,
    profile_confidence: profileConfidence,
    teacher_observation_tags: [],
    teacher_observation_memo: "",
    observation_updated_by_name: null,
    observation_updated_at: null,
    computed_at: new Date().toISOString(),
  };

  // 유형 분류 매핑 (교과 + 사고력)
  const taxIds = Array.from(new Set(validObs.map((o) => o.taxId).filter(Boolean)));
  const itemToCat = new Map<string, string>();
  for (const part of chunkArr(taxIds, 180)) {
    const { data } = await client.from("master_item").select("item_id, category_id").in("item_id", part);
    (data || []).forEach((i: any) => itemToCat.set(String(i.item_id), String(i.category_id)));
  }
  const catIds = Array.from(new Set(taxIds.map((t) => itemToCat.get(t) || t)));
  const rawCats: any[] = [];
  for (const part of chunkArr(catIds, 180)) {
    const { data } = await client
      .from("master_category")
      .select("category_id, curriculum_version, depth1, depth2, depth3, depth4, depth5, depth6, depth7")
      .in("category_id", part);
    if (data) rawCats.push(...data);
  }
  const catMap = new Map<string, any>(
    normalizeMasterCategories(rawCats).map((c: any) => [String(c.category_id), c])
  );

  const thkIds = Array.from(new Set(validObs.map((o) => o.thkId).filter(Boolean)));
  const thkMap = new Map<string, any>();
  if (thkIds.length > 0) {
    try {
      const { data } = await client
        .from("thinking_category")
        .select("category_id, depth1, depth2, depth3")
        .in("category_id", thkIds);
      (data || []).forEach((t: any) => thkMap.set(String(t.category_id), t));
    } catch {}
  }

  type NodeBucket = {
    node_id: string;
    domain_track: "CURRICULUM" | "THINKING";
    unit_title: string;
    node_title: string;
    obs: typeof validObs;
  };
  const buckets = new Map<string, NodeBucket>();

  validObs.forEach((o) => {
    if (o.taxId) {
      const cat = catMap.get(itemToCat.get(o.taxId) || o.taxId);
      if (cat) {
        const nid = String(cat.category_id);
        if (!buckets.has(nid)) {
          buckets.set(nid, {
            node_id: nid,
            domain_track: "CURRICULUM",
            unit_title: [cat.depth2, cat.depth4 || cat.depth3 || "교과 단원"].filter(Boolean).join(" · "),
            node_title: cat.depth7 || cat.depth6 || cat.depth5 || nid,
            obs: [],
          });
        }
        buckets.get(nid)!.obs.push(o);
      }
    }
    if (o.thkId) {
      const tc = thkMap.get(o.thkId);
      if (tc) {
        const nid = String(tc.category_id);
        if (!buckets.has(nid)) {
          buckets.set(nid, {
            node_id: nid,
            domain_track: "THINKING",
            unit_title: [tc.depth1, tc.depth2].filter(Boolean).join(" > "),
            node_title: tc.depth3 || nid,
            obs: [],
          });
        }
        buckets.get(nid)!.obs.push(o);
      }
    }
  });

  const nodes: StudentNodeMasteryItem[] = Array.from(buckets.values()).map((b) => {
    const n = b.obs.length;
    const fCnt = b.obs.filter((x) => x.firstOk).length;
    const wCnt = n - fCnt;
    const ro = b.obs.filter((x) => !x.firstOk && x.code === "RO").length;
    const to = b.obs.filter((x) => !x.firstOk && x.code === "TO").length;
    const tx = b.obs.filter((x) => !x.firstOk && x.code === "TX").length;
    const tc = b.obs.filter((x) => !x.firstOk && x.code === "TC").length;
    const xb = b.obs.filter((x) => !x.firstOk && ["X", "B", "☆", "q"].includes(x.code)).length;
    const fRate = round1((fCnt * 100) / n);
    const finRate = round1((b.obs.filter((x) => x.finalOk).length * 100) / n);
    const avgExpP = b.obs.reduce((s, x) => s + x.expectedP, 0) / n;
    const creditSum = b.obs.reduce((s, x) => s + x.credit, 0);
    const obsSmooth = (creditSum + 3.0 * avgExpP) / (n + 3.0);
    const mScore = round1(100 * Math.min(0.99, Math.max(0.02, obsSmooth + 0.35 * (obsSmooth - avgExpP))));

    const recObs = b.obs.filter((x) => new Date(x.gradedAt).getTime() >= recent30CutoffMs);
    const prevObs = b.obs.filter((x) => new Date(x.gradedAt).getTime() < recent30CutoffMs);
    const recRate = recObs.length > 0 ? round1((recObs.filter((x) => x.firstOk).length * 100) / recObs.length) : null;
    const prevRate =
      prevObs.length > 0 ? round1((prevObs.filter((x) => x.firstOk).length * 100) / prevObs.length) : null;
    const trendDelta = recRate !== null && prevRate !== null ? round1(recRate - prevRate) : null;

    let status: NodeDiagnosisStatus = "STABLE";
    if (n < 3) status = "HOLD_LOW_SAMPLE";
    else if (wCnt >= 3 && (mScore < 48 || fRate < 50)) status = "WEAK";
    else if (n >= 5 && mScore >= 78 && fRate >= 80) status = "MASTERED";
    else if (mScore < 60 || fRate < 65) status = "WATCH";

    const wrongSorted = b.obs
      .filter((x) => !x.firstOk)
      .sort((a, c) => new Date(c.gradedAt).getTime() - new Date(a.gradedAt).getTime());
    const evidenceQids = Array.from(new Set(wrongSorted.map((x) => x.qid))).slice(0, 4);
    const allSorted = [...b.obs].sort(
      (a, c) => new Date(c.gradedAt).getTime() - new Date(a.gradedAt).getTime()
    );

    return {
      student_id: studentId,
      node_id: b.node_id,
      domain_track: b.domain_track,
      unit_title: b.unit_title,
      node_title: b.node_title,
      attempt_count: n,
      first_try_correct_count: fCnt,
      wrong_count: wCnt,
      ro_count: ro,
      to_count: to,
      tx_count: tx,
      tc_count: tc,
      x_b_count: xb,
      first_try_rate: fRate,
      final_resolve_rate: finRate,
      avg_expected_rate: round1(avgExpP * 100),
      mastery_score: mScore,
      recent_30d_attempts: recObs.length,
      recent_30d_first_rate: recRate,
      trend_delta: trendDelta,
      diagnosis_status: status,
      prerequisite_node_id: null,
      prerequisite_title: null,
      evidence_question_ids: evidenceQids,
      last_practiced_at: allSorted[0]?.gradedAt || null,
      last_wrong_at: wrongSorted[0]?.gradedAt || null,
    };
  });

  nodes.sort((a, b) => a.mastery_score - b.mastery_score || b.wrong_count - a.wrong_count);
  return { summary, nodes };
}
